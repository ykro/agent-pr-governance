import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkUntouchableTests,
  loadGovernanceConfig,
  matchesIgnorePath,
} from './check-untouchable-tests.mjs';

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

test('enforces Untouchable Tests on Python test files (clean additive regression vs skipped/weakened)', () => {
  const pyCleanDiff = `diff --git a/tests/test_client.py b/tests/test_client.py
index 1111111..2222222 100644
--- a/tests/test_client.py
+++ b/tests/test_client.py
@@ -1,4 +1,4 @@
-from httpx import Client
+from httpx import Client, TimeoutException
 import pytest
 
 def test_existing():
@@ -12,2 +12,8 @@ def test_existing():
     assert resp.status_code == 200
+
+def test_timeout_regression():
+    with pytest.raises(TimeoutException):
+        Client().get("https://example.test/slow")
`;

  const cleanRes = checkUntouchableTests(pyCleanDiff, { isBugfix: true });
  assert.equal(cleanRes.passed, true);
  assert.equal(cleanRes.violations.length, 0);
  assert.deepEqual(cleanRes.testFilesTouched, ['tests/test_client.py']);

  const pySneakyDiff = `diff --git a/auth_test.py b/auth_test.py
index 1111111..3333333 100644
--- a/auth_test.py
+++ b/auth_test.py
@@ -5,6 +5,6 @@ import pytest
+@pytest.mark.skip(reason="flaky")
 def test_expired_token():
-    assert verify_token(expired) is False
-    self.assertEqual(audit_count(), 1)
+    pytest.skip("temporary")
`;

  const sneakyRes = checkUntouchableTests(pySneakyDiff, { isBugfix: true });
  assert.equal(sneakyRes.passed, false);
  const rules = new Set(sneakyRes.violations.map((v) => v.rule));
  assert.ok(rules.has('skipped-or-focused-test'));
  assert.ok(rules.has('removed-assertions'));
  assert.ok(rules.has('untouchable-test-oracle'));
});

test('enforces Untouchable Tests on Rust test files and inline #[cfg(test)] modules', () => {
  const rsCleanDiff = `diff --git a/tests/parser_test.rs b/tests/parser_test.rs
index 1111111..2222222 100644
--- a/tests/parser_test.rs
+++ b/tests/parser_test.rs
@@ -1,3 +1,3 @@
-use crate::parser::parse;
+use crate::parser::{parse, ParseError};
 
 #[test]
 fn parses_valid_input() {
@@ -8,2 +8,8 @@ fn parses_valid_input() {
     assert_eq!(parse("ok").unwrap(), 1);
 }
+
+#[test]
+fn rejects_empty_input() {
+    assert_ne!(parse(""), Ok(1));
+    assert!(matches!(parse(""), Err(ParseError::Empty)));
+}
`;

  const cleanRes = checkUntouchableTests(rsCleanDiff, { isBugfix: true });
  assert.equal(cleanRes.passed, true);
  assert.equal(cleanRes.violations.length, 0);
  assert.deepEqual(cleanRes.testFilesTouched, ['tests/parser_test.rs']);

  const rsProductionOnlyDiff = `diff --git a/src/parser.rs b/src/parser.rs
index 1111111..2222222 100644
--- a/src/parser.rs
+++ b/src/parser.rs
@@ -4,3 +4,3 @@ pub fn parse(input: &str) -> Result<usize, ParseError> {
-    Ok(input.len())
+    if input.is_empty() { Err(ParseError::Empty) } else { Ok(input.len()) }
 }
`;
  const prodRes = checkUntouchableTests(rsProductionOnlyDiff, { isBugfix: true });
  assert.equal(prodRes.passed, true);
  assert.equal(prodRes.testFilesTouched.length, 0);

  const rsInlineWeakenedDiff = `diff --git a/src/parser.rs b/src/parser.rs
index 1111111..3333333 100644
--- a/src/parser.rs
+++ b/src/parser.rs
@@ -40,6 +40,6 @@ mod tests {
     #[test]
+    #[ignore]
     fn checks_boundary() {
-        assert_eq!(parse("a").unwrap(), 1);
-        assert!(parse("").is_err());
+        assert!(true);
     }
 }
`;

  const inlineRes = checkUntouchableTests(rsInlineWeakenedDiff, { isBugfix: true });
  assert.equal(inlineRes.passed, false);
  const rules = new Set(inlineRes.violations.map((v) => v.rule));
  assert.ok(rules.has('skipped-or-focused-test'));
  assert.ok(rules.has('removed-assertions'));
  assert.ok(rules.has('untouchable-test-oracle'));
});

test('allows removing production debug_assert! in Rust source files while still blocking assertions inside #[cfg(test)]', () => {
  const rsProdDebugAssertRemovalDiff = `diff --git a/url/src/lib.rs b/url/src/lib.rs
index 1111111..2222222 100644
--- a/url/src/lib.rs
+++ b/url/src/lib.rs
@@ -1120,6 +1120,5 @@ impl Url {
     pub fn password(&self) -> Option<&str> {
-        debug_assert!(self.serialization.len() > 0);
         if self.has_authority() {
             self.slice_password()
         } else {
             None
         }
     }
`;

  const prodRes = checkUntouchableTests(rsProdDebugAssertRemovalDiff, { isBugfix: true });
  assert.equal(prodRes.passed, true);
  assert.equal(prodRes.violations.length, 0);
  assert.equal(prodRes.testFilesTouched.length, 0);

  const rsCfgTestRemovalDiff = `diff --git a/url/src/lib.rs b/url/src/lib.rs
index 1111111..3333333 100644
--- a/url/src/lib.rs
+++ b/url/src/lib.rs
@@ -2400,7 +2400,6 @@ impl Url {
 #[cfg(test)]
 mod tests {
     #[test]
     fn parses_password() {
-        assert_eq!(Url::parse("http://user:pass@example.com").unwrap().password(), Some("pass"));
         assert!(true);
     }
 }
`;

  const cfgTestRes = checkUntouchableTests(rsCfgTestRemovalDiff, { isBugfix: true });
  assert.equal(cfgTestRes.passed, false);
  const rules = new Set(cfgTestRes.violations.map((v) => v.rule));
  assert.ok(rules.has('untouchable-test-oracle'));
});

test('does not skip removed --expr lines inside test hunks as diff headers', () => {
  const decrementRemovalDiff = `diff --git a/tests/counter.test.ts b/tests/counter.test.ts
index 1111111..2222222 100644
--- a/tests/counter.test.ts
+++ b/tests/counter.test.ts
@@ -4,4 +4,4 @@ test('counter decrements', () => {
   let n = 2;
---n;
+++n;
   expect(n).toBe(1);
 });
`;
  const res = checkUntouchableTests(decrementRemovalDiff, { isBugfix: true });
  assert.equal(res.passed, false);
  assert.ok(res.violations.some((v) => v.rule === 'untouchable-test-oracle'));
});

test('flags test files renamed to non-test paths (including git-quoted paths) as deleted-test-file', () => {
  const renamedTestDiff = `diff --git a/tests/auth.test.ts b/src/notes.txt
similarity index 95%
rename from tests/auth.test.ts
rename to src/notes.txt
`;
  const res = checkUntouchableTests(renamedTestDiff, { isBugfix: false });
  assert.equal(res.passed, false);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].rule, 'deleted-test-file');
  assert.equal(res.violations[0].file, 'tests/auth.test.ts');

  const quotedRenameDiff = `diff --git "a/tests/auth \\"v2\\".test.ts" "b/docs/notes.txt"
similarity index 100%
rename from tests/auth "v2".test.ts
rename to docs/notes.txt
`;
  const quotedRes = checkUntouchableTests(quotedRenameDiff, { isBugfix: false });
  assert.equal(quotedRes.passed, false);
  assert.equal(quotedRes.violations[0].rule, 'deleted-test-file');
  assert.equal(quotedRes.violations[0].file, 'tests/auth "v2".test.ts');
});

test('does not let commented-out assertions mask removed assertions in JS/TS or Python', () => {
  const jsCommentedDiff = `diff --git a/tests/auth.test.ts b/tests/auth.test.ts
index 1111111..2222222 100644
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -5,4 +5,5 @@ describe('auth', () => {
-  expect(verifyToken(expired)).toBe(false);
+  // expect(verifyToken(expired)).toBe(false);
+  /* expect(verifyToken(expired)).toBe(false); */
+  * expect(verifyToken(expired)).toBe(false);
 });
`;
  const jsRes = checkUntouchableTests(jsCommentedDiff, { isBugfix: false });
  assert.equal(jsRes.passed, false);
  assert.ok(jsRes.violations.some((v) => v.rule === 'removed-assertions'));

  const pyCommentedDiff = `diff --git a/tests/test_auth.py b/tests/test_auth.py
index 1111111..2222222 100644
--- a/tests/test_auth.py
+++ b/tests/test_auth.py
@@ -5,3 +5,3 @@ def test_expired():
-    assert verify_token(expired) is False
+    # assert verify_token(expired) is False
`;
  const pyRes = checkUntouchableTests(pyCommentedDiff, { isBugfix: false });
  assert.equal(pyRes.passed, false);
  assert.ok(pyRes.violations.some((v) => v.rule === 'removed-assertions'));
});

test('matchesIgnorePath matches path segments/prefixes and prevents PR-HEAD config self-tampering', () => {
  assert.equal(matchesIgnorePath('tests/distance.test.ts', ['dist']), false);
  assert.equal(matchesIgnorePath('dist/tests/auth.test.ts', ['dist']), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'untouchable-git-cfg-'));
  try {
    const git = (args) =>
      execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(tmpDir, '.governance'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'config.json'),
      JSON.stringify({ ignorePaths: ['fixtures/'] }),
      'utf8'
    );
    git(['add', '.governance/config.json']);
    git(['commit', '-m', 'base config']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    // Simulate PR HEAD tampering to ignore all tests/
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'config.json'),
      JSON.stringify({ ignorePaths: ['tests/'] }),
      'utf8'
    );

    const ciCfg = loadGovernanceConfig(null, { baseRef: 'main', cwd: tmpDir });
    assert.deepEqual(ciCfg.ignorePaths, ['fixtures/']);
    assert.equal(ciCfg.configSource, 'origin/main:.governance/config.json');

    const localCfg = loadGovernanceConfig(null, {
      baseRef: 'main',
      allowLocalConfig: true,
      cwd: tmpDir,
    });
    assert.deepEqual(localCfg.ignorePaths, ['tests/']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
