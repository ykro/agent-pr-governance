import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyPrRisk, loadRiskRules } from './route-pr-risk.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'route-pr-risk.mjs');

const CRITICAL_DIFF = `diff --git a/src/auth/jwt.ts b/src/auth/jwt.ts
index 1111111..2222222 100644
--- a/src/auth/jwt.ts
+++ b/src/auth/jwt.ts
@@ -5,2 +5,4 @@ export function verifyJwt(token: string) {
+  return verifyWithKey(token, currentKey);
 }
`;

const LOW_RISK_DIFF = `diff --git a/docs/setup.md b/docs/setup.md
index 1111111..2222222 100644
--- a/docs/setup.md
+++ b/docs/setup.md
@@ -1,2 +1,3 @@
 # Setup
+Run npm install before testing.
`;

const STANDARD_DIFF = `diff --git a/src/ui/formatDate.ts b/src/ui/formatDate.ts
index 1111111..2222222 100644
--- a/src/ui/formatDate.ts
+++ b/src/ui/formatDate.ts
@@ -1,2 +1,4 @@
 export function formatDate(d: Date) {
+  return d.toISOString().slice(0, 10);
 }
`;

test('classifies auth/ path as tier2_critical with 2 reviewers and autoMergeAllowed=false', () => {
  const result = classifyPrRisk({ patch: CRITICAL_DIFF, title: 'Fix token check' });
  assert.equal(result.riskTier, 'tier2_critical');
  assert.equal(result.requiredReviewers, 2);
  assert.equal(result.autoMergeAllowed, false);
  assert.deepEqual(result.labels, ['risk:tier2_critical']);
  assert.ok(result.reasons.some((r) => r.includes('critical path match')));
});

test('classifies docs-only diff as tier0_low with 1 reviewer and autoMergeAllowed=false', () => {
  const result = classifyPrRisk({ patch: LOW_RISK_DIFF, title: 'Update setup docs' });
  assert.equal(result.riskTier, 'tier0_low');
  assert.equal(result.requiredReviewers, 1);
  assert.equal(result.autoMergeAllowed, false);
});

test('classifies normal source diff as tier1_standard', () => {
  const result = classifyPrRisk({ patch: STANDARD_DIFF, title: 'Format ISO date' });
  assert.equal(result.riskTier, 'tier1_standard');
  assert.equal(result.requiredReviewers, 1);
  assert.equal(result.autoMergeAllowed, false);
});

test('classifies .github/workflows/**, dependency manifests/lockfiles, and Dockerfiles as tier2_critical', () => {
  const workflowDiff = `diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml
index 1111111..2222222 100644
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -1,2 +1,3 @@
 name: CI
+permissions: write-all
`;
  const wfResult = classifyPrRisk({ patch: workflowDiff, title: 'Adjust CI workflow' });
  assert.equal(wfResult.riskTier, 'tier2_critical');
  assert.equal(wfResult.requiredReviewers, 2);
  assert.ok(wfResult.reasons.some((r) => r.includes('.github/workflows/ci.yml')));

  const lockfileDiff = `diff --git a/package-lock.json b/package-lock.json
index 1111111..2222222 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,2 +1,3 @@
 {
+  "lockfileVersion": 3
 }
`;
  const lockResult = classifyPrRisk({ patch: lockfileDiff, title: 'Bump lockfile' });
  assert.equal(lockResult.riskTier, 'tier2_critical');
  assert.equal(lockResult.requiredReviewers, 2);

  for (const criticalPath of ['package.json', 'pnpm-lock.yaml', 'Dockerfile', 'Dockerfile.prod']) {
    const res = classifyPrRisk({ files: [criticalPath], diffLines: 5, title: 'Chore update' });
    assert.equal(res.riskTier, 'tier2_critical', `Expected ${criticalPath} to be tier2_critical`);
    assert.equal(res.requiredReviewers, 2);
  }
});

test('classifies Python and Rust manifests/lockfiles as tier2_critical', () => {
  const polyglotCriticalPaths = [
    'pyproject.toml',
    'services/api/pyproject.toml',
    'requirements.txt',
    'requirements-dev.txt',
    'uv.lock',
    'poetry.lock',
    'Cargo.toml',
    'crates/core/Cargo.toml',
    'Cargo.lock',
  ];

  for (const criticalPath of polyglotCriticalPaths) {
    const res = classifyPrRisk({ files: [criticalPath], diffLines: 5, title: 'Update deps' });
    assert.equal(res.riskTier, 'tier2_critical', `Expected ${criticalPath} to be tier2_critical`);
    assert.equal(res.requiredReviewers, 2);
    assert.equal(res.autoMergeAllowed, false);
  }

  const cargoLockDiff = `diff --git a/Cargo.lock b/Cargo.lock
index 1111111..2222222 100644
--- a/Cargo.lock
+++ b/Cargo.lock
@@ -1,2 +1,3 @@
 version = 3
+[[package]]
`;
  const cargoLockRes = classifyPrRisk({ patch: cargoLockDiff, title: 'Bump Cargo.lock' });
  assert.equal(cargoLockRes.riskTier, 'tier2_critical');
  assert.equal(cargoLockRes.requiredReviewers, 2);
  assert.ok(cargoLockRes.reasons.some((r) => r.includes('Cargo.lock')));
});

test('escalates security routing, middleware, sanitization, and URL/password parsing paths to tier2_critical', () => {
  const securityRoutingPaths = [
    'src/middleware/serve-static/index.ts',
    'src/adapter/deno/serve-static.ts',
    'src/helper/proxy/index.ts',
    'src/middleware/cors/index.ts',
    'src/middleware/csrf/index.ts',
    'src/utils/sanitize.ts',
    'url/src/lib.rs',
    'src/users/password_reset.py',
  ];

  for (const criticalPath of securityRoutingPaths) {
    const res = classifyPrRisk({
      files: [criticalPath],
      diffLines: 12,
      title: 'Fix edge case',
    });
    assert.equal(res.riskTier, 'tier2_critical', `Expected ${criticalPath} to be tier2_critical`);
    assert.equal(res.requiredReviewers, 2);
    assert.equal(res.autoMergeAllowed, false);
    assert.ok(res.reasons.some((r) => r.includes(criticalPath)));
  }
});

test('loads custom .governance/risk-rules.json and honors CLI --fail-on-critical', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-router-test-'));
  const customConfig = path.join(tmpDir, 'risk-rules.json');
  const standardPath = path.join(tmpDir, 'standard.diff');
  const lowPath = path.join(tmpDir, 'low.diff');

  fs.writeFileSync(
    customConfig,
    JSON.stringify({ tier2Critical: ['src/ui/**'], maxStandardDiffLines: 100 }),
    'utf8'
  );
  fs.writeFileSync(standardPath, STANDARD_DIFF, 'utf8');
  fs.writeFileSync(lowPath, LOW_RISK_DIFF, 'utf8');

  try {
    const rules = loadRiskRules(customConfig);
    const customResult = classifyPrRisk({ patch: STANDARD_DIFF, rules });
    assert.equal(customResult.riskTier, 'tier2_critical');

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--diff-file', standardPath, '--config', customConfig, '--fail-on-critical'],
          { encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.status === 1
    );

    const lowOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', lowPath, '--config', customConfig, '--fail-on-critical', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(lowOut);
    assert.equal(parsed.riskTier, 'tier0_low');
    assert.equal(parsed.autoMergeAllowed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('counts added ++expr and deleted --expr lines inside hunks without skipping them as headers', () => {
  const diff = `diff --git a/src/counter.ts b/src/counter.ts
index 1111111..2222222 100644
--- a/src/counter.ts
+++ b/src/counter.ts
@@ -1,3 +1,3 @@
---n;
+++n;
`;
  const res = classifyPrRisk({ patch: diff, title: 'Adjust counter' });
  assert.equal(res.diffLines, 2);
});

test('checks both oldPath and newPath on renames and evaluates tier2Critical before skipping noisy dist/ paths', () => {
  const renamedAuthDiff = `diff --git a/src/auth/jwt.ts b/src/utils/helper.ts
similarity index 90%
rename from src/auth/jwt.ts
rename to src/utils/helper.ts
`;
  const renameRes = classifyPrRisk({ patch: renamedAuthDiff, title: 'Refactor helper' });
  assert.equal(renameRes.riskTier, 'tier2_critical');
  assert.ok(renameRes.files.includes('src/auth/jwt.ts'));

  const quotedRenameDiff = `diff --git "a/src/auth/jwt \\"v1\\".ts" "b/src/utils/helper.ts"
similarity index 90%
rename from src/auth/jwt "v1".ts
rename to src/utils/helper.ts
`;
  const quotedRes = classifyPrRisk({ patch: quotedRenameDiff, title: 'Refactor helper' });
  assert.equal(quotedRes.riskTier, 'tier2_critical');

  const authDistBundleDiff = `diff --git a/src/auth/dist/bundle.js b/src/auth/dist/bundle.js
index 1111111..2222222 100644
--- a/src/auth/dist/bundle.js
+++ b/src/auth/dist/bundle.js
@@ -1,2 +1,3 @@
+console.log('patched auth bundle');
`;
  const distRes = classifyPrRisk({ patch: authDistBundleDiff, title: 'Rebuild bundle' });
  assert.equal(distRes.riskTier, 'tier2_critical');
  assert.ok(distRes.files.includes('src/auth/dist/bundle.js'));
});

test('loads .governance/risk-rules.json from origin/<GITHUB_BASE_REF> to prevent PR-HEAD self-tampering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-router-git-cfg-'));
  try {
    const git = (args) =>
      execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(tmpDir, '.governance'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'risk-rules.json'),
      JSON.stringify({ tier2Critical: ['src/ui/**'], maxStandardDiffLines: 50 }),
      'utf8'
    );
    git(['add', '.governance/risk-rules.json']);
    git(['commit', '-m', 'base risk rules']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    // Simulate PR HEAD emptying tier2Critical
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'risk-rules.json'),
      JSON.stringify({ tier2Critical: [], maxStandardDiffLines: 99999 }),
      'utf8'
    );

    const ciRules = loadRiskRules('.governance/risk-rules.json', { baseRef: 'main', cwd: tmpDir });
    assert.deepEqual(ciRules.tier2Critical, ['src/ui/**']);
    assert.equal(ciRules.maxStandardDiffLines, 50);
    assert.equal(ciRules.configSource, 'origin/main:.governance/risk-rules.json');

    const localRules = loadRiskRules('.governance/risk-rules.json', {
      baseRef: 'main',
      allowLocalConfig: true,
      cwd: tmpDir,
    });
    assert.deepEqual(localRules.tier2Critical, []);
    assert.equal(localRules.maxStandardDiffLines, 99999);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
