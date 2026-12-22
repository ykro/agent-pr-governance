# Sample Deliverable · 2-Week AI SDLC Governance Audit

> **Anonymized Example:** Acme FinTech (80 engineers, TypeScript + Python monorepo, ~2,400 PRs/month across Copilot, Claude Code, and Cursor).
> All benchmark numbers below reflect real measurements from our `N=40` blind polyglot evaluation (`better-auth`, `hono`, `httpx`, `rust-url`) scaled to an 80-engineer org using transparent arithmetic.

---

## 1. Executive Scorecard

| Metric | Measured Result | Operational Impact (80-Engineer Org) |
|---|---:|---|
| **Green-CI Escape Rate (Blind Replay)** | **`7.5%`** (`3 / 40` PRs) | 3 PRs passed internal CI while breaking hidden regression tests; Block 04 caught `1/3` out of the box and exposed the 2 domain invariants to codify in `ARCHITECTURE.md` |
| **Shadow-Mode False Positive Rate (FPR)** | **`0.0%`** (`0 / 31` clean PRs) | Zero clean PRs blocked after Week-1 `.governance/config.json` path-ignore calibration |
| **Block 04 Unit Economics** | **`$0.0117` / non-empty PR** | `~$28/month` across 2,400 PRs/month via Vertex AI (`gemini-helium`) + Bedrock (`claude-sonnet-5.6`) inside your VPC |
| **Senior Review Hours Recovered / Month** | **`60–90 hrs / month`** | Blocks 01–03 pre-filter ~15% of PRs (`~360 PRs/month` with suppressions, oversized diffs, weakened tests, or trivial `<40`-line changes), saving `10–15 min` of senior context-switching each |
| **Zero-Leakage Compliance** | **100% VPC / Zero Consumer APIs** | Blocks 01–03 make zero network calls; Block 04 routes exclusively through internal Vertex AI / AWS Bedrock LiteLLM endpoints |

---

## 2. Real Escape-to-Invariant Conversion (`better-auth #13301`)

During our blind `N=40` evaluation, `better-auth #13301` passed internal CI and Block 04's generic rubric, yet broke the hidden human test suite. A 2-week audit turns every missed escape into a permanent `$0` guardrail so no coding agent can ship that class of regression twice.

### What Escaped and Why Generic CI Missed It
In `findMany`, the adapter stripped or dropped the caller's `select` projection **before** running `transformOutput`. Existing unit tests checked unfiltered queries, so internal CI stayed green while callers requesting a subset of columns received malformed or missing transformed fields.

### Executable `$0` Deterministic Regression Rule
Add a targeted regression test (and optional repo-local AST/regex check) that runs in `<1s` on every PR touching adapter query pipelines:

```ts
// tests/adapter/find-many-select-invariant.test.ts
import { describe, expect, it } from 'vitest';

describe('adapter.findMany select invariant (regression #13301)', () => {
  it('preserves caller select fields through transformOutput', async () => {
    const rows = await adapter.findMany({
      model: 'user',
      select: ['id', 'email'],
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['email', 'id']);
      expect(row.email).toBeTypeOf('string');
    }
  });
});
```

### Permanent `ARCHITECTURE.md` Invariant Entry
Add this falsifiable rule to Section 2 of `ARCHITECTURE.md` so coding agents read it before editing and Block 04's Hybrid Judge enforces it on every future adapter diff:

```markdown
5. **Adapter Query Projections (`findMany` / `findOne`):** Never drop, mutate, or strip `query.select` before `transformOutput` executes. Pass the original `select` projection through transformation and verify selected keys in a unit test.
```

---

## 3. Rollout Checklist: Week-1 Shadow Mode -> Week-2 Enforcement

### Week 1 · Calibrate Without Blocking Developers
- [ ] Add [`examples/enterprise-workflow.yml`](enterprise-workflow.yml) to `.github/workflows/agent-pr-governance.yml` with repository variable `GOVERNANCE_WARN_ONLY=true`.
- [ ] Share the local pre-push CLI with engineers so agents fix violations before pushing:
  ```bash
  npx --yes github:ykro/agent-pr-governance check --base origin/main
  ```
- [ ] Populate `.governance/config.json` with `ignorePaths` for generated code, snapshots, and migrations, and set `maxDiffLines`.
- [ ] Populate `.governance/risk-rules.json` with your repo's `tier2Critical` paths (`auth/`, `payments/`, `terraform/`, `migrations/`).
- [ ] Audit Week-1 `WARN-ONLY` logs to verify `0%` false positives on clean PRs and tune any noisy path globs.

### Week 2 · Enforce in CI + Enable VPC Hybrid Judge
- [ ] Flip repository variable `GOVERNANCE_WARN_ONLY=false` so Blocks 01 and 02 hard-block violations.
- [ ] Create the `governance:override` GitHub label and document the break-glass audit policy for urgent hotfixes.
- [ ] Deploy the internal LiteLLM proxy ([`vertex-ai-litellm.yaml`](vertex-ai-litellm.yaml) or [`aws-bedrock-litellm.yaml`](aws-bedrock-litellm.yaml)) and set `vars.LITELLM_BASE_URL` + `secrets.LITELLM_API_KEY`.
- [ ] Configure branch protection rules so PRs labeled `risk:tier2_critical` require `2` human reviewers with auto-merge disabled.
- [ ] Schedule a monthly 30-minute review to convert any escaped bug into a new `$0` test + `ARCHITECTURE.md` invariant.
