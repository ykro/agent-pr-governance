#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_RULES = {
  tier2Critical: [
    '**/auth/**',
    '**/payment/**',
    '**/payments/**',
    '**/billing/**',
    '**/security/**',
    '**/jwt/**',
    '**/scim/**',
    '**/passkey/**',
    '**/crypto/**',
    '**/serve-static/**',
    '**/*serve-static*',
    '**/proxy/**',
    '**/*proxy*',
    '**/cors/**',
    '**/*cors*',
    '**/csrf/**',
    '**/*csrf*',
    '**/sanitize/**',
    '**/*sanitize*',
    '**/password/**',
    '**/*password*',
    'url/src/lib.rs',
    '**/.env*',
    '.github/workflows/**',
    '**/package.json',
    '**/pnpm-lock.yaml',
    '**/package-lock.json',
    '**/pyproject.toml',
    '**/requirements*.txt',
    '**/uv.lock',
    '**/poetry.lock',
    '**/Cargo.toml',
    '**/Cargo.lock',
    '**/Dockerfile*',
  ],
  tier1Standard: ['src/**', 'packages/**', 'lib/**', 'app/**'],
  maxStandardDiffLines: 150,
  highRiskKeywords: [
    'security',
    'auth',
    'authentication',
    'authorization',
    'payment',
    'payments',
    'billing',
    'checkout',
    'transaction',
    'concurrency',
    'atomic',
    'race condition',
    'migration',
    'sql injection',
    'xss',
    'csrf',
    'token',
    'secret',
  ],
};

const LOW_RISK_FILE_PATTERN =
  /(\.(md|mdx|txt)$|(^|\/)(README|CHANGELOG|LICENSE|docs\/|tests\/|test\/|__tests__\/|e2e\/)|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]+\.py|[^/]+_test\.py|conftest\.py|[^/]+_test\.rs)$)/i;

const LOCKFILE_PATTERN =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$/i;

const NOISY_DIFF_FILE_PATTERN =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$|(^|\/)dist\/|\.min\.(js|css)$/i;

/**
 * Converts a simple glob pattern (*, **, ?) into a RegExp and tests a normalized path.
 * @param {string} filePath
 * @param {string[]} patterns
 */
export function matchesAnyGlob(filePath, patterns = []) {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const regexStr = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
      .replace(/\*\*/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/__GLOBSTAR_SLASH__/g, '(?:.+/)?')
      .replace(/__GLOBSTAR__/g, '.*');
    const regex = new RegExp(`^${regexStr}$`, 'i');
    if (regex.test(normalized)) {
      return true;
    }
  }
  return false;
}

function unquoteGitPath(raw) {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\([\\"'tnr])/g, (_m, ch) => {
      if (ch === 't') return '\t';
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return s;
}

/**
 * Parses oldPath and newPath from a `diff --git` header (without the leading `diff --git `).
 * Handles git-quoted paths and spaces.
 * @param {string} header
 */
export function parseDiffHeaderPaths(header) {
  const line = (header ?? '').trim();
  const quotedMatch = line.match(/^("(?:\\.|[^"\\])*"|\S+)\s+("(?:\\.|[^"\\])*"|\S+)$/);
  if (quotedMatch) {
    const rawOld = unquoteGitPath(quotedMatch[1]);
    const rawNew = unquoteGitPath(quotedMatch[2]);
    if (rawOld.startsWith('a/') && rawNew.startsWith('b/')) {
      return { oldPath: rawOld.slice(2), newPath: rawNew.slice(2) };
    }
  }
  const unquotedMatch = line.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (unquotedMatch) {
    return { oldPath: unquotedMatch[1], newPath: unquotedMatch[2] };
  }
  const fallbackMatch = line.match(
    /(?:"a\/((?:\\.|[^"\\])*)"|a\/(.+?))\s+(?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))/
  );
  if (fallbackMatch) {
    const oldRaw =
      fallbackMatch[1] !== undefined
        ? unquoteGitPath(`"${fallbackMatch[1]}"`)
        : fallbackMatch[2];
    const newRaw =
      fallbackMatch[3] !== undefined
        ? unquoteGitPath(`"${fallbackMatch[3]}"`)
        : fallbackMatch[4];
    return { oldPath: oldRaw ?? '', newPath: newRaw ?? '' };
  }
  return { oldPath: '', newPath: '' };
}

function parseRiskRulesJson(rawText, configSource) {
  const raw = JSON.parse(rawText);
  return {
    tier2Critical: Array.isArray(raw.tier2Critical)
      ? raw.tier2Critical
      : DEFAULT_RULES.tier2Critical,
    tier1Standard: Array.isArray(raw.tier1Standard)
      ? raw.tier1Standard
      : DEFAULT_RULES.tier1Standard,
    maxStandardDiffLines:
      typeof raw.maxStandardDiffLines === 'number' && raw.maxStandardDiffLines > 0
        ? raw.maxStandardDiffLines
        : DEFAULT_RULES.maxStandardDiffLines,
    highRiskKeywords: Array.isArray(raw.highRiskKeywords)
      ? raw.highRiskKeywords
      : DEFAULT_RULES.highRiskKeywords,
    configSource,
  };
}

/**
 * Loads optional .governance/risk-rules.json and merges with defaults.
 * In CI PR runs (when GITHUB_BASE_REF is set and allowLocalConfig is false),
 * reads rules from `origin/<baseRef>` to prevent PR-HEAD self-tampering.
 * @param {string} [configPath]
 * @param {{ allowLocalConfig?: boolean, baseRef?: string, cwd?: string }} [options]
 */
export function loadRiskRules(configPath = '.governance/risk-rules.json', options = {}) {
  const allowLocalConfig = Boolean(options.allowLocalConfig);
  const baseRef = (options.baseRef ?? process.env.GITHUB_BASE_REF ?? '').trim();
  const cwd = options.cwd || process.cwd();

  if (baseRef && !allowLocalConfig) {
    const relPath = configPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const gitRef = baseRef.startsWith('origin/') ? baseRef : `origin/${baseRef}`;
    const refSpec = `${gitRef}:${relPath}`;
    try {
      const rawText = execFileSync('git', ['show', refSpec], {
        encoding: 'utf8',
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return parseRiskRulesJson(rawText, refSpec);
    } catch {
      return { ...DEFAULT_RULES, configSource: 'built-in defaults' };
    }
  }

  const resolved = path.resolve(cwd, configPath);
  if (!fs.existsSync(resolved)) {
    return { ...DEFAULT_RULES, configSource: 'built-in defaults' };
  }
  return parseRiskRulesJson(fs.readFileSync(resolved, 'utf8'), configPath);
}

/**
 * Extracts changed files and non-noisy changed line count from a unified git diff.
 * Checks both oldPath and newPath against tier2Critical BEFORE skipping noisy files.
 * @param {string} patch
 * @param {string[]} [tier2Critical]
 */
export function parseDiffMetadata(patch, tier2Critical = DEFAULT_RULES.tier2Critical) {
  const files = new Set();
  let additions = 0;
  let deletions = 0;

  if (!patch || !patch.trim()) {
    return { files: [], additions: 0, deletions: 0, diffLines: 0 };
  }

  const sections = patch.split(/^diff --git /m).filter(Boolean);
  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const { oldPath, newPath } = parseDiffHeaderPaths(lines[0] ?? '');
    const paths = Array.from(new Set([oldPath, newPath].filter(Boolean)));
    if (paths.length === 0) {
      continue;
    }

    // Check tier2Critical and lockfiles BEFORE skipping noisy patterns
    for (const p of paths) {
      if (matchesAnyGlob(p, tier2Critical) || LOCKFILE_PATTERN.test(p)) {
        files.add(p);
      }
    }

    if (paths.every((p) => NOISY_DIFF_FILE_PATTERN.test(p))) {
      continue;
    }

    for (const p of paths) {
      files.add(p);
    }

    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith('@@ ')) {
        inHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }

  return {
    files: Array.from(files),
    additions,
    deletions,
    diffLines: additions + deletions,
  };
}

/**
 * Classifies a pull request into tier0_low, tier1_standard, or tier2_critical.
 * Auto-merge is always disabled across all tiers.
 * @param {{ patch?: string, files?: string[], diffLines?: number, title?: string, body?: string, rules?: ReturnType<typeof loadRiskRules> }} input
 */
export function classifyPrRisk(input) {
  const rules = input.rules ?? { ...DEFAULT_RULES, configSource: 'built-in defaults' };
  const parsed = input.patch ? parseDiffMetadata(input.patch, rules.tier2Critical) : null;
  const files = input.files ?? parsed?.files ?? [];
  const diffLines =
    typeof input.diffLines === 'number' ? input.diffLines : parsed?.diffLines ?? 0;

  const reasons = [];

  const criticalFiles = files.filter((f) => matchesAnyGlob(f, rules.tier2Critical));
  if (criticalFiles.length > 0) {
    reasons.push(`critical path match (${criticalFiles.join(', ')})`);
  }

  if (diffLines > rules.maxStandardDiffLines) {
    reasons.push(`large diff (${diffLines} lines > ${rules.maxStandardDiffLines})`);
  }

  const combinedText = `${input.title ?? ''} ${input.body ?? ''}`.toLowerCase();
  const matchedKeywords = [];
  for (const kw of rules.highRiskKeywords) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, 'i');
    if (re.test(combinedText)) {
      matchedKeywords.push(kw.toLowerCase());
    }
  }
  if (matchedKeywords.length > 0) {
    reasons.push(`high-risk keywords (${matchedKeywords.join(', ')})`);
  }

  let riskTier = 'tier1_standard';
  if (reasons.length > 0) {
    riskTier = 'tier2_critical';
  } else {
    const touchesCore = files.some(
      (f) =>
        matchesAnyGlob(f, rules.tier1Standard) &&
        !LOW_RISK_FILE_PATTERN.test(f)
    );
    const allLowRisk = files.length > 0 && !touchesCore && files.every((f) => LOW_RISK_FILE_PATTERN.test(f));
    if (allLowRisk) {
      riskTier = 'tier0_low';
      reasons.push(`docs or test-only scope (${files.join(', ')})`);
    } else {
      reasons.push('standard code change; no critical paths or keywords matched');
    }
  }

  const requiredReviewers = riskTier === 'tier2_critical' ? 2 : 1;
  const riskLevel = riskTier === 'tier2_critical' ? 'high_risk' : 'routine';
  const label = `risk:${riskTier}`;

  return {
    riskTier,
    riskLevel,
    requiredReviewers,
    autoMergeAllowed: false,
    labels: [label],
    reasons,
    diffLines,
    files,
    configSource: rules.configSource,
  };
}

function parseArgs(argv) {
  const args = {
    base: process.env.BASE_REF || 'origin/main',
    diffFile: null,
    title: process.env.PR_TITLE || '',
    body: process.env.PR_BODY || '',
    config: process.env.RISK_RULES_PATH || '.governance/risk-rules.json',
    allowLocalConfig: false,
    failOnCritical: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--base' && argv[i + 1]) {
      args.base = argv[++i];
    } else if (token === '--diff-file' && argv[i + 1]) {
      args.diffFile = argv[++i];
    } else if (token === '--title' && argv[i + 1]) {
      args.title = argv[++i];
    } else if (token === '--body' && argv[i + 1]) {
      args.body = argv[++i];
    } else if (token === '--config' && argv[i + 1]) {
      args.config = argv[++i];
    } else if (token === '--allow-local-config') {
      args.allowLocalConfig = true;
    } else if (token === '--fail-on-critical') {
      args.failOnCritical = true;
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
  return [
    `### PR Risk Router: \`${result.riskTier}\``,
    '',
    `- Required human reviewers: \`${result.requiredReviewers}\``,
    `- Auto-merge allowed: \`false\``,
    `- Label: \`${result.labels[0]}\``,
    `- Changed lines: \`${result.diffLines}\` across \`${result.files.length}\` file(s)`,
    `- Reasons: ${result.reasons.join('; ')}`,
    '',
  ].join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rules = loadRiskRules(args.config, {
    allowLocalConfig: args.allowLocalConfig,
  });
  const patch = readDiff(args);
  const result = classifyPrRisk({
    patch,
    title: args.title,
    body: args.body,
    rules,
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(result), 'utf8');
  }

  if (process.env.GITHUB_OUTPUT) {
    const out = [
      `risk_tier=${result.riskTier}`,
      `risk_level=${result.riskLevel}`,
      `required_reviewers=${result.requiredReviewers}`,
      `auto_merge_allowed=false`,
      `risk_label=${result.labels[0]}`,
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${out}\n`, 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Risk Router: ${result.riskTier} | reviewers=${result.requiredReviewers} | auto-merge=false | reasons: ${result.reasons.join('; ')}`
    );
  }

  if (args.failOnCritical && result.riskTier === 'tier2_critical') {
    process.exit(1);
  }
  process.exit(0);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
