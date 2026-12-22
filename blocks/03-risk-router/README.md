# Block 03: Risk Router (`$0`, `<1s`)

When every PR receives the same review weight, senior engineers waste hours approving typo fixes while authentication and billing changes get rubber-stamped.

`route-pr-risk.mjs` classifies every PR into one of three risk tiers (`tier0_low`, `tier1_standard`, or `tier2_critical`), sets the required human reviewer count (`1` or `2`), writes a GitHub Step Summary, and keeps auto-merge disabled across every tier.

## Risk Tiers

| Tier | Trigger | Required Reviewers | Auto-Merge |
|---|---|---:|---|
| `tier0_low` | Docs, README, Markdown, or test-only changes touching zero core logic | `1` | Disabled |
| `tier1_standard` | Normal feature or bugfix within `<=150` changed lines and no critical paths | `1` | Disabled |
| `tier2_critical` | Matches a critical path (`auth/`, `payment/`, `billing/`, `security/`, `jwt/`, `crypto/`, `.env`), high-risk keywords, or exceeds `150` changed lines | `2` | Disabled |

## Optional `.governance/risk-rules.json`

Create `.governance/risk-rules.json` in your repository root to customize critical and standard paths:

```json
{
  "tier2Critical": [
    "**/auth/**",
    "**/jwt/**",
    "**/billing/**",
    "**/payments/**",
    "**/crypto/**"
  ],
  "tier1Standard": [
    "src/**",
    "packages/**"
  ],
  "maxStandardDiffLines": 150,
  "highRiskKeywords": [
    "auth",
    "security",
    "payment",
    "migration",
    "concurrency",
    "token"
  ]
}
```

## CLI Usage

```bash
# Classify against origin/main
node blocks/03-risk-router/route-pr-risk.mjs --base origin/main --title "Fix JWT rotation"

# Classify a saved diff file and print JSON
node blocks/03-risk-router/route-pr-risk.mjs --diff-file pr.diff --json

# Fail CI (exit 1) when tier2_critical is detected
node blocks/03-risk-router/route-pr-risk.mjs --diff-file pr.diff --fail-on-critical
```

| Flag | Default | Description |
|---|---|---|
| `--base <ref>` | `origin/main` | Git base ref used to generate `git diff <base>...HEAD`. |
| `--diff-file <path>` | — | Read a unified diff from disk instead of running `git diff`. |
| `--title <text>` | `""` | Pull request title inspected for high-risk keywords. |
| `--body <text>` | `""` | Pull request body inspected for high-risk keywords. |
| `--config <path>` | `.governance/risk-rules.json` | Optional custom risk rules JSON file. |
| `--fail-on-critical` | `false` | Exit with code `1` when the PR is classified as `tier2_critical`. |
| `--json` | `false` | Print machine-readable JSON output to stdout. |

## Install in GitHub Actions (2 Minutes)

1. Copy `route-pr-risk.mjs` into `.github/scripts/route-pr-risk.mjs`.
2. Copy [`workflow.example.yml`](workflow.example.yml) into `.github/workflows/risk-router.yml`.
3. Optional: commit `.governance/risk-rules.json` with your team's critical paths.
