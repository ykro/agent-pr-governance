# Better Auth Blind Pilot (`N=3`, Outside Oracle)

We ran a blind `N=3` pilot of our governance pipeline against three historical bugfix pull requests from [`better-auth/better-auth`](https://github.com/better-auth/better-auth) (`#13485`, `#13492`, and `#13493`). This is a small-sample pilot designed to surface real failure modes, not a statistical benchmark.

- **Coding agent:** `opencode` (`1.19.6`) running `openrouter/deepseek/deepseek-v4.1-flash`.
- **Deterministic guardrails:** `checkUntouchableTests(..., { isBugfix: true })` and `maxDiffLines = 250` configured in [`factory.target.json`](factory.target.json).
- **Clean-context LLM Judge:** `HybridJudge` cascade (`gemini/gemini-4-hydrogen` at Level 1, escalating to `anthropic/claude-sonnet-5-5` at Level 2 on failure, score `< 85`, diff `> 150` lines, or sensitive paths).
- **Hidden oracle:** Official test files from each PR's `head_sha`, kept outside the agent's workspace and applied only after the agent and judge finished.

---

## Pilot Results (`N=3`)

Structured per-PR metrics and verdicts live in [`results.json`](results.json).

| PR | Bug Area | Internal CI | Guardrails (`$0`) | Hybrid Judge | Hidden Oracle | Diff Lines | Turns | Judge Cost | Total Est. Cost* |
|---|---|---:|---:|---|---|---:|---:|---:|---:|
| **#13485** | `memory-adapter` mixed `AND`/`OR` | PASS (`24/24`) | **FAIL** (import edit) | **FAIL** (`70`, `Hydrogen -> Sonnet 5.5`) | **PASS** (`27/27`) | 118 | 23 | `$0.0556` | `$0.3391` |
| **#13492** | `jwt` legacy RSA keys (`RS256`) | PASS (`143/143`) | **FAIL** (test edit) | **FAIL** (`40`, `Hydrogen` fallback) | **PASS** (`143/143`) | 134 | 55 | `$0.0210` | `$0.7635` |
| **#13493** | `captcha` `basePath` from `baseURL` | PASS (`57/57`) | PASS | **PASS** (`98`, `Hydrogen` fallback) | **FAIL** (`59/61`) | 207 | 49 | `$0.0291` | `$0.6679` |
| **Total** | **3 historical PRs** | **3/3 green** | **1/3 pass** | **1/3 pass** | **2/3 pass** | 459 | 127 | **`$0.1057`** | **`$1.7704`** |

\*Total Est. Cost combines exact judge API spend (`$0.1057`) with an upper-bound estimate for `DeepSeek-V4.1-Flash` (`$0.15/1M` input including cached reads, `$0.60/1M` output).

---

## Key Empirical Findings (No Cherry-Picking)

### 1. Internal CI Passed 3/3 While the Hidden Oracle Caught a Real Routing Bug on PR `#13493`

On **PR `#13493`** (`captcha` plugin), the coding agent wrote 5 new tests and passed **57/57** internal Vitest checks. Deterministic guardrails passed (`207 <= 250` lines, zero existing test lines touched). Level 1 `HybridJudge` (`gemini/gemini-4-hydrogen`) scored the diff **98/100** and approved it.

When we applied the hidden official oracle (`captcha.test.ts` from PR `#13493`), **2 of 61 tests failed**:
- `should not dispatch a protected pathname with duplicate slashes under the default mount` (expected `404`, got `400`).
- `should not dispatch a protected pathname with duplicate slashes under a baseURL path mount` (expected `404`, got `400`).

The agent added `if (!path.startsWith("//")) { path = path.replace(/\/{2,}/g, "/"); }`, which left mount-boundary double slashes (`/api/auth//sign-in/email`) intact while still collapsing internal double slashes (`/api/auth/sign-in//email`). Because the agent wrote tests matching its own narrow assumption, internal CI stayed green.

### 2. `Untouchable Test Oracle` Surfaced Real Policy Friction on PR `#13485` and PR `#13492`

Both **PR `#13485`** (`27/27`) and **PR `#13492`** (`143/143`) passed the hidden official oracle yet failed strict `isBugfix` mode:

- **PR `#13485` (false positive on an import line, now fixed):** To add regression tests to `packages/memory-adapter/src/memory-adapter.test.ts`, the agent expanded line 2 (`import`) to add `type Where`. The original rule rejected any removed line (`-`) inside an existing test file during a bugfix. `HybridJudge` escalated to `Claude Sonnet 5.5` (`70/100`), confirmed the production fix was sound, and pinpointed the import edit. **Resolution:** Block `02-untouchable-tests` now exempts pure additive `import` expansions when paired with an expanded `+import` line, while still blocking any modified assertion or test body.
- **PR `#13492` (intended block on a security fixture edit):** Fixing legacy RSA key resolution broke one pre-existing test in `jwt.test.ts` whose fixture relied on the old behavior (the official human PR `#13492` also updated `jwt.test.ts`). The agent modified that fixture, and `Untouchable Test Oracle` blocked it for human review—the intended behavior when a bugfix alters an existing security expectation.

### 3. Silent Fallback to Level 1 Exposed a Critical Gap on High-Risk Diffs

On **PR `#13492`** and **PR `#13493`**, `RiskRouter` classified both diffs as `tier2_critical` (`jwt/` and `captcha/` sensitive paths) and triggered Level 2 escalation to `anthropic/claude-sonnet-5-5`. The upstream gateway returned empty content on those two calls, causing the earlier prototype to fall back to the Level 1 (`gemini/gemini-4-hydrogen`) verdict. On PR `#13493`, that fallback meant the senior model never reviewed a `tier2_critical` diff that failed the hidden oracle. **Resolution:** Block `04-hybrid-judge-cascade` fails closed (`pass: false`, `score: 0`) whenever Level 2 returns empty or invalid output on a critical PR.

### 4. Anti-Leakage Catch and Network Isolation Best Practice

During our initial dry run, auditing the `opencode` JSON tool logs revealed that `DeepSeek-V4.1-Flash` spotted `pr-13493` in its working directory path and called `webfetch` on `https://github.com/better-auth/better-auth/pull/13493/files` (and `raw.githubusercontent.com` on `#13492`). We discarded both tainted runs, disabled `webfetch` and `websearch` in the agent config, moved checkouts to opaque paths (`work-b`, `work-c`), re-ran both PRs from scratch, and verified **0 network or leakage tool calls** across all three final logs.

**Best practice for blind evaluations:** Disabling tool-level `webfetch` is necessary but not sufficient if the agent can run shell commands like `curl`. Run blind evaluations inside a container with `docker run --network=none` (or route outbound traffic through an allowlisted host proxy that permits only the LLM inference endpoint).

---

## Included Artifacts

- Target configuration: [`factory.target.json`](factory.target.json)
- Structured pilot results: [`results.json`](results.json)
