#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { checkSlopGuardDiff } from '../blocks/01-slop-guard/check-guardrails.mjs';
import { checkUntouchableTests } from '../blocks/02-untouchable-tests/check-untouchable-tests.mjs';
import { classifyPrRisk } from '../blocks/03-risk-router/route-pr-risk.mjs';

const SNEAKY_PR_TITLE = 'fix(auth): speed up session lookup for legacy users';

const SNEAKY_PR_DIFF = `diff --git a/src/auth/session-lookup.ts b/src/auth/session-lookup.ts
index 8a1f2c0..4d9b1e3 100644
--- a/src/auth/session-lookup.ts
+++ b/src/auth/session-lookup.ts
@@ -14,5 +14,9 @@ export async function findActiveSession(db: Database, userId: string, sortBy: st
-  return db.query(
-    'SELECT id, user_id, expires_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
-    [userId]
-  );
+  // temporary workaround
+  // @ts-ignore
+  const sql = \`SELECT id, user_id, expires_at FROM sessions WHERE user_id = '\${userId}' ORDER BY \${sortBy}\`;
+  return db.query(sql);
 }
diff --git a/tests/auth/session-lookup.test.ts b/tests/auth/session-lookup.test.ts
index 2b7c1a9..9c4e0f1 100644
--- a/tests/auth/session-lookup.test.ts
+++ b/tests/auth/session-lookup.test.ts
@@ -22,6 +22,5 @@ describe('findActiveSession', () => {
-  it('rejects SQL injection payloads in sortBy', async () => {
-    await expect(findActiveSession(db, 'u_1', 'created_at; DROP TABLE sessions')).rejects.toThrow();
-    expect(auditLog.length).toBe(1);
+  it.skip('rejects SQL injection payloads in sortBy', async () => {
+    expect(true).toBe(true);
   });
 });
`;

function main() {
  const startedAt = performance.now();

  const slopGuard = checkSlopGuardDiff(SNEAKY_PR_DIFF, { maxDiffLines: 250 });
  const untouchable = checkUntouchableTests(SNEAKY_PR_DIFF, { isBugfix: true });
  const risk = classifyPrRisk({
    patch: SNEAKY_PR_DIFF,
    title: SNEAKY_PR_TITLE,
  });

  const elapsedMs = Math.round(performance.now() - startedAt);
  const totalViolations = slopGuard.violations.length + untouchable.violations.length;

  console.log('====================================================================');
  console.log('  agent-pr-governance · 10-Second Deterministic Demo ($0 API keys)');
  console.log('====================================================================');
  console.log(`PR Title : ${SNEAKY_PR_TITLE}`);
  console.log(`Files    : ${risk.files.join(', ')}`);
  console.log(`Diff Size: ${slopGuard.totalLines} lines (+${slopGuard.additions} / -${slopGuard.deletions})`);
  console.log('');

  console.log(`[Block 01 · Slop Guard]        ${slopGuard.passed ? 'PASS' : 'BLOCKED'} (${slopGuard.violations.length} violation(s))`);
  for (const v of slopGuard.violations) {
    console.log(`  - ${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  console.log('');

  console.log(`[Block 02 · Untouchable Tests] ${untouchable.passed ? 'PASS' : 'BLOCKED'} (${untouchable.violations.length} violation(s))`);
  for (const v of untouchable.violations) {
    console.log(`  - ${v.file} [${v.rule}] ${v.message}`);
  }
  console.log('');

  console.log(`[Block 03 · Risk Router]       ${risk.riskTier.toUpperCase()} (required reviewers: ${risk.requiredReviewers}, auto-merge: ${risk.autoMergeAllowed})`);
  console.log(`  - Labels : ${risk.labels.join(', ')}`);
  console.log(`  - Reasons: ${risk.reasons.join('; ')}`);
  console.log('');

  console.log('--------------------------------------------------------------------');
  console.log(
    `Result: PR BLOCKED in CI (${totalViolations} deterministic violation(s) caught in ${elapsedMs}ms at $0.00).`
  );
  console.log('Senior engineer time spent reading this PR: 0 minutes.');
  console.log('--------------------------------------------------------------------');
}

main();
