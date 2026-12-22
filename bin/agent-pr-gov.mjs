#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  checkSlopGuardDiff,
  loadGovernanceConfig,
} from '../blocks/01-slop-guard/check-guardrails.mjs';
import { checkUntouchableTests } from '../blocks/02-untouchable-tests/check-untouchable-tests.mjs';
import {
  classifyPrRisk,
  loadRiskRules,
} from '../blocks/03-risk-router/route-pr-risk.mjs';

export function formatHelp() {
  return [
    'agent-pr-gov — Zero-config local pre-push governance check ($0, <5ms)',
    '',
    'Runs Blocks 01 (Slop Guard), 02 (Untouchable Tests), and 03 (Risk Router)',
    'on your local branch or staged diff before you push to CI.',
    '',
    'Usage:',
    '  agent-pr-gov check [options]',
    '  npx --yes github:ykro/agent-pr-governance check [options]',
    '',
    'Options:',
    '  --base <ref>            Base git ref to diff against (default: auto origin/main -> main -> HEAD)',
    '  --staged                Inspect only staged changes (git diff --cached)',
    '  --diff-file <path>      Read a unified diff from a file instead of running git',
    '  --bugfix                Enforce strict Block 02 untouchable-test oracle mode',
    '  --warn-only             Print violations and exit 0 (shadow mode)',
    '  --title <text>          PR or commit title used by Block 03 risk classification',
    '  --max-diff-lines <n>    Override Block 01 max changed lines (default: 250)',
    '  --config <path>         Path to .governance/config.json',
    '  --risk-rules <path>     Path to .governance/risk-rules.json',
    '  --allow-local-config    Load .governance/*.json from the working tree',
    '  --json                  Emit machine-readable JSON output',
    '  -h, --help              Show this help message',
    '',
    'Examples:',
    '  agent-pr-gov check',
    '  agent-pr-gov check --base origin/main --bugfix',
    '  agent-pr-gov check --staged --warn-only',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const args = {
    command: 'check',
    help: false,
    base: null,
    staged: false,
    diffFile: null,
    bugfix: false,
    warnOnly: false,
    title: '',
    maxDiffLines: null,
    config: null,
    riskRules: '.governance/risk-rules.json',
    allowLocalConfig: false,
    json: false,
  };

  let idx = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    args.command = argv[0];
    idx = 1;
  }

  for (let i = idx; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--base' && argv[i + 1]) {
      args.base = argv[++i];
    } else if (token === '--staged') {
      args.staged = true;
    } else if (token === '--diff-file' && argv[i + 1]) {
      args.diffFile = argv[++i];
    } else if (token === '--bugfix') {
      args.bugfix = true;
    } else if (token === '--warn-only') {
      args.warnOnly = true;
    } else if (token === '--title' && argv[i + 1]) {
      args.title = argv[++i];
    } else if (token === '--max-diff-lines' && argv[i + 1]) {
      args.maxDiffLines = Number.parseInt(argv[++i], 10);
    } else if (token === '--config' && argv[i + 1]) {
      args.config = argv[++i];
    } else if (token === '--risk-rules' && argv[i + 1]) {
      args.riskRules = argv[++i];
    } else if (token === '--allow-local-config') {
      args.allowLocalConfig = true;
    } else if (token === '--json') {
      args.json = true;
    }
  }

  if (args.command === 'help') {
    args.help = true;
  }

  return args;
}

function tryGit(gitArgs, cwd) {
  try {
    return execFileSync('git', gitArgs, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

export function resolveLocalBaseRef(requestedBase, cwd = process.cwd()) {
  if (requestedBase) {
    return requestedBase;
  }
  const candidates = ['origin/main', 'main', 'origin/master', 'master'];
  for (const ref of candidates) {
    const verified = tryGit(['rev-parse', '--verify', '--quiet', ref], cwd);
    if (verified !== null) {
      return ref;
    }
  }
  return 'HEAD';
}

export function readLocalDiff(args, cwd = process.cwd()) {
  if (args.diffFile) {
    return {
      source: args.diffFile,
      patch: fs.readFileSync(path.resolve(cwd, args.diffFile), 'utf8'),
    };
  }

  if (args.staged) {
    const staged = tryGit(['diff', '--cached', '--unified=3'], cwd);
    if (staged === null) {
      throw new Error('Failed to read staged git diff. Run inside a git repository or pass --diff-file.');
    }
    return { source: 'git diff --cached', patch: staged };
  }

  const baseRef = resolveLocalBaseRef(args.base, cwd);
  const mergeBase = tryGit(['merge-base', baseRef, 'HEAD'], cwd)?.trim();
  if (mergeBase) {
    const diffFromMergeBase = tryGit(['diff', '--unified=3', mergeBase], cwd);
    if (diffFromMergeBase !== null) {
      return { source: `${baseRef} (merge-base + working tree)`, patch: diffFromMergeBase };
    }
  }

  const diffFromBase = tryGit(['diff', '--unified=3', baseRef], cwd);
  if (diffFromBase !== null) {
    return { source: baseRef, patch: diffFromBase };
  }

  const diffFromHead = tryGit(['diff', '--unified=3', 'HEAD'], cwd);
  if (diffFromHead !== null) {
    return { source: 'HEAD', patch: diffFromHead };
  }

  const cachedFallback = tryGit(['diff', '--cached', '--unified=3'], cwd);
  if (cachedFallback !== null) {
    return { source: 'git diff --cached', patch: cachedFallback };
  }

  throw new Error(
    `Could not read git diff against "${baseRef}". Run inside a git repository or pass --diff-file <path>.`
  );
}

export function runLocalCheck(args, cwd = process.cwd()) {
  const startedAt = performance.now();
  const config = loadGovernanceConfig(args.config, {
    allowLocalConfig: args.allowLocalConfig,
  });
  const riskRules = loadRiskRules(args.riskRules, {
    allowLocalConfig: args.allowLocalConfig,
  });

  const { source, patch } = readLocalDiff(args, cwd);
  const title =
    args.title ||
    tryGit(['log', '-1', '--pretty=%s'], cwd)?.trim() ||
    '';
  const isBugfix = args.bugfix || /^fix(\(.+\))?:/i.test(title);
  const maxDiffLines =
    Number.isFinite(args.maxDiffLines) && args.maxDiffLines > 0
      ? args.maxDiffLines
      : config.maxDiffLines ?? 250;

  const block01 = checkSlopGuardDiff(patch, {
    maxDiffLines,
    ignorePaths: config.ignorePaths,
  });
  const block02 = checkUntouchableTests(patch, {
    isBugfix,
    ignorePaths: config.ignorePaths,
  });
  const block03 = classifyPrRisk({
    patch,
    title,
    rules: riskRules,
  });

  const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
  const totalViolations = block01.violations.length + block02.violations.length;
  const passed = block01.passed && block02.passed;

  return {
    passed,
    warnOnly: args.warnOnly,
    source,
    title,
    isBugfix,
    elapsedMs,
    totalViolations,
    block01,
    block02,
    block03,
  };
}

function printHumanReport(result) {
  const statusLabel = result.passed
    ? 'PASS'
    : result.warnOnly
      ? 'WARN-ONLY'
      : 'BLOCKED';

  console.log('====================================================================');
  console.log('  agent-pr-gov · Local Pre-Push Check ($0 API keys)');
  console.log('====================================================================');
  console.log(`Diff     : ${result.source}`);
  if (result.title) {
    console.log(`Title    : ${result.title}`);
  }
  console.log(
    `Size     : ${result.block01.totalLines} lines (+${result.block01.additions} / -${result.block01.deletions}) across ${result.block01.filesChanged} file(s)`
  );
  console.log('');

  console.log(
    `[Block 01 · Slop Guard]        ${result.block01.passed ? 'PASS' : 'BLOCKED'} (${result.block01.violations.length} violation(s))`
  );
  for (const v of result.block01.violations) {
    const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
    console.log(`  - ${loc} [${v.rule}] ${v.message}`);
  }

  console.log(
    `[Block 02 · Untouchable Tests] ${result.block02.passed ? 'PASS' : 'BLOCKED'} (${result.block02.violations.length} violation(s), mode=${result.isBugfix ? 'bugfix' : 'standard'})`
  );
  for (const v of result.block02.violations) {
    console.log(`  - ${v.file} [${v.rule}] ${v.message}`);
  }

  console.log(
    `[Block 03 · Risk Router]       ${result.block03.riskTier.toUpperCase()} (reviewers: ${result.block03.requiredReviewers}, auto-merge: ${result.block03.autoMergeAllowed})`
  );
  console.log(`  - Labels : ${result.block03.labels.join(', ')}`);
  console.log(`  - Reasons: ${result.block03.reasons.join('; ')}`);
  console.log('');
  console.log('--------------------------------------------------------------------');
  console.log(
    `Result: ${statusLabel} (${result.totalViolations} violation(s) checked in ${result.elapsedMs}ms at $0.00).`
  );
  console.log('--------------------------------------------------------------------');
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(formatHelp());
    process.exit(0);
  }

  if (args.command !== 'check') {
    console.error(`Unknown command: "${args.command}". Run "agent-pr-gov --help" for usage.`);
    process.exit(2);
  }

  try {
    const result = runLocalCheck(args);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printHumanReport(result);
    }
    if (result.passed || result.warnOnly) {
      process.exit(0);
    }
    process.exit(1);
  } catch (err) {
    console.error(`agent-pr-gov error: ${err.message}`);
    process.exit(2);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
