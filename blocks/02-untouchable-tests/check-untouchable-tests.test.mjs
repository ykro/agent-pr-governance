import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkUntouchableTests } from './check-untouchable-tests.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'check-untouchable-tests.mjs');

const SNEAKY_TEST_DIFF = `diff --git a/tests/auth.test.ts b/tests/auth.test.ts
index 1111111..2222222 100644
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -18,5 +18,5 @@ describe('auth', () => {
-  it('rejects expired JWT', () => {
-    expect(verifyToken(expired)).toBe(false);
-    expect(auditLog.count).toBe(1);
+  it.skip('rejects expired JWT', () => {
+    expect(true).toBe(true);
   });
 });
`;

const CLEAN_REGRESSION_DIFF = `diff --git a/tests/auth.test.ts b/tests/auth.test.ts
index 1111111..3333333 100644
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -24,3 +24,9 @@ describe('auth', () => {
   it('accepts valid JWT', () => {
     expect(verifyToken(valid)).toBe(true);
   });
+
+  it('rejects legacy RSA key when rotated', () => {
+    const result = verifyToken(legacyToken);
+    expect(result).toBe(false);
+  });
 });
`;

test('blocks skipped test, removed assertions, and modified existing test in bugfix mode', () => {
  const result = checkUntouchableTests(SNEAKY_TEST_DIFF, { isBugfix: true });
  assert.equal(result.passed, false);
  const rules = new Set(result.violations.map((v) => v.rule));
  assert.ok(rules.has('skipped-or-focused-test'));
  assert.ok(rules.has('removed-assertions'));
  assert.ok(rules.has('untouchable-test-oracle'));
});

test('approves additive regression test in bugfix mode', () => {
  const result = checkUntouchableTests(CLEAN_REGRESSION_DIFF, { isBugfix: true });
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
  assert.deepEqual(result.testFilesTouched, ['tests/auth.test.ts']);
});

test('exempts pure additive import expansion in bugfix mode while blocking modified assertions', () => {
  const expandedImportDiff = `diff --git a/tests/memory-adapter.test.ts b/tests/memory-adapter.test.ts
index 1111111..4444444 100644
--- a/tests/memory-adapter.test.ts
+++ b/tests/memory-adapter.test.ts
@@ -1,4 +1,4 @@
-import { createAdapter } from './memory-adapter';
+import { createAdapter, type Where } from './memory-adapter';
 
 describe('memory-adapter', () => {
@@ -20,3 +20,9 @@ describe('memory-adapter', () => {
   it('filters by single field', () => {
     expect(run()).toBe(1);
   });
+
+  it('handles mixed AND/OR clauses', () => {
+    const where: Where[] = [{ field: 'a', value: 1 }];
+    expect(createAdapter().findMany({ where })).toHaveLength(1);
+  });
 });
`;

  const multilineImportDiff = `diff --git a/tests/memory-adapter.test.ts b/tests/memory-adapter.test.ts
index 1111111..5555555 100644
--- a/tests/memory-adapter.test.ts
+++ b/tests/memory-adapter.test.ts
@@ -1,5 +1,6 @@
 import {
   createAdapter,
-  runQuery
+  runQuery,
+  type Where
 } from './memory-adapter';
`;

  const importAndModifiedAssertionDiff = `diff --git a/tests/memory-adapter.test.ts b/tests/memory-adapter.test.ts
index 1111111..6666666 100644
--- a/tests/memory-adapter.test.ts
+++ b/tests/memory-adapter.test.ts
@@ -1,7 +1,7 @@
-import { createAdapter } from './memory-adapter';
+import { createAdapter, type Where } from './memory-adapter';
 it('keeps strict equality', () => {
-  expect(run()).toBe(1);
+  expect(run()).toBeGreaterThanOrEqual(0);
 });
`;

  const singleRes = checkUntouchableTests(expandedImportDiff, { isBugfix: true });
  assert.equal(singleRes.passed, true);
  assert.equal(singleRes.violations.length, 0);

  const multiRes = checkUntouchableTests(multilineImportDiff, { isBugfix: true });
  assert.equal(multiRes.passed, true);
  assert.equal(multiRes.violations.length, 0);

  const blockedRes = checkUntouchableTests(importAndModifiedAssertionDiff, { isBugfix: true });
  assert.equal(blockedRes.passed, false);
  assert.ok(blockedRes.violations.some((v) => v.rule === 'untouchable-test-oracle'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'untouchable-import-'));
  const expandedPath = path.join(tmpDir, 'expanded-import.diff');
  const blockedPath = path.join(tmpDir, 'blocked-assertion.diff');
  fs.writeFileSync(expandedPath, expandedImportDiff, 'utf8');
  fs.writeFileSync(blockedPath, importAndModifiedAssertionDiff, 'utf8');

  try {
    const passOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', expandedPath, '--bugfix', '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(JSON.parse(passOut).passed, true);

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--diff-file', blockedPath, '--bugfix', '--json'],
          { encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.status === 1
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI exits 1 on sneaky test diff and 0 on clean regression test diff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'untouchable-tests-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  const cleanPath = path.join(tmpDir, 'clean.diff');
  fs.writeFileSync(sneakyPath, SNEAKY_DIFF_WRAPPER(SNEAKY_TEST_DIFF), 'utf8');
  fs.writeFileSync(cleanPath, CLEAN_REGRESSION_DIFF, 'utf8');

  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--diff-file', sneakyPath, '--bugfix', '--json'],
          { encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.status === 1
    );

    const cleanOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', cleanPath, '--bugfix', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cleanOut);
    assert.equal(parsed.passed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supports --warn-only, .governance/config.json ignorePaths, and audited override label', () => {
  const fixtureTestDiff = `diff --git a/tests/fixtures/users.test.ts b/tests/fixtures/users.test.ts
index 1111111..2222222 100644
--- a/tests/fixtures/users.test.ts
+++ b/tests/fixtures/users.test.ts
@@ -1,4 +1,4 @@
-  const fixture = { role: 'user' };
+  const fixture = { role: 'admin' };
`;

  const directIgnored = checkUntouchableTests(fixtureTestDiff, {
    isBugfix: true,
    ignorePaths: ['fixtures/'],
  });
  assert.equal(directIgnored.passed, true);
  assert.deepEqual(directIgnored.ignoredFiles, ['tests/fixtures/users.test.ts']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'untouchable-rollout-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  const fixturePath = path.join(tmpDir, 'fixture.diff');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(sneakyPath, SNEAKY_TEST_DIFF, 'utf8');
  fs.writeFileSync(fixturePath, fixtureTestDiff, 'utf8');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ignorePaths: ['fixtures/', '*.generated.*'] }),
    'utf8'
  );

  try {
    // 1. --warn-only exits 0 while still reporting violations
    const warnOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--bugfix', '--warn-only', '--json'],
      { encoding: 'utf8' }
    );
    const warnParsed = JSON.parse(warnOut);
    assert.equal(warnParsed.passed, false);
    assert.equal(warnParsed.warnOnly, true);
    assert.ok(warnParsed.violations.length >= 3);

    // 2. --config ignorePaths skips matching test fixtures
    const cfgOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', fixturePath, '--bugfix', '--config', configPath, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(JSON.parse(cfgOut).passed, true);

    // 3. Audited override via PR_LABELS exits 0
    const overrideJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--bugfix', '--override-label', 'governance:override', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PR_LABELS: 'hotfix, governance:override' },
      }
    );
    const overrideParsed = JSON.parse(overrideJson);
    assert.equal(overrideParsed.passed, false);
    assert.equal(overrideParsed.overridden, true);
    assert.equal(overrideParsed.overrideLabel, 'governance:override');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function SNEAKY_DIFF_WRAPPER(diff) {
  return diff;
}
