# ARCHITECTURE.md (Template)

Copy this file to the root of your repository as `ARCHITECTURE.md`. Replace every bracketed placeholder with concrete facts. Coding agents and LLM judges read this file to scope changes and enforce domain invariants, so keep every rule falsifiable and specific.

---

## 1. Module Boundaries & File Ownership

List every domain folder, its owned files, and its public entrypoints. State which modules must not write to another module's tables or internals.

| Module | Directory | Owned Files | Public Entrypoint | Forbidden Cross-Writes |
|---|---|---|---|---|
| `[auth]` | `src/modules/auth/` | `service.ts`, `routes.ts`, `jwt.ts` | `src/modules/auth/index.ts` | Never queried directly by UI or billing tables |
| `[billing]` | `src/modules/billing/` | `service.ts`, `ledger.ts`, `routes.ts` | `src/modules/billing/index.ts` | Must not mutate `[auth]` session records |
| `[core]` | `src/core/` | `db.ts`, `errors.ts`, `config.ts` | `src/core/index.ts` | No domain-specific business logic |

---

## 2. Executable Business Invariants

Write every hard domain rule as a falsifiable condition that unit tests and the Hybrid Judge can verify line by line.

1. **Money & Precision:** Store all currency amounts as integer cents (`INTEGER`). Never store or sum floating-point currency values.
2. **Atomicity & Concurrency:** Enforce balance, quota, and inventory bounds inside a single database transaction (for example, `UPDATE ... WHERE stock >= ?`).
3. **Authorization Boundaries:** Every protected route must verify session ownership and tenant scope on the server before reading or mutating records.
4. **Error Contracts:** Never return HTTP `200` on an unhandled exception or swallow database errors inside empty `catch` blocks.

---

## 3. Forbidden Patterns & Guardrails

List the shortcuts that CI (`01-anti-weed` and `02-untouchable-tests`) and human reviewers reject automatically.

- No raw template interpolation inside SQL `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `WHERE`, or `ORDER BY` clauses. Use parameterized queries only.
- No `@ts-ignore`, `@ts-nocheck`, or `eslint-disable` directives in new code.
- No excuse comments (`temporary workaround`, `keep for backwards compatibility`, `TODO: fix properly`).
- No `.skip`, `.only`, deleted assertions, or edits to existing tests during bugfix PRs. Add a new regression test instead.
- Never trust client-submitted prices, totals, roles, or discount amounts.

---

## 4. Verification Commands & CI Budgets

Every command below must run deterministically in CI. Keep the full verification pass under `60s` so agents and developers get fast feedback.

| Check | Exact Command | Target Budget |
|---|---|---:|
| Typecheck | `npm run typecheck` | `<10s` |
| Unit tests | `npm test` | `<15s` |
| Targeted unit test | `npm test -- <testFile>` | `<5s` |
| Anti-weed guardrails | `node .github/scripts/check-guardrails.mjs --base origin/main` | `<2s` |
| End-to-end tests | `npm run test:e2e` (or `null` if none) | `<30s` |

---

## 5. Local Database & Seed Contract

Document how to reset local state deterministically before integration or end-to-end tests.

- **Reset command:** `[npm run seed]`
- **What it resets:** Drops and recreates `[data/test.db]` with fixed fixtures, known user roles, and predictable IDs.
- **Isolation rule:** Unit tests run against an in-memory or temporary database and never share mutable state across test files.
