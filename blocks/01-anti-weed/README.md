# Block 01: Anti-Weed Guardrails (`$0`, `<2s`)

AI coding agents routinely silence errors instead of fixing them. They drop `@ts-ignore` above type mismatches, interpolate untrusted variables directly into SQL strings, leave excuse comments (`temporary workaround`), and turn 30-line bugfixes into 400-line refactors.

`check-guardrails.mjs` inspects the unified `git diff` deterministically in under 2 seconds with zero external dependencies and zero LLM calls.

## What It Blocks

1. **Type and lint suppressions** (`no-suppression`): `@ts-ignore`, `@ts-nocheck`, `eslint-disable` on any added line.
2. **LLM excuse comments** (`no-excuse-comment`): `keep for backwards compatibility`, `temporary workaround`, `TODO: fix properly`.
3. **Raw SQL template interpolation** (`no-raw-sql-interpolation`): `${...}` inside `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `WHERE`, or `ORDER BY` clauses.
4. **Oversized diffs** (`max-diff-lines`): Total changed lines (`additions + deletions`, excluding lockfiles and `dist/`) above `--max-diff-lines` (default `250`).

## Example Failure

```diff
diff --git a/src/auth/users.ts b/src/auth/users.ts
--- a/src/auth/users.ts
+++ b/src/auth/users.ts
@@ -10,2 +10,5 @@
+  // temporary workaround
+  // @ts-ignore
+  return db.query(`SELECT * FROM users WHERE email = '${email}' ORDER BY ${sort}`);
```

Running `check-guardrails.mjs` exits with code `1`:

```text
Anti-Weed Guardrails FAILED (3 violation(s), 3 changed lines / limit 250)
- src/auth/users.ts [no-excuse-comment]: Disallowed LLM excuse comment: // temporary workaround
- src/auth/users.ts [no-suppression]: Disallowed type or lint suppression directive: // @ts-ignore
- src/auth/users.ts [no-raw-sql-interpolation]: Raw template interpolation inside SQL query: return db.query(`SELECT * FROM users WHERE email = '${email}' ORDER BY ${sort}`);
```

## CLI Usage

```bash
# Against git base branch
node blocks/01-anti-weed/check-guardrails.mjs --base origin/main --max-diff-lines 250

# Against a saved diff file with JSON output
node blocks/01-anti-weed/check-guardrails.mjs --diff-file pr.diff --json
```

| Flag | Default | Description |
|---|---|---|
| `--base <ref>` | `origin/main` | Git base ref used to generate `git diff <base>...HEAD`. |
| `--diff-file <path>` | — | Read a unified diff from disk instead of running `git diff`. |
| `--max-diff-lines <n>` | `250` | Maximum allowed non-noisy changed lines (`additions + deletions`). |
| `--json` | `false` | Print machine-readable JSON output to stdout. |

## Install in GitHub Actions (2 Minutes)

1. Copy `check-guardrails.mjs` into `.github/scripts/check-guardrails.mjs`.
2. Copy [`workflow.example.yml`](workflow.example.yml) into `.github/workflows/anti-weed.yml`.
3. Mark the `anti-weed` check as required in your branch protection rules.
