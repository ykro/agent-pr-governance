#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NOISY_DIFF_FILE_PATTERN =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$|(^|\/)dist\/|\.min\.(js|css)$/i;

const PYTHON_FILE_RE = /\.py$/i;
const PYTHON_TEST_FILE_RE =
  /(^|\/)(?:tests\/.*\.py|test_[^/]+\.py|[^/]+_test\.py)$/i;
const RUST_FILE_RE = /\.rs$/i;

const LINE_RULES = [
  {
    id: 'no-suppression',
    pattern: /@ts-ignore\b|@ts-nocheck\b|@ts-expect-error\b|eslint-disable\b/i,
    message: 'Disallowed type or lint suppression directive',
  },
  {
    id: 'no-excuse-comment',
    pattern: /\b(?:keep for backwards compatibility|temporary workaround|TODO:\s*fix properly)\b/i,
    message: 'Disallowed LLM excuse comment',
  },
];

const PYTHON_LINE_RULES = [
  {
    id: 'no-suppression',
    pattern: /#\s*(?:type:\s*ignore\b|noqa\b|pylint:\s*disable\b)/i,
    message: 'Disallowed Python type or lint suppression directive',
  },
  {
    id: 'no-excuse-comment',
    pattern: /#\s*hack\s*:/i,
    message: 'Disallowed LLM excuse comment',
  },
];

const PYTHON_TEST_LINE_RULES = [
  {
    id: 'no-suppression',
    pattern: /#\s*(?:noqa\b|pylint:\s*disable\b)/i,
    message: 'Disallowed Python lint suppression directive',
  },
  {
    id: 'no-excuse-comment',
    pattern: /#\s*hack\s*:/i,
    message: 'Disallowed LLM excuse comment',
  },
];

const RUST_LINE_RULES = [
  {
    id: 'no-suppression',
    pattern: /#!?\[\s*allow\s*\([^)]*\b(?:warnings|clippy::all|unused)\b[^)]*\)\s*\]/,
    message: 'Disallowed broad Rust lint suppression attribute',
  },
];

const SQL_STATEMENT_RE =
  /\b(?:SELECT\b[\s\S]*?\bFROM\b|UPDATE\b[\s\S]*?\bSET\b|DELETE\s+FROM\b|INSERT\s+INTO\b)/;
const RAW_SQL_LINE_RE =
  /\b(?:SELECT\b[^`]*?\bFROM\b|UPDATE\b[^`]*?\bSET\b|DELETE\s+FROM\b|INSERT\s+INTO\b|ORDER\s+BY\b|WHERE\b)[^`]*?\$\{|\b(?:SELECT\b[^`]*?\$\{[^`]*?\bFROM\b|UPDATE\b[^`]*?\$\{[^`]*?\bSET\b)/;

const PYTHON_RAW_SQL_LINE_RE =
  /\b(?:f|fr|rf)(?:"""|'''|["'])[^\n]*\b(?:SELECT\b[^\n]*\bFROM\b|INSERT\s+INTO\b|UPDATE\b[^\n]*\bSET\b|DELETE\s+FROM\b)[^\n]*\{|\b(?:f|fr|rf)(?:"""|'''|["'])[^\n]*\b(?:SELECT\b|UPDATE\b)[^\n]*\{[^\n]*\b(?:FROM|SET)\b|["'][^\n]*\b(?:SELECT\b[^\n]*\bFROM\b|INSERT\s+INTO\b|UPDATE\b[^\n]*\bSET\b|DELETE\s+FROM\b)[^\n]*["']\s*\.format\s*\(/;

const RUST_RAW_SQL_LINE_RE =
  /\bformat!\s*\(\s*r?#*["'][^\n]*\b(?:SELECT\b[^\n]*\bFROM\b|INSERT\s+INTO\b|UPDATE\b[^\n]*\bSET\b|DELETE\s+FROM\b)[^\n]*\{|\bformat!\s*\(\s*r?#*["'][^\n]*\b(?:SELECT\b|UPDATE\b)[^\n]*\{[^\n]*\b(?:FROM|SET)\b/;

const DEFAULT_CONFIG_PATH = '.governance/config.json';
const DEFAULT_OVERRIDE_LABEL = 'governance:override';

/**
 * Matches a file path against glob or substring ignore patterns
 * (for example: "migrations/", "*.generated.*", "fixtures/").
 * @param {string} filePath
 * @param {string[]} ignorePaths
 */
export function matchesIgnorePath(filePath, ignorePaths = []) {
  if (!Array.isArray(ignorePaths) || ignorePaths.length === 0) return false;
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const baseName = path.posix.basename(normalized);

  for (const raw of ignorePaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const pattern = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (/[*?]/.test(pattern)) {
      const regexStr = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
        .replace(/\*\*/g, '__GLOBSTAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/__GLOBSTAR_SLASH__/g, '(?:.+/)?')
        .replace(/__GLOBSTAR__/g, '.*');
      const regex = new RegExp(`^${regexStr}$`, 'i');
      if (regex.test(normalized) || (!pattern.includes('/') && regex.test(baseName))) {
        return true;
      }
    } else if (normalized.toLowerCase().includes(pattern.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Loads optional .governance/config.json (or explicit --config path).
 * @param {string | null} [configPath]
 */
export function loadGovernanceConfig(configPath = null) {
  const isExplicit = Boolean(configPath);
  const resolved = path.resolve(configPath || DEFAULT_CONFIG_PATH);
  if (!fs.existsSync(resolved)) {
    if (isExplicit) {
      throw new Error(`Governance config not found: ${resolved}`);
    }
    return { ignorePaths: [], maxDiffLines: null, configSource: null };
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  return {
    ignorePaths: Array.isArray(raw.ignorePaths)
      ? raw.ignorePaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
      : [],
    maxDiffLines:
      typeof raw.maxDiffLines === 'number' && Number.isFinite(raw.maxDiffLines) && raw.maxDiffLines > 0
        ? raw.maxDiffLines
        : null,
    configSource: configPath || DEFAULT_CONFIG_PATH,
  };
}

/**
 * Checks whether PR_LABELS contains the configured audited override label.
 * Accepts comma/newline-separated strings or a JSON array of label names.
 * @param {string} prLabelsRaw
 * @param {string} overrideLabel
 */
export function hasOverrideLabel(prLabelsRaw, overrideLabel = DEFAULT_OVERRIDE_LABEL) {
  if (!prLabelsRaw || !overrideLabel) return false;
  const target = overrideLabel.trim().toLowerCase();
  if (!target) return false;

  let labels = [];
  const trimmed = prLabelsRaw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        labels = parsed.map((item) => (typeof item === 'string' ? item : item?.name ?? ''));
      }
    } catch {
      labels = trimmed.split(/[,\n]/);
    }
  } else {
    labels = trimmed.split(/[,\n]/);
  }

  return labels.some((label) => label.trim().toLowerCase() === target);
}

/**
 * Checks a unified git diff for anti-weed violations and diff size limits.
 * @param {string} patch
 * @param {{ maxDiffLines?: number, ignorePaths?: string[] }} [options]
 */
export function checkAntiWeedDiff(patch, options = {}) {
  const maxDiffLines =
    typeof options.maxDiffLines === 'number' && Number.isFinite(options.maxDiffLines)
      ? options.maxDiffLines
      : 250;
  const ignorePaths = Array.isArray(options.ignorePaths) ? options.ignorePaths : [];

  const violations = [];
  const files = [];
  const ignoredFiles = [];
  let additions = 0;
  let deletions = 0;

  if (!patch || !patch.trim()) {
    return {
      passed: true,
      maxDiffLines,
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      totalLines: 0,
      files: [],
      ignoredFiles: [],
      violations: [],
    };
  }

  const sections = patch.split(/^diff --git /m).filter(Boolean);

  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const header = lines[0] ?? '';
    const match = header.match(/a\/(.+?)\s+b\/(.+)/);
    const filePath = match?.[2] ?? match?.[1] ?? '(unknown)';
    const isIgnored = matchesIgnorePath(filePath, ignorePaths);
    const isNoisy = NOISY_DIFF_FILE_PATTERN.test(filePath) || isIgnored;
    const isPython = PYTHON_FILE_RE.test(filePath);
    const isPythonTest = isPython && PYTHON_TEST_FILE_RE.test(filePath);
    const isRust = RUST_FILE_RE.test(filePath);
    const activeLineRules = isPython
      ? [...LINE_RULES, ...(isPythonTest ? PYTHON_TEST_LINE_RULES : PYTHON_LINE_RULES)]
      : isRust
        ? [...LINE_RULES, ...RUST_LINE_RULES]
        : LINE_RULES;

    if (isIgnored) {
      ignoredFiles.push(filePath);
    } else if (!isNoisy) {
      files.push(filePath);
    }

    let currentNewLine = 0;
    let inHunk = false;
    const addedLinesBuffer = [];

    for (const line of lines) {
      if (line.startsWith('@@ ')) {
        inHunk = true;
        const hunkMatch = line.match(/\+(\d+)/);
        currentNewLine = hunkMatch ? Number.parseInt(hunkMatch[1], 10) - 1 : 0;
        continue;
      }
      if (!inHunk) {
        continue;
      }

      if (line.startsWith('+')) {
        currentNewLine += 1;
        if (!isNoisy) {
          additions += 1;
        }
        const body = line.slice(1);
        addedLinesBuffer.push({ line: currentNewLine, text: body });

        if (!isNoisy) {
          const matchedRuleIds = new Set();
          for (const rule of activeLineRules) {
            if (!matchedRuleIds.has(rule.id) && rule.pattern.test(body)) {
              matchedRuleIds.add(rule.id);
              violations.push({
                file: filePath,
                line: currentNewLine,
                rule: rule.id,
                message: rule.message,
                snippet: body.trim().slice(0, 140),
              });
            }
          }

          if (RAW_SQL_LINE_RE.test(body)) {
            violations.push({
              file: filePath,
              line: currentNewLine,
              rule: 'no-raw-sql-interpolation',
              message: 'Raw template interpolation inside SQL query',
              snippet: body.trim().slice(0, 140),
            });
          } else if (isPython && PYTHON_RAW_SQL_LINE_RE.test(body)) {
            violations.push({
              file: filePath,
              line: currentNewLine,
              rule: 'no-raw-sql-interpolation',
              message: 'Raw string interpolation inside Python SQL query',
              snippet: body.trim().slice(0, 140),
            });
          } else if (isRust && RUST_RAW_SQL_LINE_RE.test(body)) {
            violations.push({
              file: filePath,
              line: currentNewLine,
              rule: 'no-raw-sql-interpolation',
              message: 'Raw format! interpolation inside Rust SQL query',
              snippet: body.trim().slice(0, 140),
            });
          }
        }
      } else if (line.startsWith('-')) {
        if (!isNoisy) {
          deletions += 1;
        }
      } else if (line.startsWith(' ')) {
        currentNewLine += 1;
      }
    }

    // Catch multi-line template literals spanning added lines
    if (!isNoisy && addedLinesBuffer.length > 1) {
      const joined = addedLinesBuffer.map((entry) => entry.text).join('\n');
      const templateRe = /`(?:\\.|[^`\\])*`/gs;
      let tplMatch;
      while ((tplMatch = templateRe.exec(joined)) !== null) {
        const literal = tplMatch[0];
        if (!literal.includes('${') || !SQL_STATEMENT_RE.test(literal)) {
          continue;
        }
        const alreadyCaught = violations.some(
          (v) => v.file === filePath && v.rule === 'no-raw-sql-interpolation'
        );
        if (!alreadyCaught) {
          violations.push({
            file: filePath,
            line: addedLinesBuffer[0]?.line ?? 1,
            rule: 'no-raw-sql-interpolation',
            message: 'Raw template interpolation inside multi-line SQL template literal',
            snippet: literal.replace(/\s+/g, ' ').trim().slice(0, 140),
          });
        }
      }
    }
  }

  const totalLines = additions + deletions;
  if (totalLines > maxDiffLines) {
    violations.push({
      file: '(diff)',
      line: 0,
      rule: 'max-diff-lines',
      message: `Diff size ${totalLines} lines exceeds limit of ${maxDiffLines} lines`,
      snippet: `+${additions} / -${deletions} across ${files.length} file(s)`,
    });
  }

  return {
    passed: violations.length === 0,
    maxDiffLines,
    filesChanged: files.length,
    additions,
    deletions,
    totalLines,
    files,
    ignoredFiles,
    violations,
  };
}

function parseArgs(argv) {
  const envMaxDiff = process.env.MAX_DIFF_LINES
    ? Number.parseInt(process.env.MAX_DIFF_LINES, 10)
    : null;
  const args = {
    base: process.env.BASE_REF || 'origin/main',
    diffFile: null,
    config: process.env.GOVERNANCE_CONFIG_PATH || null,
    maxDiffLines: Number.isFinite(envMaxDiff) ? envMaxDiff : null,
    warnOnly: process.env.WARN_ONLY === 'true',
    overrideLabel: process.env.GOVERNANCE_OVERRIDE_LABEL || DEFAULT_OVERRIDE_LABEL,
    prLabels: process.env.PR_LABELS || '',
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--base' && argv[i + 1]) {
      args.base = argv[++i];
    } else if (token === '--diff-file' && argv[i + 1]) {
      args.diffFile = argv[++i];
    } else if (token === '--config' && argv[i + 1]) {
      args.config = argv[++i];
    } else if (token === '--max-diff-lines' && argv[i + 1]) {
      args.maxDiffLines = Number.parseInt(argv[++i], 10);
    } else if (token === '--warn-only') {
      args.warnOnly = true;
    } else if (token === '--override-label' && argv[i + 1]) {
      args.overrideLabel = argv[++i];
    } else if (token === '--json') {
      args.json = true;
    }
  }

  return args;
}

function readDiff(args) {
  if (args.diffFile) {
    return fs.readFileSync(path.resolve(args.diffFile), 'utf8');
  }
  try {
    return execFileSync('git', ['diff', '--unified=3', `${args.base}...HEAD`], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return execFileSync('git', ['diff', '--unified=3', args.base], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  }
}

function formatSummaryMarkdown(result) {
  const status = result.passed
    ? 'PASS'
    : result.overridden
      ? 'OVERRIDDEN'
      : result.warnOnly
        ? 'WARN-ONLY'
        : 'FAIL';
  const lines = [
    `### Anti-Weed Guardrails: ${status}`,
    '',
    `- Changed lines: \`${result.totalLines}\` (\`+${result.additions}\` / \`-${result.deletions}\`), limit \`${result.maxDiffLines}\``,
    `- Files checked: \`${result.filesChanged}\``,
    `- Violations: \`${result.violations.length}\``,
  ];
  if (result.overridden) {
    lines.push(`- Audited override: \`${result.overrideLabel}\``);
  }
  if (result.warnOnly && !result.passed) {
    lines.push('- Rollout mode: `--warn-only` (exit 0)');
  }

  if (result.violations.length > 0) {
    lines.push('', '| File | Line | Rule | Detail |', '|---|---:|---|---|');
    for (const v of result.violations) {
      lines.push(`| \`${v.file}\` | ${v.line || '—'} | \`${v.rule}\` | ${v.message} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadGovernanceConfig(args.config);
  const maxDiffLines = args.maxDiffLines ?? config.maxDiffLines ?? 250;
  const patch = readDiff(args);
  const rawResult = checkAntiWeedDiff(patch, {
    maxDiffLines,
    ignorePaths: config.ignorePaths,
  });
  const overridden = !rawResult.passed && hasOverrideLabel(args.prLabels, args.overrideLabel);
  const result = {
    ...rawResult,
    warnOnly: args.warnOnly,
    overridden,
    overrideLabel: overridden ? args.overrideLabel : null,
  };

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(result), 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.passed) {
    console.log(
      `Anti-Weed Guardrails PASSED (${result.filesChanged} file(s), ${result.totalLines}/${result.maxDiffLines} lines, 0 violations).`
    );
  } else {
    const headerPrefix = result.overridden
      ? 'Anti-Weed Guardrails OVERRIDDEN'
      : result.warnOnly
        ? 'Anti-Weed Guardrails WARN-ONLY'
        : 'Anti-Weed Guardrails FAILED';
    console.error(
      `${headerPrefix} (${result.violations.length} violation(s), ${result.totalLines}/${result.maxDiffLines} lines):`
    );
    for (const v of result.violations) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
      console.error(`- ${loc} [${v.rule}] ${v.message}: ${v.snippet}`);
    }
    if (result.overridden) {
      console.warn(
        `AUDIT OVERRIDE: Bypassing ${result.violations.length} Anti-Weed violation(s) due to label "${result.overrideLabel}".`
      );
    } else if (result.warnOnly) {
      console.warn(
        `WARN-ONLY: Exited 0 despite ${result.violations.length} Anti-Weed violation(s).`
      );
    }
  }

  if (result.passed || result.overridden || result.warnOnly) {
    process.exit(0);
  }
  process.exit(1);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
