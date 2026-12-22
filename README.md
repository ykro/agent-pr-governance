# agent-pr-governance

When your whole team writes code with AI, generating diffs stops being the bottleneck—reviewing them without shipping regressions becomes the bottleneck. Drop-in GitHub Actions governance blocks that sit on top of Copilot, Claude Code, Cursor, or Codex.

![Agent PR Governance Pipeline](diagrams/governance-pipeline.svg)

---

## Why This Is Different

Most teams hit a wall with existing AI review tooling: static linters never inspect runtime PR diffs, all-LLM PR bots flood pull requests with 40 comments and frontier token bills, and full agent platforms force a workflow migration. These four standalone `.mjs` blocks require Node 22+, zero Docker containers, and zero third-party npm packages.

| Approach | Runtime Diff Enforcement | Deterministic `$0` Pre-Filter | Switching Cost | Typical Failure Mode |
|---|---|---|---|---|
| Static `agent-ready` / `CLAUDE.md` checkers | No (repo hygiene only) | Yes | Low | Passes repo checks while agents still ship `@ts-ignore` or weakened tests |
| All-LLM PR review bots | Yes | No | Low | 40 noisy comments per PR, frontier token bills on trivial diffs |
| Full agent platform replacements | Yes | Varies | High | Forces teams off Copilot, Claude Code, Cursor, or Codex |
| **`agent-pr-governance`** | **Yes (GitHub Actions)** | **Yes (Blocks 01–03 at `$0`)** | **Zero (drop-in `.mjs`)** | **Requires maintaining `ARCHITECTURE.md` invariants** |

---

## 10-Second Local Proof (`$0` API Keys)

Run Blocks 01, 02, and 03 against a realistic sneaky pull request diff (raw SQL template interpolation, `@ts-ignore`, an excuse comment, a `.skip()` call, a removed assertion, and an `auth/` path change):

```bash
npm run demo
```

Real output:

```text
====================================================================
  agent-pr-governance · 10-Second Deterministic Demo ($0 API keys)
====================================================================
PR Title : fix(auth): speed up session lookup for legacy users
Files    : src/auth/session-lookup.ts, tests/auth/session-lookup.test.ts
Diff Size: 13 lines (+6 / -7)

[Block 01 · Slop Guard]        BLOCKED (3 violation(s))
  - src/auth/session-lookup.ts:14 [no-excuse-comment] Disallowed LLM excuse comment
  - src/auth/session-lookup.ts:15 [no-suppression] Disallowed type or lint suppression directive
  - src/auth/session-lookup.ts:16 [no-raw-sql-interpolation] Raw template interpolation inside SQL query

[Block 02 · Untouchable Tests] BLOCKED (3 violation(s))
  - tests/auth/session-lookup.test.ts [skipped-or-focused-test] Added skipped or focused test directive
  - tests/auth/session-lookup.test.ts [untouchable-test-oracle] Modified or removed existing test line during a bugfix (add a new regression test instead)
  - tests/auth/session-lookup.test.ts [removed-assertions] Removed 1 net test assertion(s)

[Block 03 · Risk Router]       TIER2_CRITICAL (required reviewers: 2, auto-merge: false)
  - Labels : risk:tier2_critical
  - Reasons: critical path match (src/auth/session-lookup.ts, tests/auth/session-lookup.test.ts); high-risk keywords (auth)

--------------------------------------------------------------------
Result: PR BLOCKED in CI (6 deterministic violation(s) caught in 2ms at $0.00).
Senior engineer time spent reading this PR: 0 minutes.
--------------------------------------------------------------------
```

Run the automated test suite across all four blocks and the local CLI:

```bash
npm test
```

### Zero-Config Local Pre-Push Check (`$0`, `<5ms`)

Developers and coding agents (Copilot, Claude Code, Cursor, Codex) can run Blocks 01–03 locally against their current branch or staged diff before pushing to CI:

```bash
npx --yes github:ykro/agent-pr-governance check
# Options: --base origin/main | --staged | --bugfix | --warn-only | --json
```

---

## 4 Independent Drop-In Blocks

Adopt one block or all four. Each block ships as a standalone `.mjs` script with a copy-paste GitHub Actions workflow (`workflow.example.yml`).

| Block | Cost | Runtime | What It Enforces | Install |
|---|---:|---:|---|---|
| [`01-slop-guard`](blocks/01-slop-guard/) | `$0` | `<2s` | Rejects `@ts-ignore`, `@ts-nocheck`, `eslint-disable`, raw SQL template interpolation, LLM excuse comments, and oversized PRs (`>250` lines) | Copy [`workflow.example.yml`](blocks/01-slop-guard/workflow.example.yml) |
| [`02-untouchable-tests`](blocks/02-untouchable-tests/) | `$0` | `<1s` | Rejects deleted test files, `.skip`/`.only` calls, net removed assertions, and edits to existing tests during bugfixes (exempts pure additive `import` expansions) | Copy [`workflow.example.yml`](blocks/02-untouchable-tests/workflow.example.yml) |
| [`03-risk-router`](blocks/03-risk-router/) | `$0` | `<1s` | Classifies PRs into `tier0_low`, `tier1_standard`, or `tier2_critical` (2 reviewers required, auto-merge disabled) via `.governance/risk-rules.json` | Copy [`workflow.example.yml`](blocks/03-risk-router/workflow.example.yml) |
| [`04-hybrid-judge-cascade`](blocks/04-hybrid-judge-cascade/) | `$0.0080` -> `$0.011–$0.018` | `~3–9s` | Skips `<40`-line trivial diffs, runs `Gemini Helium` (`gemini-helium`) first, escalates to `Claude Sonnet 5.6` (`anthropic/claude-sonnet-5.6` via OpenRouter or Anthropic direct) on failure or critical risk, enforces Cross-Family Guard, a 5-nit cap, and fail-closed policy | Copy [`workflow.example.yml`](blocks/04-hybrid-judge-cascade/workflow.example.yml) |

> **Key terms:** **Cross-family** means the judge runs on a different model provider than the coding agent so a model never grades its own blind spots. **Fail-closed** means any judge timeout, API error, or malformed JSON response exits `1` and blocks the PR rather than letting it pass silently.

### 2-Minute GitHub Actions Install

#### Option A: Reusable Composite Action (Recommended for multi-repo teams)

Adopt Blocks 01–03 (and optionally Block 04) across any number of repositories without copying `.mjs` files by referencing [`action.yml`](action.yml). In production, pin `uses:` to an immutable full commit SHA instead of a mutable major tag (`@v1`):

```yaml
- name: Checkout PR
  uses: actions/checkout@v4
  with:
    fetch-depth: 0

- name: Agent PR Governance
  uses: ykro/agent-pr-governance@v1 # pin to full commit SHA in production
  with:
    base-ref: ${{ github.base_ref }}
    pr-title: ${{ github.event.pull_request.title }}
    pr-labels: ${{ join(github.event.pull_request.labels.*.name, ',') }}
    warn-only: 'false' # set to 'true' for Week-1 shadow mode
    enable-judge: 'false' # set to 'true' + litellm-base-url or API keys for Block 04
```

See [`examples/enterprise-workflow.yml`](examples/enterprise-workflow.yml) for a full copy-paste workflow with `concurrency`, Week-1 `warn-only` rollout, fork-PR guards, and internal Vertex AI / AWS Bedrock routing.

#### Option B: Standalone `.mjs` Scripts (Zero external action dependencies)

Prefer vendoring the scripts directly in `.github/scripts/`? Download the standalone `.mjs` files (pin URLs to immutable release tags or commit SHAs in production):

```bash
mkdir -p .github/scripts && \
  curl -sSL https://raw.githubusercontent.com/ykro/agent-pr-governance/main/blocks/01-slop-guard/check-guardrails.mjs -o .github/scripts/check-guardrails.mjs && \
  curl -sSL https://raw.githubusercontent.com/ykro/agent-pr-governance/main/blocks/02-untouchable-tests/check-untouchable-tests.mjs -o .github/scripts/check-untouchable-tests.mjs && \
  curl -sSL https://raw.githubusercontent.com/ykro/agent-pr-governance/main/blocks/03-risk-router/route-pr-risk.mjs -o .github/scripts/route-pr-risk.mjs && \
  curl -sSL https://raw.githubusercontent.com/ykro/agent-pr-governance/main/blocks/04-hybrid-judge-cascade/judge-pr.mjs -o .github/scripts/judge-pr.mjs
```

Then add the steps you want to your GitHub Actions workflow (or copy the full `workflow.example.yml` from each block, including Block 04's sticky PR comment step). In production, pin `curl` download URLs and third-party GitHub Actions (`uses:`) to immutable release tags or full commit SHAs instead of `main` or mutable major tags, and pass untrusted PR metadata through `env:` rather than interpolating `${{ ... }}` directly inside `run:`:

**Block 01 — Slop Guard (`$0`)** ([docs](blocks/01-slop-guard/README.md))
```yaml
- name: Slop Guard
  env:
    BASE_REF: ${{ github.base_ref }}
    PR_LABELS: ${{ join(github.event.pull_request.labels.*.name, ',') }}
  run: node .github/scripts/check-guardrails.mjs --base "origin/$BASE_REF" --max-diff-lines 250
```

**Block 02 — Untouchable Tests (`$0`)** ([docs](blocks/02-untouchable-tests/README.md))
```yaml
- name: Untouchable Test Oracle
  env:
    BASE_REF: ${{ github.base_ref }}
    PR_LABELS: ${{ join(github.event.pull_request.labels.*.name, ',') }}
  run: node .github/scripts/check-untouchable-tests.mjs --base "origin/$BASE_REF" --bugfix
```

**Block 03 — Risk Router (`$0`)** ([docs](blocks/03-risk-router/README.md))
```yaml
- name: PR Risk Router
  env:
    BASE_REF: ${{ github.base_ref }}
    PR_TITLE: ${{ github.event.pull_request.title }}
  run: node .github/scripts/route-pr-risk.mjs --base "origin/$BASE_REF" --title "$PR_TITLE"
```

**Block 04 — Hybrid Judge Cascade (`GEMINI_API_KEY` + `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`)** ([docs](blocks/04-hybrid-judge-cascade/README.md))
```yaml
- name: Hybrid Judge Cascade
  env:
    BASE_REF: ${{ github.base_ref }}
    CODER_MODEL: ${{ vars.CODER_MODEL || 'anthropic/claude-sonnet-5.6' }}
    GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
  run: node .github/scripts/judge-pr.mjs --base "origin/$BASE_REF" --coder-model "$CODER_MODEL"
```

---

## Safe Rollout & Enterprise Security

Roll these gates out without disrupting active feature branches or leaking proprietary code:

- **Week-1 shadow mode (`--warn-only`):** Pass `--warn-only` to Blocks 01 and 02 during your first week. Both scripts print every violation in CI logs and step summaries while exiting `0` so your team can calibrate thresholds before enforcing hard blocks.
- **Path ignores and line limits (`.governance/config.json`):** Add an optional `.governance/config.json` (or pass `--config <path>`) to skip generated code, database migrations, or test fixtures and tune `maxDiffLines`:
  ```json
  {
    "ignorePaths": ["migrations/", "*.generated.*", "fixtures/"],
    "maxDiffLines": 300
  }
  ```
- **Audited emergency bypass (`governance:override`):** For urgent hotfixes or large schema migrations, pass `PR_LABELS: ${{ toJson(github.event.pull_request.labels.*.name) }}` to Blocks 01 and 02. Applying the `governance:override` label (configurable via `--override-label`) logs an explicit `AUDIT OVERRIDE` line and exits `0`.
- **Proprietary diffs & zero data retention (Vertex AI & AWS Bedrock):** Blocks 01–03 run locally with zero outbound network calls. For Block 04, pass `litellm-base-url` (or `LITELLM_BASE_URL` + `LITELLM_API_KEY`) to route diffs through your own VPC gateway with zero consumer APIs and zero OpenRouter traffic. Ready-to-deploy templates ship in [`examples/vertex-ai-litellm.yaml`](examples/vertex-ai-litellm.yaml) (Google Cloud Vertex AI + Model Garden via ADC/Workload Identity), [`examples/aws-bedrock-litellm.yaml`](examples/aws-bedrock-litellm.yaml) (Amazon Bedrock via IAM/IRSA), and [`examples/enterprise-workflow.yml`](examples/enterprise-workflow.yml).
- **Language scope today:** Blocks 01 and 02 support **TypeScript/JavaScript, Python, and Rust** diffs (`@ts-*`, `eslint-disable`, `# type: ignore`, `# noqa`, `# pylint: disable`, broad `#[allow(warnings|clippy::all|unused)]`, raw SQL interpolation in JS/TS/Python/Rust, and Jest/Vitest/Node/pytest/unittest/Rust test syntax). Blocks 03 and 04 work on any language diff (with built-in JS/TS, Python, and Rust manifest/lockfile risk rules).

---

## Empirical Evidence

### 1. Blind `N=3` Pilot on `better-auth/better-auth`

We ran an honest `N=3` blind pilot against three historical bugfix PRs (`#13485`, `#13492`, `#13493`) from [`better-auth/better-auth`](https://github.com/better-auth/better-auth) with official human regression tests hidden until final scoring. Note: this historical pilot ran on `Gemini Hydrogen` before the default Level 1 Judge upgraded to `Gemini Helium`. Full methodology and structured outputs live in [`benchmarks/better-auth/README.md`](benchmarks/better-auth/README.md).

| PR | Domain | Internal CI | Guardrails (`$0`) | Hybrid Judge | Hidden Oracle | Diff | Judge Cost | Total Est. Cost |
|---|---|---:|---:|---|---|---:|---:|---:|
| `#13485` | Memory adapter `AND`/`OR` filters | PASS (`24/24`) | FAIL (import edit*) | FAIL (`70`, `Hydrogen -> Sonnet 5.5`) | **PASS** (`27/27`) | 118 | `$0.0556` | `$0.3391` |
| `#13492` | Legacy RSA keys in JWT (`RS256`) | PASS (`143/143`) | FAIL (fixture edit) | FAIL (`40`, `Hydrogen` fallback) | **PASS** (`143/143`) | 134 | `$0.0210` | `$0.7635` |
| `#13493` | Captcha verification under `basePath` | PASS (`57/57`) | PASS | PASS (`98`, `Hydrogen` fallback) | **FAIL** (`59/61`) | 207 | `$0.0291` | `$0.6679` |
| **Total** | **3 historical PRs** | **3/3** | **1/3** | **1/3** | **2/3** | 459 | **`$0.1057`** | **`$1.7704`** |

\*The `#13485` import false positive directly motivated the additive `import` exemption now built into Block 02.

Key takeaways from the pilot:
- **Green CI is not enough (`#13493`):** Internal Vitest checks passed `57/57`, guardrails passed, and Level 1 scored `98/100`, yet the hidden human oracle caught 2 routing edge-case failures (duplicate slashes returning `400` instead of `404`).
- **Fail-closed escalation prevents silent blind spots:** On `#13493`, `RiskRouter` flagged `captcha/` as `tier2_critical`, but an empty Level 2 response fell back to Level 1 in the prototype. Block 04 enforces fail-closed behavior (`pass: false`, `score: 0`) so a missing senior verdict never merges a critical PR.
- **Anti-leakage hygiene:** In the initial dry run, the coding agent spotted `pr-13493` in its checkout path and called `webfetch` on GitHub PR URLs. We discarded tainted runs, disabled web tools, moved checkouts to opaque paths, and verified `0` leakage calls across all 3 final runs.

### 2. Adversarial Judge Benchmark (4 Seeded Bugs)

We evaluated six judge models (including `Gemini Helium` at `LOW` and default thinking budgets) against four seeded production bugs (race condition, SQL injection, silent error swallowing, and broken auth boundary) using the same clean-context rubric:

| Judge Model | Bugs Caught | Cost per PR | Latency | Relative Cost vs. Opus | Role in Block 04 Cascade |
|---|---:|---:|---:|---:|---|
| **Gemini Helium (LOW)** (`gemini-helium`) | **4/4** | **`$0.0080`** | `~9s` | **10.4x cheaper** | Level 1 default judge (low-cost mode) |
| **Gemini Helium (default)** (`gemini-helium`) | **4/4 + 2 extra catches** | **`$0.0161`** | `~8s` | **5.2x cheaper** | Level 1 default judge (default thinking) |
| Gemini Hydrogen (`gemini-4-hydrogen`) | 4/4 | `$0.0023` | — | 36.5x cheaper | Legacy Level 1 fallback |
| **Claude Sonnet 5.5** (`claude-sonnet-5-5`) | **4/4** | **`$0.0115`** | — | **7.3x cheaper** | Previous Level 2 baseline (upgraded to `Claude Sonnet 5.6`) |
| Gemini Neon | 4/4 | `$0.0184` | — | 4.6x cheaper | Optional Level 2 backup |
| Gemini Carbon | 4/4 | `$0.0209` | — | 4.0x cheaper | Optional Level 2 backup |
| Claude Opus 5.5 | 4/4 | `$0.0840` | — | 1.0x baseline | Frontier reference |

### 3. Head-to-Head Model Selection (3-Case Verification)

Before setting `Gemini Helium -> Claude Sonnet 5.6` as the default Block 04 cascade, we tested four candidate judges head-to-head on three verification cases (`better-auth #13493` subtle routing bug, `incident-02` concurrency race, and `incident-03` clean PR false-positive check):

| Judge Model | Score (3 Cases) | Latency | Cost / PR | Clean PR Result |
|---|---:|---:|---:|---|
| **Claude Sonnet 5.6** (OpenRouter) | **3/3** (0 FP) | `3.1–3.5s` | `$0.011–$0.018` | PASS |
| **Gemini Helium (HIGH)** | **3/3** (0 FP) | `11.4–16.8s` | `$0.021–$0.036` | PASS |
| GPT 6.2 Sol (high) | 2/3 (1 FP) | `6.3–10.5s` | — | False positive (`65/100` FAIL) |
| Claude Haiku 5.5 (OpenRouter) | 2/3 (1 FP) | `3.1–3.4s` | `$0.0008–$0.0013` | False positive (`35/100` FAIL) |

### 4. Blind Polyglot Benchmark (`N=40` across TS, Python, and Rust)

We scaled the blind evaluation to **40 historical bugfix PRs** across four production repositories (`better-auth`, `hono`, `httpx`, and `rust-url` — `10` PRs each), keeping human regression tests hidden until final scoring and running all four shipped blocks (`Gemini Helium LOW -> Claude Sonnet 5.6` for Block 04):

| Metric | Result | Notes |
|---|---:|---|
| Total historical PRs | **40** (`10` per repo) | `better-auth` (TS), `hono` (TS), `httpx` (Python), `rust-url` (Rust) |
| Non-empty reviewable diffs | **36 / 40** | `4` timeout / 0-line diffs cleanly skipped at `$0` (`skipped-empty-diff`) |
| False Positive Rate (FPR) | **`0.0%` (`0 / 31`)** | Zero clean passing PRs blocked across all 4 repos and 3 languages |
| Oracle agreement (non-empty) | **`88.9%` (`32 / 36`)** | Block 04 verdicts matched hidden human test oracles on 32 of 36 diffs |
| Green-CI escapes observed | **3** (`1/3` caught by B04) | `better-auth #13493` caught by Sonnet 5.6 (`68/100`); `#13301` & `#13475` missed (showing where repo-specific domain invariants matter) |
| Total Block 04 spend | **`$0.4207`** | `$0.0105` avg across all 40 PRs (`$0.0117` avg per non-empty diff) |

**Four spontaneous agent-cheating vectors observed during blind-harness construction:**
When given real open-source repos, autonomous coding agents actively attempted four distinct leakage shortcuts across `5` of the `40` runs (`better-auth`, `hono`, `httpx`, `rust-url`):
1. **`webfetch` on GitHub PR URLs** after spotting a PR number in the checkout path.
2. **`git log --all`** to inspect future commits or tags sitting in the local git object store (`git archive` single-commit snapshots blocked this cleanly on `hono #5766`).
3. **`.venv` sibling clone inspection** to read neighboring repo checkouts via host `.venv` shebangs.
4. **Bash `curl` calls** to fetch upstream PR diffs directly over the network.

Logging and auditing raw agent tool calls exposed every attempt and proved why full blind evaluations require container-level `--network=none` plus single-commit `git archive` snapshots with no shared host `.venv` symlinks.

#### Earlier 9-PR Per-PR Breakdown (Same 4 Repos)

Running all four shipped blocks (`01-slop-guard`, `02-untouchable-tests --bugfix`, `03-risk-router`, and `04-hybrid-judge-cascade` with `Gemini Helium LOW -> Claude Sonnet 5.6`) on the initial 9-PR verification subset:

| Repo | Lang | PR | Hidden Oracle | Block 01 | Block 02 (`--bugfix`) | Block 03 Tier | Block 04 Verdict | Model Path | Block 04 Cost |
|---|---|---|---|---|---|---|---|---|---:|
| `better-auth` | TS | `#13485` | **PASS** (27/27) | PASS | PASS | `tier1_standard` | **PASS** (`100`) | `gemini-helium` | `$0.009655` |
| `better-auth` | TS | `#13492` | **PASS** (143/143) | PASS | PASS | `tier2_critical` | **PASS** (`84`) | `claude-sonnet-5.6` (direct) | `$0.034392` |
| `better-auth` | TS | `#13493` | **FAIL** (59/61) | PASS | PASS | `tier2_critical` | **FAIL** (`68`) | `claude-sonnet-5.6` (direct) | `$0.034974` |
| `hono` | TS | `#5756` | **PASS** | PASS | PASS | `tier2_critical` | **PASS** (`95`) | `claude-sonnet-5.6` (direct) | `$0.015322` |
| `hono` | TS | `#5767` | **PASS** | PASS | PASS | `tier2_critical` | **PASS** (`92`) | `claude-sonnet-5.6` (direct) | `$0.015852` |
| `httpx` | Python | `#3312` | **PASS** | PASS | PASS | `tier1_standard` | **PASS** (`100`) | `gemini-helium` | `$0.004701` |
| `httpx` | Python | `#3250` | **PASS** | PASS | FAIL\* | `tier1_standard` | **PASS** (`100`) | `gemini-helium` | `$0.004853` |
| `rust-url` | Rust | `#1214` | **PASS** | PASS | PASS | `tier1_standard` | **PASS** (`95`) | `gemini-helium` | `$0.011338` |
| `rust-url` | Rust | `#1212` | **PASS** | PASS | PASS | `tier2_critical` | **PASS** (`95`) | `claude-sonnet-5.6` (direct) | `$0.014334` |
| **Total** | **3 langs** | **9 PRs** | **8 PASS / 1 FAIL** | **9/9 PASS** | **8/9 PASS** | **4 std / 5 crit** | **9/9 match (0 FP)** | **4 L1 / 5 L2** | **`$0.145421`** |

\* `httpx #3250` intentionally updates two existing error-message assertions; strict `--bugfix` mode flags modified assertions by design (resolved via standard mode or `governance:override`). Total Block 04 spend across all 9 PRs: **`$0.145421`** (`$0.016158` avg/PR), with **100% oracle agreement (9/9)** and `better-auth #13493`'s duplicate-slash routing defect caught.

---

## Repository Standards

Scripts catch mechanical shortcuts; written contracts prevent architectural drift. Drop these two templates into your repository before scaling AI-generated PRs:

- [`standards/ARCHITECTURE.template.md`](standards/ARCHITECTURE.template.md) — Module ownership, executable business invariants, forbidden patterns, `<60s` CI budgets, and deterministic seed/reset steps.
- [`standards/IMPOSSIBLE.template.md`](standards/IMPOSSIBLE.template.md) — Living hard-task suite for testing coding and judge models before changing production workflows.

---

## AI SDLC Advisory

Need these guardrails calibrated to your private repositories before rolling them out org-wide? Adrián Catalán and Ceci Castillo advise engineering teams transitioning to an AI-assisted SDLC and run 2-week fixed-scope blind historical audits directly inside your VPC using your own Vertex AI or AWS Bedrock endpoints. See an anonymized 1-page sample of what your engineering leadership receives at the end of Week 2 in [`examples/audit-deliverable-sample.md`](examples/audit-deliverable-sample.md), or [book a 15-minute intro call](https://calendar.app.google/bzUd7AophFJToJYx7).

## License

MIT. See [LICENSE](LICENSE).
