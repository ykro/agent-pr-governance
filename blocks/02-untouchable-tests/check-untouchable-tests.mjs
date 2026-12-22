#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_FILE_PATTERN =
  /(^|\/)(__tests__|tests|test|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]+\.py|[^/]+_test\.py|conftest\.py|[^/]+_test\.rs)$/i;

const PYTHON_FILE_RE = /\.py$/i;
const RUST_FILE_RE = /\.rs$/i;

const ASSERTION_PATTERN =
  /\b(expect\s*\(|assert\s*\(|assert\.[a-zA-Z]+|should\.[a-zA-Z]+|toBe|toEqual|toStrictEqual|toContain|toThrow|rejects|resolves|self\.assert[A-Za-z_]*\s*\(|pytest\.raises\s*\()\b|\bassert\s+(?!=)|\b(?:assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|debug_assert_ne)!\s*\(/;

const SKIP_PATTERN =
  /\b(test|it|describe)\s*\.\s*(skip|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|@pytest\.mark\.(?:skip(?:if)?|xfail)\b|@unittest\.skip(?:If|Unless)?\b|\bpytest\.skip\s*\(|#\[\s*ignore(?:\s*=[^]]*)?\s*\]/;

const RUST_INLINE_TEST_CONTEXT_PATTERN =
  /#\[\s*cfg\s*\(\s*test\s*\)\s*\]|\bmod\s+tests?\b|#\[\s*test\s*\]/;
const RUST_TEST_ATTR_PATTERN = /#\[\s*test\s*\]/;
const RUST_INLINE_TEST_REMOVAL_PATTERN =
  /#\[\s*test\s*\]|\b(?:assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|debug_assert_ne)!\s*\(/;
const RUST_IGNORE_PATTERN = /#\[\s*ignore(?:\s*=[^]]*)?\s*\]/;

const COMMENT_ONLY_LINE_PATTERN = /^(\/\/|\/\*|\*|\*\/)/;
const PYTHON_COMMENT_ONLY_LINE_PATTERN = /^#/;

const JS_IMPORT_START_PATTERN =
  /^\s*import(?:\s+type)?\s+(?:\*|\{|['"]|[A-Za-z_$])/;

const JS_IMPORT_END_PATTERN =
  /(?:^|\s)from\s+['"][^'"]+['"]\s*;?\s*$|^\s*import\s+['"][^'"]+['"]\s*;?\s*$/;

const PY_IMPORT_START_PATTERN =
  /^\s*(?:import\s+[A-Za-z_]|from\s+[A-Za-z0-9_.]+\s+import\s+)/;

const RS_IMPORT_START_PATTERN = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+/;
const RS_IMPORT_END_PATTERN = /;\s*(?:\/\/.*)?$/;

const TEST_BLOCK_PATTERN =
  /\b(it|test|describe)\s*\(|^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(|#\[\s*test\s*\]/;

/**
 * Returns true if the given file path is recognized as a TS/JS, Python, or Rust test file.
 * @param {string} filePath
 */
export function isTestFile(filePath) {
  return TEST_FILE_PATTERN.test(filePath);
}

function isImportStart(body, isPython, isRust) {
  if (isPython) return PY_IMPORT_START_PATTERN.test(body);
  if (isRust) return RS_IMPORT_START_PATTERN.test(body);
  return JS_IMPORT_START_PATTERN.test(body);
}

function isImportEnd(body, isPython, isRust, isStartLine = false) {
  if (isPython) {
    if (body.trimEnd().endsWith('\\')) return false;
    if (isStartLine) {
      return !body.includes('(') || body.includes(')');
    }
    return body.includes(')');
  }
  if (isRust) {
    return RS_IMPORT_END_PATTERN.test(body);
  }
  return JS_IMPORT_END_PATTERN.test(body);
}

function isCommentOnlyLine(trimmed, isPython) {
  if (isPython) return PYTHON_COMMENT_ONLY_LINE_PATTERN.test(trimmed);
  return COMMENT_ONLY_LINE_PATTERN.test(trimmed);
}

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
    return { ignorePaths: [], configSource: null };
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  return {
    ignorePaths: Array.isArray(raw.ignorePaths)
      ? raw.ignorePaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
      : [],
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
 * Enforces Untouchable Tests rules on a unified git diff.
 * @param {string} patch
 * @param {{ isBugfix?: boolean, ignorePaths?: string[] }} [options]
 */
export function checkUntouchableTests(patch, options = {}) {
  const isBugfix = Boolean(options.isBugfix);
  const ignorePaths = Array.isArray(options.ignorePaths) ? options.ignorePaths : [];
  const violations = [];
  const testFilesTouched = [];
  const ignoredFiles = [];

  if (!patch || !patch.trim()) {
    return {
      passed: true,
      isBugfix,
      testFilesTouched: [],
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

    const isPython = PYTHON_FILE_RE.test(filePath);
    const isRust = RUST_FILE_RE.test(filePath);
    const matchedTestPath = isTestFile(filePath);

    const hunks = [];
    let currentHunk = null;
    for (const line of lines) {
      if (line.startsWith('+++') || line.startsWith('---')) {
        continue;
      }
      if (line.startsWith('@@ ')) {
        if (currentHunk && currentHunk.lines.length > 0) {
          hunks.push(currentHunk);
        }
        currentHunk = { header: line, lines: [], isRustInlineTest: false };
        continue;
      }
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
        if (!currentHunk) {
          currentHunk = { header: '', lines: [], isRustInlineTest: false };
        }
        currentHunk.lines.push(line);
      }
    }
    if (currentHunk && currentHunk.lines.length > 0) {
      hunks.push(currentHunk);
    }

    let hasRustInlineTestViolation = false;
    if (!matchedTestPath && isRust) {
      for (const hunk of hunks) {
        const hasTestContext =
          RUST_INLINE_TEST_CONTEXT_PATTERN.test(hunk.header) ||
          hunk.lines.some((line) => RUST_INLINE_TEST_CONTEXT_PATTERN.test(line.slice(1)));
        const hasAddedIgnore = hunk.lines.some(
          (line) => line.startsWith('+') && RUST_IGNORE_PATTERN.test(line.slice(1))
        );
        const hasRemovedTestAttr = hunk.lines.some(
          (line) => line.startsWith('-') && RUST_TEST_ATTR_PATTERN.test(line.slice(1))
        );
        const hasRemovedInlineAssertion =
          hasTestContext &&
          hunk.lines.some(
            (line) => line.startsWith('-') && RUST_INLINE_TEST_REMOVAL_PATTERN.test(line.slice(1))
          );

        if (hasTestContext || hasAddedIgnore || hasRemovedTestAttr) {
          hunk.isRustInlineTest = true;
        }
        if (hasAddedIgnore || hasRemovedTestAttr || hasRemovedInlineAssertion) {
          hasRustInlineTestViolation = true;
        }
      }
    }

    if (!matchedTestPath && !hasRustInlineTestViolation) {
      continue;
    }

    if (matchesIgnorePath(filePath, ignorePaths)) {
      ignoredFiles.push(filePath);
      continue;
    }

    testFilesTouched.push(filePath);

    if (matchedTestPath && lines.some((line) => line.startsWith('deleted file mode'))) {
      violations.push({
        file: filePath,
        rule: 'deleted-test-file',
        message: 'Deleted test file',
        snippet: filePath,
      });
      continue;
    }

    let removedAssertions = 0;
    let addedAssertions = 0;
    let firstRemovedCodeLine = null;

    for (const hunk of hunks) {
      if (!matchedTestPath && !hunk.isRustInlineTest) {
        continue;
      }

      let hunkHasAddedImport = false;
      let inNewImport = false;
      for (const line of hunk.lines) {
        const body = line.slice(1);
        if (line.startsWith(' ')) {
          if (isImportStart(body, isPython, isRust)) {
            inNewImport = !isImportEnd(body, isPython, isRust, true);
          } else if (inNewImport && isImportEnd(body, isPython, isRust, false)) {
            inNewImport = false;
          }
        } else if (line.startsWith('+')) {
          if (isImportStart(body, isPython, isRust)) {
            hunkHasAddedImport = true;
            inNewImport = !isImportEnd(body, isPython, isRust, true);
          } else if (inNewImport) {
            hunkHasAddedImport = true;
            if (isImportEnd(body, isPython, isRust, false)) {
              inNewImport = false;
            }
          }
        }
      }

      let inOldImport = false;
      for (const line of hunk.lines) {
        const body = line.slice(1);
        if (line.startsWith(' ')) {
          if (isImportStart(body, isPython, isRust)) {
            inOldImport = !isImportEnd(body, isPython, isRust, true);
          } else if (inOldImport && isImportEnd(body, isPython, isRust, false)) {
            inOldImport = false;
          }
          continue;
        }

        if (line.startsWith('+')) {
          if (SKIP_PATTERN.test(body)) {
            violations.push({
              file: filePath,
              rule: 'skipped-or-focused-test',
              message: 'Added skipped or focused test directive',
              snippet: body.trim().slice(0, 140),
            });
          }
          if (ASSERTION_PATTERN.test(body)) {
            addedAssertions += 1;
          }
        } else if (line.startsWith('-')) {
          if (ASSERTION_PATTERN.test(body)) {
            removedAssertions += 1;
          }

          if (!matchedTestPath) {
            // Inline Rust #[cfg(test)] mode: only flag removed test attributes/assertions in bugfix mode
            if (isBugfix && RUST_INLINE_TEST_REMOVAL_PATTERN.test(body)) {
              if (firstRemovedCodeLine === null) {
                firstRemovedCodeLine = body.trim().slice(0, 140);
              }
            }
            continue;
          }

          let isImportRemoval = false;
          if (isImportStart(body, isPython, isRust)) {
            isImportRemoval = true;
            inOldImport = !isImportEnd(body, isPython, isRust, true);
          } else if (inOldImport) {
            isImportRemoval = true;
            if (isImportEnd(body, isPython, isRust, false)) {
              inOldImport = false;
            }
          }
          if (
            ASSERTION_PATTERN.test(body) ||
            TEST_BLOCK_PATTERN.test(body) ||
            SKIP_PATTERN.test(body)
          ) {
            isImportRemoval = false;
          }

          if (isBugfix) {
            const trimmed = body.trim();
            if (
              trimmed.length > 0 &&
              !isCommentOnlyLine(trimmed, isPython) &&
              !(isImportRemoval && hunkHasAddedImport)
            ) {
              if (firstRemovedCodeLine === null) {
                firstRemovedCodeLine = trimmed.slice(0, 140);
              }
            }
          }
        }
      }
    }

    if (firstRemovedCodeLine !== null) {
      violations.push({
        file: filePath,
        rule: 'untouchable-test-oracle',
        message:
          'Modified or removed existing test line during a bugfix (add a new regression test instead)',
        snippet: firstRemovedCodeLine,
      });
    }

    if (removedAssertions > addedAssertions) {
      violations.push({
        file: filePath,
        rule: 'removed-assertions',
        message: `Removed ${removedAssertions - addedAssertions} net test assertion(s)`,
        snippet: `removed=${removedAssertions}, added=${addedAssertions}`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    isBugfix,
    testFilesTouched,
    ignoredFiles,
    violations,
  };
}

function parseArgs(argv) {
  const args = {
    base: process.env.BASE_REF || 'origin/main',
    diffFile: null,
    config: process.env.GOVERNANCE_CONFIG_PATH || null,
    bugfix: process.env.PR_IS_BUGFIX === 'true',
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
    } else if (token === '--bugfix') {
      args.bugfix = true;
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
    `### Untouchable Tests: ${status}`,
    '',
    `- Mode: \`${result.isBugfix ? 'bugfix (strict oracle)' : 'standard'}\``,
    `- Test files touched: \`${result.testFilesTouched.length}\``,
    `- Violations: \`${result.violations.length}\``,
  ];
  if (result.overridden) {
    lines.push(`- Audited override: \`${result.overrideLabel}\``);
  }
  if (result.warnOnly && !result.passed) {
    lines.push('- Rollout mode: `--warn-only` (exit 0)');
  }

  if (result.violations.length > 0) {
    lines.push('', '| File | Rule | Detail |', '|---|---|---|');
    for (const v of result.violations) {
      lines.push(`| \`${v.file}\` | \`${v.rule}\` | ${v.message} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadGovernanceConfig(args.config);
  const patch = readDiff(args);
  const rawResult = checkUntouchableTests(patch, {
    isBugfix: args.bugfix,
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
      `Untouchable Tests PASSED (${result.testFilesTouched.length} test file(s) checked, mode=${result.isBugfix ? 'bugfix' : 'standard'}).`
    );
  } else {
    const headerPrefix = result.overridden
      ? 'Untouchable Tests OVERRIDDEN'
      : result.warnOnly
        ? 'Untouchable Tests WARN-ONLY'
        : 'Untouchable Tests FAILED';
    console.error(
      `${headerPrefix} (${result.violations.length} violation(s) across ${result.testFilesTouched.length} test file(s)):`
    );
    for (const v of result.violations) {
      console.error(`- ${v.file} [${v.rule}] ${v.message}: ${v.snippet}`);
    }
    if (result.overridden) {
      console.warn(
        `AUDIT OVERRIDE: Bypassing ${result.violations.length} Untouchable Tests violation(s) due to label "${result.overrideLabel}".`
      );
    } else if (result.warnOnly) {
      console.warn(
        `WARN-ONLY: Exited 0 despite ${result.violations.length} Untouchable Tests violation(s).`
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
