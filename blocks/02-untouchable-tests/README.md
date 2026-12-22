# Block 02: Untouchable Tests (`$0`, `<1s`)

When an AI agent struggles to fix a bug, its fastest path to a green CI check is to weaken or skip the failing test. Removing an assertion, adding `it.skip(...)`, or rewriting an existing expectation makes CI pass while leaving the production bug intact.

`check-untouchable-tests.mjs` enforces the **Untouchable Test Oracle** rule directly on `git diff` at `$0` cost.

## What It Blocks

1. **Deleted test files** (`deleted-test-file`): Rejects any PR that deletes a test file.
2. **Skipped or focused tests** (`skipped-or-focused-test`): Rejects added `.skip(...)`, `.only(...)`, `xit(...)`, `xdescribe(...)`, or `xtest(...)` calls.
3. **Net removed assertions** (`removed-assertions`): Rejects any test file where more assertions (`expect`, `assert`, `toBe`, `toEqual`, `toThrow`, etc.) are removed than added.
4. **Untouchable Test Oracle on bugfixes** (`untouchable-test-oracle`, enabled with `--bugfix`): Rejects any removed or modified non-comment code line inside existing test files. In a bugfix PR, agents may only **add** new regression tests.

## Example Failure

```diff
diff --git a/tests/auth.test.ts b/tests/auth.test.ts
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -20,3 +20,3 @@
-  expect(res.status).toBe(401);
+  expect(res.status).toBe(200);
```

Running `check-untouchable-tests.mjs --bugfix` exits with code `1`:

```text
Untouchable Tests FAILED (1 violation(s) across 1 test file(s)):
- tests/auth.test.ts [untouchable-test-oracle] Modified or removed existing test line during a bugfix (add a new regression test instead): expect(res.status).toBe(401);
```

## CLI Usage

```bash
# Standard PR check
node blocks/02-untouchable-tests/check-untouchable-tests.mjs --base origin/main

# Bugfix PR check (strict Untouchable Test Oracle mode)
node blocks/02-untouchable-tests/check-untouchable-tests.mjs --base origin/main --bugfix

# Against a saved diff file with JSON output
node blocks/02-untouchable-tests/check-untouchable-tests.mjs --diff-file pr.diff --bugfix --json
```

| Flag | Default | Description |
|---|---|---|
| `--base <ref>` | `origin/main` | Git base ref used to generate `git diff <base>...HEAD`. |
| `--diff-file <path>` | — | Read a unified diff from disk instead of running `git diff`. |
| `--bugfix` | `false` | Enforce strict Untouchable Test Oracle mode (no removed/modified lines in existing tests). |
| `--json` | `false` | Print machine-readable JSON output to stdout. |

## Install in GitHub Actions (2 Minutes)

1. Copy `check-untouchable-tests.mjs` into `.github/scripts/check-untouchable-tests.mjs`.
2. Copy [`workflow.example.yml`](workflow.example.yml) into `.github/workflows/untouchable-tests.yml`.
3. The workflow automatically enables `--bugfix` when a PR carries a `bug` or `bugfix` label or starts with `fix:`.
