import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkAntiWeedDiff } from './check-guardrails.mjs';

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
  const result = checkAntiWeedDiff(SNEAKY_DIFF, { maxDiffLines: 250 });
  assert.equal(result.passed, false);
  const rules = new Set(result.violations.map((v) => v.rule));
  assert.ok(rules.has('no-suppression'));
  assert.ok(rules.has('no-excuse-comment'));
  assert.ok(rules.has('no-raw-sql-interpolation'));
});

test('approves clean parameterized diff within line limit', () => {
  const result = checkAntiWeedDiff(CLEAN_DIFF, { maxDiffLines: 250 });
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
  assert.equal(result.totalLines, 2);
});

test('blocks diff exceeding --max-diff-lines', () => {
  const result = checkAntiWeedDiff(CLEAN_DIFF, { maxDiffLines: 1 });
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
  const result = checkAntiWeedDiff(diff, { maxDiffLines: 250 });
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
  const result = checkAntiWeedDiff(diff, { maxDiffLines: 250 });
  assert.equal(result.passed, true);
  assert.equal(result.violations.length, 0);
});

test('CLI exits 1 on sneaky diff and 0 on clean diff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-weed-test-'));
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
