# Block 04: Hybrid Judge Cascade (`Gemini Helium -> Claude Sonnet 5.6`)

Commercial AI code reviewers often post 30 to 40 style comments on trivial PRs and charge frontier-model rates on every run.

`judge-pr.mjs` runs a clean-context two-stage LLM judge directly against **Google Gemini** (L1) and **OpenRouter or Anthropic** (L2) with no Docker or LiteLLM required (optional `LITELLM_BASE_URL` supported):

1. **Trivial Diff Fast-Path (`$0`):** Skips LLM calls when the diff is `<40` lines, not `tier2_critical`, and touches no UI or sensitive backend paths.
2. **Level 1 Judge (`Gemini Helium`, `~$0.0080` at LOW thinking / `~$0.0161` default):** Evaluates the filtered diff in clean context with zero coding-loop history.
3. **Level 2 Senior Escalation (`Claude Sonnet 5.6`, `~$0.011–$0.018` via OpenRouter at `$2/$10` per 1M tokens):** Runs only when Level 1 returns `FAIL`, scores `<85`, or the PR is `tier2_critical` / `>150` lines / touches sensitive paths.
4. **Hard 5-Nit Cap:** Prioritizes failing checks first and caps output at 5 actionable items.
5. **Cross-Family Guard:** Warns (or fails with `--strict-cross-family`) if the coder model and judge model belong to the same model family.
6. **Fail-Closed Policy:** API errors, timeouts, missing keys, or malformed JSON always fail closed (`pass: false`, `exit 1`).

## Head-to-Head Model Selection (3-Case Verification)

We compared four candidate judges across three verification cases (`better-auth #13493` subtle routing bug, `incident-02` concurrency race, and `incident-03` clean PR false-positive test):

| Model | Accuracy (3 Cases) | Latency | Cost / PR | Notes |
|---|---:|---:|---:|---|
| **Claude Sonnet 5.6** (OpenRouter) | **3/3** (0 FP) | `3.1–3.5s` | `$0.011–$0.018` | Default L2 Senior Judge |
| **Gemini Helium (HIGH)** | **3/3** (0 FP) | `11.4–16.8s` | `$0.021–$0.036` | Default L1 family (`LOW` thinking for fast pass) |
| GPT 6.2 Sol (high) | 2/3 (1 FP) | `6.3–10.5s` | — | False positive on clean PR (`65/100` FAIL) |
| Claude Haiku 5.5 (OpenRouter) | 2/3 (1 FP) | `3.1–3.4s` | `$0.0008–$0.0013` | False positive on clean PR (`35/100` FAIL) |

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Yes (unless `--mock` or `LITELLM_BASE_URL`) | Direct Google Gemini API key for Level 1 Judge (`gemini-helium`). |
| `OPENROUTER_API_KEY` | Yes for L2 via OpenRouter (unless `ANTHROPIC_API_KEY`, `--mock`, or `LITELLM_BASE_URL`) | OpenRouter API key for Level 2 Senior Judge (`anthropic/claude-sonnet-5.6`). |
| `ANTHROPIC_API_KEY` | Optional fallback for L2 | Direct Anthropic API key when routing L2 without OpenRouter or LiteLLM. |
| `LITELLM_BASE_URL` | Optional | OpenAI-compatible LiteLLM proxy base URL (for example, `http://localhost:4000`). Reads `x-litellm-response-cost` header when available. |
| `LITELLM_API_KEY` | Optional | Bearer token for `LITELLM_BASE_URL`. |
| `JUDGE_L1_MODEL` | Optional | Override Level 1 model ID (default: `gemini-helium`). |
| `JUDGE_L2_MODEL` | Optional | Override Level 2 model ID (default: `anthropic/claude-sonnet-5.6`). |

## CLI Usage

```bash
# Offline CI dry run (zero API keys)
node blocks/04-hybrid-judge-cascade/judge-pr.mjs --diff-file pr.diff --mock

# Live run with Gemini (L1) + OpenRouter Claude Sonnet 5.6 (L2)
GEMINI_API_KEY=... OPENROUTER_API_KEY=... \
  node blocks/04-hybrid-judge-cascade/judge-pr.mjs \
    --base origin/main \
    --risk-tier tier1_standard \
    --coder-model deepseek-v4.1-flash
```

| Flag | Default | Description |
|---|---|---|
| `--base <ref>` | `origin/main` | Git base ref used to generate `git diff <base>...HEAD`. |
| `--diff-file <path>` | — | Read a unified diff from disk instead of running `git diff`. |
| `--risk-tier <tier>` | `tier1_standard` | Risk tier from Block 03 (`tier0_low`, `tier1_standard`, `tier2_critical`). |
| `--coder-model <id>` | `unknown` | Coding model ID checked by the Cross-Family Guard. |
| `--spec <text>` | `""` | Optional PR description or acceptance criteria. |
| `--strict-cross-family` | `false` | Fail the review if coder and judge share a model family. |
| `--mock` | `false` | Run deterministic offline judge simulation (no network calls). |
| `--json` | `false` | Print machine-readable JSON output to stdout. |

## Install in GitHub Actions (2 Minutes)

1. Copy `judge-pr.mjs` into `.github/scripts/judge-pr.mjs`.
2. Copy [`workflow.example.yml`](workflow.example.yml) into `.github/workflows/hybrid-judge.yml`.
3. Add `GEMINI_API_KEY` and `OPENROUTER_API_KEY` (or `ANTHROPIC_API_KEY` for direct Anthropic routing) in **Settings -> Secrets and variables -> Actions**.
