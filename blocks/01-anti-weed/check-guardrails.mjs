#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NOISY_DIFF_FILE_PATTERN =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|(^|\/)dist\/|\.min\.(js|css)$/i;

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

const SQL_STATEMENT_RE =
  /\b(?:SELECT\b[\s\S]*?\bFROM\b|UPDATE\b[\s\S]*?\bSET\b|DELETE\s+FROM\b|INSERT\s+INTO\b)/;
const RAW_SQL_LINE_RE =
  /\b(?:SELECT\b[^`]*?\bFROM\b|UPDATE\b[^`]*?\bSET\b|DELETE\s+FROM\b|INSERT\s+INTO\b|ORDER\s+BY\b|WHERE\b)[^`]*?\$\{|\b(?:SELECT\b[^`]*?\$\{[^`]*?\bFROM\b|UPDATE\b[^`]*?\$\{[^`]*?\bSET\b)/;

/**
 * Checks a unified git diff for anti-weed violations and diff size limits.
 * @param {string} patch
 * @param {{ maxDiffLines?: number }} [options]
 */
export function checkAntiWeedDiff(patch, options = {}) {
  const maxDiffLines =
    typeof options.maxDiffLines === 'number' && Number.isFinite(options.maxDiffLines)
      ? options.maxDiffLines
      : 250;

  const violations = [];
  const files = [];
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
      violations: [],
    };
  }

  const sections = patch.split(/^diff --git /m).filter(Boolean);

  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const header = lines[0] ?? '';
    const match = header.match(/a\/(.+?)\s+b\/(.+)/);
    const filePath = match?.[2] ?? match?.[1] ?? '(unknown)';
    const isNoisy = NOISY_DIFF_FILE_PATTERN.test(filePath);

    if (!isNoisy) {
      files.push(filePath);
    }

    let currentNewLine = 0;
    const addedLinesBuffer = [];

    for (const line of lines) {
      if (line.startsWith('@@ ')) {
        const hunkMatch = line.match(/\+(\d+)/);
        currentNewLine = hunkMatch ? Number.parseInt(hunkMatch[1], 10) - 1 : 0;
        continue;
      }
      if (line.startsWith('+++') || line.startsWith('---')) {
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
          for (const rule of LINE_RULES) {
            if (rule.pattern.test(body)) {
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
    violations,
  };
}

function parseArgs(argv) {
  const args = {
    base: process.env.BASE_REF || 'origin/main',
    diffFile: null,
    maxDiffLines: Number.parseInt(process.env.MAX_DIFF_LINES || '250', 10),
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--base' && argv[i + 1]) {
      args.base = argv[++i];
    } else if (token === '--diff-file' && argv[i + 1]) {
      args.diffFile = argv[++i];
    } else if (token === '--max-diff-lines' && argv[i + 1]) {
      args.maxDiffLines = Number.parseInt(argv[++i], 10);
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
  const status = result.passed ? 'PASS' : 'FAIL';
  const lines = [
    `### Anti-Weed Guardrails: ${status}`,
    '',
    `- Changed lines: \`${result.totalLines}\` (\`+${result.additions}\` / \`-${result.deletions}\`), limit \`${result.maxDiffLines}\``,
    `- Files checked: \`${result.filesChanged}\``,
    `- Violations: \`${result.violations.length}\``,
  ];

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
  const patch = readDiff(args);
  const result = checkAntiWeedDiff(patch, { maxDiffLines: args.maxDiffLines });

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
    console.error(
      `Anti-Weed Guardrails FAILED (${result.violations.length} violation(s), ${result.totalLines}/${result.maxDiffLines} lines):`
    );
    for (const v of result.violations) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
      console.error(`- ${loc} [${v.rule}] ${v.message}: ${v.snippet}`);
    }
  }

  process.exit(result.passed ? 0 : 1);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
