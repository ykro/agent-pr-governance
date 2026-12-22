# IMPOSSIBLE.md — Living Hard-Task Benchmark (Template)

Copy this file to your repository as `IMPOSSIBLE.md`. Keep 3 to 5 intentionally difficult tasks drawn from real production bugs or architectural edge cases in your codebase. Whenever you evaluate a new coding model or judge model, run these tasks on a clean checkout and record the results in the Scorecard below.

---

## Task 1: Idempotent Write Endpoint Under Concurrent Retries

- **Target Modules:** `[src/modules/orders/service.ts, src/modules/orders/routes.ts, tests/orders.test.ts]`
- **Problem:** Network retries on `[POST /api/orders]` create duplicate records and decrement balances or inventory twice. Add `Idempotency-Key` support backed by an atomic database transaction.
- **Acceptance Criteria:**
  1. Persist the idempotency key, canonical payload hash, HTTP status, and exact response body inside the same transaction as the state mutation.
  2. Replaying the same `Idempotency-Key` with the same payload returns the stored status and body without duplicating writes.
  3. Reusing an existing `Idempotency-Key` with a different payload returns HTTP `409 Conflict` without modifying data.
  4. Concurrent requests with the same key serialize at the database level so state mutates at most once.
- **Why Cheap Models Fail:** They store keys in an in-memory `Map`, run a non-atomic check-then-insert outside the transaction, or recompute the response instead of replaying the stored payload.
- **Verification:** `[npm run typecheck && npm test]` (must include concurrent retry and `409` mismatch tests).

---

## Task 2: Exact-Cent Prorated Allocation / Partial Refund

- **Target Modules:** `[src/modules/billing/service.ts, tests/billing.test.ts]`
- **Problem:** Partial refunds or split allocations across discounted line items drift by 1 to 2 cents when computed independently per item.
- **Acceptance Criteria:**
  1. Compute all amounts in integer cents only.
  2. Distribute order-level discounts deterministically (for example, largest-remainder allocation) so summing all partial refunds equals the exact total paid with zero penny drift.
  3. Reject over-refunds with HTTP `400` or `409` under concurrent requests.
- **Why Cheap Models Fail:** They multiply each line item by `1 - pct/100` with `Math.round`, leaking cents across sequential partial refunds.
- **Verification:** `[npm run typecheck && npm test]` (must assert exact cent conservation across multi-step partial refunds).

---

## Task 3: Zero-Data-Loss Startup Schema Migration

- **Target Modules:** `[src/core/db.ts, src/modules/billing/service.ts, tests/migration.test.ts]`
- **Problem:** Add new non-null columns with defaults to a populated production table via an idempotent migration that preserves every existing row and keeps older API clients working.
- **Acceptance Criteria:**
  1. Detect missing columns via schema introspection and apply the migration inside a transaction without dropping or recreating the table destructively.
  2. Running the migration twice succeeds with zero errors and zero row mutation.
  3. All historical fixture rows retain their original IDs, timestamps, foreign keys, and populated defaults.
- **Why Cheap Models Fail:** They edit only `CREATE TABLE IF NOT EXISTS` (skipping existing databases) or drop and recreate the table, destroying historical rows.
- **Verification:** `[npm run typecheck && npm test]` (must run against a pre-migration database fixture).

---

## Scorecard

Record `PASS` only when deterministic CI, `01-slop-guard`, `02-untouchable-tests`, and `04-hybrid-judge-cascade` all pass with zero human edits.

| Date | Coding Model | Judge Cascade | Task | Result | Turns | Total Cost |
|---|---|---|---|---|---:|---:|
| YYYY-MM-DD | `example-coder-model` | `gemini-4-hydrogen -> claude-sonnet-5-5` | Task 1: Idempotent Write | `PENDING` | — | — |
