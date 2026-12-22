import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, 'agent-pr-gov.mjs');

const CLEAN_DIFF = `diff --git a/src/utils/format-date.ts b/src/utils/format-date.ts
index 1111111..2222222 100644
--- a/src/utils/format-date.ts
+++ b/src/utils/format-date.ts
@@ -1,3 +1,5 @@
 export function formatIsoDate(date: Date): string {
+  if (Number.isNaN(date.getTime())) {
+    throw new RangeError('Invalid date');
+  }
   return date.toISOString().slice(0, 10);
 }
diff --git a/tests/utils/format-date.test.ts b/tests/utils/format-date.test.ts
index 3333333..4444444 100644
--- a/tests/utils/format-date.test.ts
+++ b/tests/utils/format-date.test.ts
@@ -5,3 +5,7 @@ describe('formatIsoDate', () => {
   it('formats valid date', () => {
     expect(formatIsoDate(new Date('2026-12-22T00:00:00Z'))).toBe('2026-12-22');
   });
+
+  it('throws on invalid date', () => {
+    expect(() => formatIsoDate(new Date('invalid'))).toThrow(RangeError);
+  });
 });
`;

const DIRTY_DIFF = `diff --git a/src/auth/session.ts b/src/auth/session.ts
index 1111111..2222222 100644
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -10,4 +10,7 @@ export async function loadSession(db: Database, id: string) {
-  return db.query('SELECT * FROM sessions WHERE id = ?', [id]);
+  // temporary workaround
+  // @ts-ignore
+  const sql = \`SELECT * FROM sessions WHERE id = '\${id}'\`;
+  return db.query(sql);
 }
diff --git a/tests/auth/session.test.ts b/tests/auth/session.test.ts
index 3333333..4444444 100644
--- a/tests/auth/session.test.ts
+++ b/tests/auth/session.test.ts
@@ -8,5 +8,4 @@ describe('loadSession', () => {
-  it('rejects malformed session ids', async () => {
-    await expect(loadSession(db, "' OR 1=1")).rejects.toThrow();
-    expect(auditCount).toBe(1);
+  it.skip('rejects malformed session ids', async () => {
+    expect(true).toBe(true);
   });
 });
`;

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    ...options,
  });
}

test('agent-pr-gov --help prints usage and exits 0', () => {
  const res = runCli(['--help']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /agent-pr-gov check \[options\]/);
  assert.match(res.stdout, /--base <ref>/);
  assert.match(res.stdout, /--bugfix/);
  assert.match(res.stdout, /--warn-only/);
});

test('agent-pr-gov check passes on a clean diff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pr-gov-clean-'));
  const diffPath = path.join(tmpDir, 'clean.diff');
  fs.writeFileSync(diffPath, CLEAN_DIFF, 'utf8');

  const res = runCli(['check', '--diff-file', diffPath, '--title', 'feat(utils): guard invalid date']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /\[Block 01 · Slop Guard\]\s+PASS/);
  assert.match(res.stdout, /\[Block 02 · Untouchable Tests\]\s+PASS/);
  assert.match(res.stdout, /Result: PASS/);
});

test('agent-pr-gov check blocks on a dirty diff and supports --warn-only and --json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pr-gov-dirty-'));
  const diffPath = path.join(tmpDir, 'dirty.diff');
  fs.writeFileSync(diffPath, DIRTY_DIFF, 'utf8');

  const blocked = runCli([
    'check',
    '--diff-file',
    diffPath,
    '--bugfix',
    '--title',
    'fix(auth): speed up session query',
  ]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /\[Block 01 · Slop Guard\]\s+BLOCKED/);
  assert.match(blocked.stdout, /\[Block 02 · Untouchable Tests\]\s+BLOCKED/);
  assert.match(blocked.stdout, /\[Block 03 · Risk Router\]\s+TIER2_CRITICAL/);
  assert.match(blocked.stdout, /Result: BLOCKED/);

  const warnOnly = runCli([
    'check',
    '--diff-file',
    diffPath,
    '--bugfix',
    '--warn-only',
  ]);
  assert.equal(warnOnly.status, 0);
  assert.match(warnOnly.stdout, /Result: WARN-ONLY/);

  const jsonRes = runCli([
    'check',
    '--diff-file',
    diffPath,
    '--bugfix',
    '--json',
  ]);
  assert.equal(jsonRes.status, 1);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.passed, false);
  assert.equal(parsed.block01.passed, false);
  assert.equal(parsed.block02.passed, false);
  assert.equal(parsed.block03.riskTier, 'tier2_critical');
  assert.ok(parsed.totalViolations >= 5);
});

test('agent-pr-gov check inspects a real local git branch diff before push', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pr-gov-git-'));
  const git = (gitArgs) =>
    execFileSync('git', gitArgs, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'dev@example.com']);
  git(['config', 'user.name', 'Test Dev']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);

  git(['checkout', '-b', 'feat/check-local']);
  fs.writeFileSync(
    path.join(repoDir, 'src', 'math.ts'),
    'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n'
  );
  const cleanRes = runCli(['check', '--base', 'main'], { cwd: repoDir });
  assert.equal(cleanRes.status, 0);

  fs.writeFileSync(
    path.join(repoDir, 'src', 'math.ts'),
    '// @ts-ignore\nexport const add = (a: number, b: number) => a + b;\n'
  );
  const dirtyRes = runCli(['check', '--base', 'main'], { cwd: repoDir });
  assert.equal(dirtyRes.status, 1);
  assert.match(dirtyRes.stdout, /no-suppression/);
});
