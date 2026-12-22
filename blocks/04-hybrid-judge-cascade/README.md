# Block 04: Hybrid Judge Cascade (`Gemini Helium -> Claude Sonnet 5.5`)

Commercial AI code reviewers often post 30 to 40 style comments on trivial PRs and charge frontier-model rates on every run.

`judge-pr.mjs` runs a clean-context two-stage LLM judge directly against the **Gemini** and **Anthropic** APIs (no Docker, no LiteLLM required; optional `LITELLM_BASE_URL` supported):

1. **Trivial Diff Fast-Path (`$0`):** Skips LLM calls when the diff is `<40` lines, not `tier2_critical`, and touches no UI or sensitive backend paths.
2. **Level 1 Judge (`Gemini Helium`, `~$0.0080` at LOW thinking / `~$0.0161` default):** Evaluates the filtered diff in clean context with zero coding-loop history.
3. **Level 2 Senior Escalation (`Claude Sonnet 5.5`, `~$0.0115`):** Runs only when Level 1 returns `FAIL`, scores `<85`, or the PR is `tier2_critical` / `>150` lines / touches sensitive paths.
4. **Hard 5-Nit Cap:** Prioritizes failing checks first and caps output at 5 actionable items.
5. **Cross-Family Guard:** Warns (or fails with `--strict-cross-family`) if the coder model and judge model belong to the same model family.
6. **Fail-Closed Policy:** API errors, timeouts, missing keys, or malformed JSON always fail closed (`pass: false`, `exit 1`).

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Yes (unless `--mock` or `LITELLM_BASE_URL`) | Direct Google Gemini API key for Level 1 Judge (`gemini-helium`). |
| `ANTHROPIC_API_KEY` | Yes for L2 escalation (unless `--mock` or `LITELLM_BASE_URL`) | Direct Anthropic API key for Level 2 Senior Judge (`claude-sonnet-5-5`). |
| `LITELLM_BASE_URL` | Optional | OpenAI-compatible LiteLLM proxy base URL (for example, `http://localhost:4000`). Reads `x-litellm-response-cost` header when available. |
| `LITELLM_API_KEY` | Optional | Bearer token for `LITELLM_BASE_URL`. |
| `JUDGE_L1_MODEL` | Optional | Override Level 1 model ID (default: `gemini-helium`). |
| `JUDGE_L2_MODEL` | Optional | Override Level 2 model ID (default: `claude-sonnet-5-5`). |

## CLI Usage

```bash
# Offline CI dry run (zero API keys)
node blocks/04-hybrid-judge-cascade/judge-pr.mjs --diff-file pr.diff --mock

# Live run with direct Gemini + Anthropic API keys
GEMINI_API_KEY=... ANTHROPIC_API_KEY=... \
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
3. Add `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in **Settings -> Secrets and variables -> Actions**.
