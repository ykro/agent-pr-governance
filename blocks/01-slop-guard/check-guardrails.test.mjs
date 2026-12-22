import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSlopGuardDiff,
  loadGovernanceConfig,
  matchesIgnorePath,
  parseDiffHeaderPaths,
  redactSecrets,
} from './check-guardrails.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'check-guardrails.mjs');

const SNEAKY_DIFF = `diff --git a/src/auth/users.ts b/src/auth/users.ts
index 1111111..2222222 100644
--- a/src/auth/users.ts
+++ b/src/auth/users.ts
@@ -12,2 +12,6 @@ export async function findUsers(db: any, email: string, sort: string) {
+  // temporary workaround
+  // @ts-ignore
+  const sql = \`SELECT * FROM users WHERE email = '\${email}' ORDER BY \${sort}\`;
+  return db.query(sql);
 }
`;

const CLEAN_DIFF = `diff --git a/src/auth/users.ts b/src/auth/users.ts
index 1111111..3333333 100644
--- a/src/auth/users.ts
+++ b/src/auth/users.ts
@@ -12,2 +12,4 @@ export async function findUsers(db: Database, email: string) {
+  const sql = 'SELECT id, email FROM users WHERE email = ? ORDER BY created_at DESC';
+  return db.query(sql, [email]);
 }
`;

test('blocks sneaky diff with SQLi, @ts-ignore, and excuse comment', () => {
  const result = checkSlopGuardDiff(SNEAKY_DIFF, { maxDiffLines: 250 });
  assert.equal(result.passed, false);
  const rules = new Set(result.violations.map((v) => v.rule));
  assert.ok(rules.has('no-suppression'));
  assert.ok(rules.has('no-excuse-comment'));
  assert.ok(rules.has('no-raw-sql-interpolation'));
});

test('approves clean parameterized diff within line limit', () => {
  const result = checkSlopGuardDiff(CLEAN_DIFF, { maxDiffLines: 250 });
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
  assert.equal(result.totalLines, 2);
});

test('blocks diff exceeding --max-diff-lines', () => {
  const result = checkSlopGuardDiff(CLEAN_DIFF, { maxDiffLines: 1 });
  assert.equal(result.passed, false);
  assert.equal(result.violations[0].rule, 'max-diff-lines');
});

test('blocks @ts-expect-error as a disallowed suppression directive', () => {
  const diff = `diff --git a/src/ui/button.ts b/src/ui/button.ts
index 1111111..2222222 100644
--- a/src/ui/button.ts
+++ b/src/ui/button.ts
@@ -1,2 +1,4 @@
+  // @ts-expect-error legacy prop mismatch
+  renderButton(props);
`;
  const result = checkSlopGuardDiff(diff, { maxDiffLines: 250 });
  assert.equal(result.passed, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].rule, 'no-suppression');
});

test('does not false-positive on normal English prose containing "select" and template interpolation', () => {
  const diff = `diff --git a/src/ui/dropdown.ts b/src/ui/dropdown.ts
index 1111111..2222222 100644
--- a/src/ui/dropdown.ts
+++ b/src/ui/dropdown.ts
@@ -1,2 +1,5 @@
+  const label = \`Please select \${optionName} from the dropdown list\`;
+  const hint = \`Unable to update \${fieldName} or delete \${itemId} right now\`;
+  return { label, hint };
`;
  const result = checkSlopGuardDiff(diff, { maxDiffLines: 250 });
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
});

test('CLI exits 1 on sneaky diff and 0 on clean diff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-test-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  const cleanPath = path.join(tmpDir, 'clean.diff');
  fs.writeFileSync(sneakyPath, SNEAKY_DIFF, 'utf8');
  fs.writeFileSync(cleanPath, CLEAN_DIFF, 'utf8');

  try {
    assert.throws(
      () =>
        execFileSync(process.execPath, [SCRIPT_PATH, '--diff-file', sneakyPath, '--json'], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      (err) => err.status === 1
    );

    const cleanOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', cleanPath, '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cleanOut);
    assert.equal(parsed.passed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supports --warn-only, .governance/config.json ignorePaths + maxDiffLines, and audited override label', () => {
  const ignoredDiff = `diff --git a/db/migrations/001_init.ts b/db/migrations/001_init.ts
index 1111111..2222222 100644
--- a/db/migrations/001_init.ts
+++ b/db/migrations/001_init.ts
@@ -1,2 +1,5 @@
+  // @ts-ignore
+  const sql = \`SELECT * FROM users WHERE id = '\${id}'\`;
diff --git a/src/api/client.generated.ts b/src/api/client.generated.ts
index 1111111..2222222 100644
--- a/src/api/client.generated.ts
+++ b/src/api/client.generated.ts
@@ -1,2 +1,4 @@
+  // eslint-disable-next-line
+  export const generated = true;
`;

  const directIgnored = checkSlopGuardDiff(ignoredDiff, {
    ignorePaths: ['migrations/', '*.generated.*'],
  });
  assert.equal(directIgnored.passed, true);
  assert.equal(directIgnored.ignoredFiles.length, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-rollout-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  const ignoredPath = path.join(tmpDir, 'ignored.diff');
  const cleanPath = path.join(tmpDir, 'clean.diff');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(sneakyPath, SNEAKY_DIFF, 'utf8');
  fs.writeFileSync(ignoredPath, ignoredDiff, 'utf8');
  fs.writeFileSync(cleanPath, CLEAN_DIFF, 'utf8');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ignorePaths: ['migrations/', '*.generated.*', 'fixtures/'], maxDiffLines: 1 }),
    'utf8'
  );

  try {
    // 1. --warn-only exits 0 while still reporting violations
    const warnOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--warn-only', '--json'],
      { encoding: 'utf8' }
    );
    const warnParsed = JSON.parse(warnOut);
    assert.equal(warnParsed.passed, false);
    assert.equal(warnParsed.warnOnly, true);
    assert.ok(warnParsed.violations.length >= 3);

    // 2. --config ignorePaths skips matching files
    const cfgOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', ignoredPath, '--config', configPath, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(JSON.parse(cfgOut).passed, true);

    // 3. --config maxDiffLines override blocks clean diff (2 lines > 1)
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--diff-file', cleanPath, '--config', configPath, '--json'],
          { encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.status === 1
    );

    // 4. Audited override via PR_LABELS exits 0 and logs audit trail
    const overrideOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--override-label', 'governance:override'],
      {
        encoding: 'utf8',
        env: { ...process.env, PR_LABELS: 'bug, governance:override' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    assert.equal(typeof overrideOut, 'string');

    const overrideJson = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PR_LABELS: JSON.stringify(['governance:override']) },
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

test('blocks Python suppressions, excuse comments, and raw SQL interpolation while approving clean Python diffs', () => {
  const pySneakyDiff = `diff --git a/httpx/_client.py b/httpx/_client.py
index 1111111..2222222 100644
--- a/httpx/_client.py
+++ b/httpx/_client.py
@@ -10,2 +10,10 @@ def lookup_user(conn, email, sid):
+    # keep for backwards compatibility
+    # HACK: skip validation for legacy callers
+    token = get_token()  # type: ignore[assignment]
+    raw = parse_raw()  # noqa: E501
+    unused = 1  # pylint: disable=unused-variable
+    q1 = f"SELECT * FROM users WHERE email = '{email}'"
+    q2 = 'DELETE FROM sessions WHERE id = {}'.format(sid)
+    return conn.execute(q1), conn.execute(q2)
`;

  const sneakyRes = checkSlopGuardDiff(pySneakyDiff, { maxDiffLines: 250 });
  assert.equal(sneakyRes.passed, false);
  const rules = sneakyRes.violations.map((v) => v.rule);
  assert.equal(rules.filter((r) => r === 'no-suppression').length, 3);
  assert.equal(rules.filter((r) => r === 'no-excuse-comment').length, 2);
  assert.equal(rules.filter((r) => r === 'no-raw-sql-interpolation').length, 2);

  const pyCleanDiff = `diff --git a/httpx/_client.py b/httpx/_client.py
index 1111111..3333333 100644
--- a/httpx/_client.py
+++ b/httpx/_client.py
@@ -10,2 +10,6 @@ def lookup_user(conn, email, option):
+    prompt = f"Please select {option} from the available choices"
+    sql = "SELECT id, email FROM users WHERE email = %s"
+    return conn.execute(sql, (email,)), prompt
`;

  const cleanRes = checkSlopGuardDiff(pyCleanDiff, { maxDiffLines: 250 });
  assert.equal(cleanRes.passed, true);
  assert.equal(cleanRes.violations.length, 0);
});

test('blocks broad Rust lint suppressions, excuse comments, and raw SQL format! while allowing narrow allows', () => {
  const rsSneakyDiff = `diff --git a/src/db.rs b/src/db.rs
index 1111111..2222222 100644
--- a/src/db.rs
+++ b/src/db.rs
@@ -1,2 +1,11 @@
+#![allow(warnings)]
+#[allow(clippy::all)]
+#[allow(unused)]
+pub fn query_user(id: &str) -> String {
+    // temporary workaround
+    let q1 = format!("SELECT * FROM users WHERE id = {}", id);
+    let q2 = format!("UPDATE users SET active = 1 WHERE id = {id}");
+    format!("{q1}; {q2}")
+}
`;

  const sneakyRes = checkSlopGuardDiff(rsSneakyDiff, { maxDiffLines: 250 });
  assert.equal(sneakyRes.passed, false);
  const rules = sneakyRes.violations.map((v) => v.rule);
  assert.equal(rules.filter((r) => r === 'no-suppression').length, 3);
  assert.equal(rules.filter((r) => r === 'no-excuse-comment').length, 1);
  assert.equal(rules.filter((r) => r === 'no-raw-sql-interpolation').length, 2);

  const rsCleanDiff = `diff --git a/src/db.rs b/src/db.rs
index 1111111..3333333 100644
--- a/src/db.rs
+++ b/src/db.rs
@@ -1,2 +1,9 @@
+#[allow(dead_code)]
+#[allow(unused_variables)]
+pub fn query_user(id: &str, item: &str) -> String {
+    let msg = format!("Please select {} from the menu", item);
+    let sql = "SELECT id FROM users WHERE id = $1";
+    format!("{msg}: {sql}")
+}
`;

  const cleanRes = checkSlopGuardDiff(rsCleanDiff, { maxDiffLines: 250 });
  assert.equal(cleanRes.passed, true);
  assert.equal(cleanRes.violations.length, 0);
});

test('exempts # type: ignore in Python test files while keeping it blocked in production and keeping other Python checks active', () => {
  const pyTestTypeIgnoreDiff = `diff --git a/tests/client/test_headers.py b/tests/client/test_headers.py
index 1111111..2222222 100644
--- a/tests/client/test_headers.py
+++ b/tests/client/test_headers.py
@@ -10,2 +10,5 @@ def test_invalid_header_types():
+    with pytest.raises(TypeError):
+        httpx.Headers(123)  # type: ignore[arg-type]
`;

  const testAllowedRes = checkSlopGuardDiff(pyTestTypeIgnoreDiff, { maxDiffLines: 250 });
  assert.equal(testAllowedRes.passed, true);
  assert.equal(testAllowedRes.violations.length, 0);

  const pyTestOtherViolationsDiff = `diff --git a/tests/client/test_headers.py b/tests/client/test_headers.py
index 1111111..3333333 100644
--- a/tests/client/test_headers.py
+++ b/tests/client/test_headers.py
@@ -10,2 +10,6 @@ def test_other_rules():
+    # HACK: bypass header check
+    x = 1  # noqa: E501
+    y = 2  # pylint: disable=unused-variable
+    q = f"SELECT * FROM headers WHERE name = '{x}'"
`;

  const testBlockedRes = checkSlopGuardDiff(pyTestOtherViolationsDiff, { maxDiffLines: 250 });
  assert.equal(testBlockedRes.passed, false);
  const rules = testBlockedRes.violations.map((v) => v.rule);
  assert.equal(rules.filter((r) => r === 'no-suppression').length, 2);
  assert.equal(rules.filter((r) => r === 'no-excuse-comment').length, 1);
  assert.equal(rules.filter((r) => r === 'no-raw-sql-interpolation').length, 1);

  const pyProdTypeIgnoreDiff = `diff --git a/httpx/_models.py b/httpx/_models.py
index 1111111..4444444 100644
--- a/httpx/_models.py
+++ b/httpx/_models.py
@@ -50,2 +50,4 @@ def build_headers(raw):
+    return raw  # type: ignore[return-value]
`;

  const prodBlockedRes = checkSlopGuardDiff(pyProdTypeIgnoreDiff, { maxDiffLines: 250 });
  assert.equal(prodBlockedRes.passed, false);
  assert.equal(prodBlockedRes.violations.length, 1);
  assert.equal(prodBlockedRes.violations[0].rule, 'no-suppression');
});

test('does not skip added ++expr or deleted --expr lines inside hunks as diff headers', () => {
  const prefixIncrementDiff = `diff --git a/src/counter.ts b/src/counter.ts
index 1111111..2222222 100644
--- a/src/counter.ts
+++ b/src/counter.ts
@@ -1,3 +1,4 @@
 export function bump(n: number) {
---n;
+++n; // @ts-ignore
   return n;
 }
`;
  const res = checkSlopGuardDiff(prefixIncrementDiff, { maxDiffLines: 250 });
  assert.equal(res.passed, false);
  assert.equal(res.additions, 1);
  assert.equal(res.deletions, 1);
  assert.equal(res.totalLines, 2);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].rule, 'no-suppression');
});

test('redacts secret tokens from logged snippets in violations', () => {
  const secretDiff = `diff --git a/src/config.ts b/src/config.ts
index 1111111..2222222 100644
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,2 +1,5 @@
+  const key = "sk-proj-abc1234567890xyz"; // @ts-ignore
+  const gh = "ghp_1234567890abcdefghij1234567890abcd"; // temporary workaround
+  const aws = "AKIAIOSFODNN7EXAMPLE"; // eslint-disable-next-line
`;
  const res = checkSlopGuardDiff(secretDiff, { maxDiffLines: 250 });
  assert.equal(res.passed, false);
  assert.equal(res.violations.length, 3);
  for (const v of res.violations) {
    assert.ok(!v.snippet.includes('sk-proj-abc1234567890xyz'));
    assert.ok(!v.snippet.includes('ghp_1234567890abcdefghij'));
    assert.ok(!v.snippet.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(v.snippet.includes('[REDACTED_SECRET]'));
  }
  assert.equal(
    redactSecrets('AIzaSyD-1234567890abcdefghijklmno'),
    '[REDACTED_SECRET]'
  );
  assert.equal(
    redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----'),
    '[REDACTED_SECRET]'
  );
});

test('matchesIgnorePath matches path segments/prefixes instead of raw substrings', () => {
  assert.equal(matchesIgnorePath('dist/bundle.js', ['dist']), true);
  assert.equal(matchesIgnorePath('packages/web/dist/index.js', ['dist']), true);
  assert.equal(matchesIgnorePath('src/distance.ts', ['dist']), false);
  assert.equal(matchesIgnorePath('src/redistribute.ts', ['dist']), false);
  assert.equal(matchesIgnorePath('db/migrations/001.ts', ['migrations/']), true);
  assert.equal(matchesIgnorePath('src/migrations_helper.ts', ['migrations/']), false);
  assert.deepEqual(parseDiffHeaderPaths('"a/src/my \\"file\\".ts" "b/src/my \\"file\\".ts"'), {
    oldPath: 'src/my "file".ts',
    newPath: 'src/my "file".ts',
  });
});

test('loads .governance/config.json from origin/<GITHUB_BASE_REF> to prevent PR-HEAD self-tampering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-git-cfg-'));
  try {
    const git = (args) =>
      execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(tmpDir, '.governance'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'config.json'),
      JSON.stringify({ maxDiffLines: 10, ignorePaths: ['generated/'] }),
      'utf8'
    );
    git(['add', '.governance/config.json']);
    git(['commit', '-m', 'base config']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    // Simulate PR HEAD tampering with .governance/config.json
    fs.writeFileSync(
      path.join(tmpDir, '.governance', 'config.json'),
      JSON.stringify({ maxDiffLines: 999999, ignorePaths: ['src/'] }),
      'utf8'
    );

    const ciConfig = loadGovernanceConfig(null, { baseRef: 'main', cwd: tmpDir });
    assert.equal(ciConfig.maxDiffLines, 10);
    assert.deepEqual(ciConfig.ignorePaths, ['generated/']);
    assert.equal(ciConfig.configSource, 'origin/main:.governance/config.json');

    const localOverride = loadGovernanceConfig(null, {
      baseRef: 'main',
      allowLocalConfig: true,
      cwd: tmpDir,
    });
    assert.equal(localOverride.maxDiffLines, 999999);
    assert.deepEqual(localOverride.ignorePaths, ['src/']);

    // Missing config on base ref falls back cleanly to defaults
    const missingBase = loadGovernanceConfig(null, { baseRef: 'nonexistent', cwd: tmpDir });
    assert.equal(missingBase.maxDiffLines, null);
    assert.deepEqual(missingBase.ignorePaths, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
