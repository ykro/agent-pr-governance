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

/**
 * Loads optional .governance/risk-rules.json and merges with defaults.
 * @param {string} [configPath]
 */
export function loadRiskRules(configPath = '.governance/risk-rules.json') {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    return { ...DEFAULT_RULES, configSource: 'built-in defaults' };
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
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
    configSource: configPath,
  };
}

/**
 * Extracts changed files and non-noisy changed line count from a unified git diff.
 * @param {string} patch
 */
export function parseDiffMetadata(patch) {
  const files = new Set();
  let additions = 0;
  let deletions = 0;

  if (!patch || !patch.trim()) {
    return { files: [], additions: 0, deletions: 0, diffLines: 0 };
  }

  const sections = patch.split(/^diff --git /m).filter(Boolean);
  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const match = (lines[0] ?? '').match(/a\/(.+?)\s+b\/(.+)/);
    const filePath = match?.[2] ?? match?.[1] ?? '';
    if (!filePath) {
      continue;
    }
    if (NOISY_DIFF_FILE_PATTERN.test(filePath)) {
      if (LOCKFILE_PATTERN.test(filePath)) {
        files.add(filePath);
      }
      continue;
    }
    files.add(filePath);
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
  const parsed = input.patch ? parseDiffMetadata(input.patch) : null;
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
  const rules = loadRiskRules(args.config);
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
