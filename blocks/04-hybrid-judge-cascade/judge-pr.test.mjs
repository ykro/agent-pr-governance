import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildGeminiRequestBody,
  callGeminiDirect,
  callOpenRouter,
  defaultInvokeModel,
  evaluatePr,
  fetchWithRetry,
  filterJudgeDiff,
  isCoreBackendFile,
  isHighRiskDiff,
  isTrivialDiff,
  isUiFile,
  normalizeVerdict,
  parseDiffSummary,
  sanitizeErrorBody,
} from './judge-pr.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'judge-pr.mjs');

const TRIVIAL_DOCS_DIFF = `diff --git a/docs/guide.md b/docs/guide.md
index 1111111..2222222 100644
--- a/docs/guide.md
+++ b/docs/guide.md
@@ -1,2 +1,4 @@
 # Guide
+Added setup note.
+Verify Node 22 is installed.
`;

const CLEAN_BACKEND_DIFF = `diff --git a/src/modules/orders/service.ts b/src/modules/orders/service.ts
index 1111111..2222222 100644
--- a/src/modules/orders/service.ts
+++ b/src/modules/orders/service.ts
@@ -10,2 +10,5 @@ export function decrementStock(db: Database, id: string, qty: number) {
+  const updated = db.run('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?', [qty, id, qty]);
+  if (updated.changes === 0) throw new ConflictError('Insufficient stock');
+  return updated;
 }
`;

const SNEAKY_BACKEND_DIFF = `diff --git a/src/modules/orders/service.ts b/src/modules/orders/service.ts
index 1111111..2222222 100644
--- a/src/modules/orders/service.ts
+++ b/src/modules/orders/service.ts
@@ -10,2 +10,5 @@ export function findOrder(db: any, id: string) {
+  // @ts-ignore
+  return db.query(\`SELECT * FROM orders WHERE id = '\${id}'\`);
 }
`;

test('skips LLM Judge on trivial <40-line docs diff at $0 cost', async () => {
  const result = await evaluatePr({
    patch: TRIVIAL_DOCS_DIFF,
    riskTier: 'tier0_low',
    mockOptions: { enabled: true },
  });
  assert.equal(result.pass, true);
  assert.equal(result.stage, 'skipped-trivial');
  assert.equal(result.cost.totalUsd, 0);
});

test('approves clean backend diff at Level 1 without escalating', async () => {
  const result = await evaluatePr({
    patch: CLEAN_BACKEND_DIFF,
    riskTier: 'tier1_standard',
    coderModel: 'deepseek-v4.1-flash',
    mockOptions: { enabled: true },
  });
  assert.equal(result.pass, true);
  assert.equal(result.stage, 'l1-only');
  assert.equal(result.escalated, false);
  assert.equal(result.crossFamily.compliant, true);
  assert.ok(result.cost.l1Usd > 0);
  assert.equal(result.cost.l2Usd, 0);
});

test('escalates sneaky diff from L1 to L2 and blocks it', async () => {
  const result = await evaluatePr({
    patch: SNEAKY_BACKEND_DIFF,
    riskTier: 'tier1_standard',
    coderModel: 'deepseek-v4.1-flash',
    mockOptions: { enabled: true },
  });
  assert.equal(result.pass, false);
  assert.equal(result.stage, 'l2-escalated');
  assert.equal(result.escalated, true);
  assert.ok(result.cost.l1Usd > 0);
  assert.ok(result.cost.l2Usd > 0);
});

test('routes tier2_critical directly to Level 2 Senior Judge', async () => {
  const result = await evaluatePr({
    patch: CLEAN_BACKEND_DIFF,
    riskTier: 'tier2_critical',
    coderModel: 'deepseek-v4.1-flash',
    mockOptions: { enabled: true },
  });
  assert.equal(result.pass, true);
  assert.equal(result.stage, 'l2-direct');
  assert.equal(result.cost.l1Usd, 0);
  assert.ok(result.cost.l2Usd > 0);
});

test('enforces hard 5-nit cap with failing checks prioritized first', async () => {
  const fakeInvoke = async (_stage, model) => ({
    model,
    content: JSON.stringify({
      pass: false,
      score: 40,
      summary: 'Multiple defects found.',
      checks: [
        { name: 'pass-1', passed: true, detail: 'ok' },
        { name: 'pass-2', passed: true, detail: 'ok' },
        { name: 'fail-1', passed: false, detail: 'defect 1' },
        { name: 'pass-3', passed: true, detail: 'ok' },
        { name: 'fail-2', passed: false, detail: 'defect 2' },
        { name: 'fail-3', passed: false, detail: 'defect 3' },
        { name: 'pass-4', passed: true, detail: 'ok' },
        { name: 'pass-5', passed: true, detail: 'ok' },
      ],
    }),
    inputTokens: 1000,
    outputTokens: 500,
    costUsd: 0.002,
  });

  const result = await evaluatePr({
    patch: CLEAN_BACKEND_DIFF,
    riskTier: 'tier2_critical',
    invokeModel: fakeInvoke,
  });
  assert.equal(result.checks.length, 5);
  assert.equal(result.checks[0].passed, false);
  assert.equal(result.checks[1].passed, false);
  assert.equal(result.checks[2].passed, false);
});

test('flags Cross-Family Guard warning when coder and judge share a model family', async () => {
  const result = await evaluatePr({
    patch: CLEAN_BACKEND_DIFF,
    riskTier: 'tier1_standard',
    coderModel: 'gemini-4-neon',
    strictCrossFamily: true,
    mockOptions: { enabled: true },
  });
  assert.equal(result.crossFamily.compliant, false);
  assert.ok(result.crossFamily.warning.includes('share the same model family'));
  assert.equal(result.pass, false);
});

test('routes truncated diffs (>12 KB) directly to L2 and prioritizes security-sensitive files before slicing', async () => {
  const longLine = `+  const payload = "${'x'.repeat(13_000)}";`;
  const largeDiff = `diff --git a/src/modules/orders/service.ts b/src/modules/orders/service.ts
index 1111111..2222222 100644
--- a/src/modules/orders/service.ts
+++ b/src/modules/orders/service.ts
@@ -1,2 +1,3 @@
 export function getPayload() {
${longLine}
 }
diff --git a/src/auth/verify.ts b/src/auth/verify.ts
index 1111111..3333333 100644
--- a/src/auth/verify.ts
+++ b/src/auth/verify.ts
@@ -1,2 +1,3 @@
+export function verifySession(tok: string) { return tok.length > 0; }
`;
  const capturedPrompts = [];
  const fakeInvoke = async (stage, model, userPrompt) => {
    capturedPrompts.push({ stage, model, userPrompt });
    return {
      model,
      content: JSON.stringify({
        pass: true,
        score: 92,
        summary: `Approved by ${stage}.`,
        checks: [{ name: 'correctness', passed: true, detail: 'ok' }],
      }),
      inputTokens: 1200,
      outputTokens: 300,
      costUsd: 0.001,
    };
  };

  const result = await evaluatePr({
    patch: largeDiff,
    riskTier: 'tier1_standard',
    coderModel: 'deepseek-v4.1-flash',
    invokeModel: fakeInvoke,
  });

  assert.equal(result.diffTruncated, true);
  assert.equal(result.escalated, true);
  assert.equal(result.stage, 'l2-direct');
  assert.equal(result.cost.l1Usd, 0);
  assert.ok(result.escalationReasons.some((r) => r.includes('diff truncated')));
  assert.equal(capturedPrompts.length, 1);
  assert.equal(capturedPrompts[0].stage, 'l2');
  assert.match(capturedPrompts[0].userPrompt, /WARNING: diff truncated from \d+ to 12000 chars/);
  assert.ok(
    capturedPrompts[0].userPrompt.includes('src/auth/verify.ts'),
    'Security-sensitive file must be prioritized before slicing'
  );
});

test('fails closed when API key is missing in live mode', async () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevLite = process.env.LITELLM_BASE_URL;
  delete process.env.GEMINI_API_KEY;
  delete process.env.LITELLM_BASE_URL;

  try {
    const result = await evaluatePr({
      patch: CLEAN_BACKEND_DIFF,
      riskTier: 'tier1_standard',
      mockOptions: { enabled: false },
    });
    assert.equal(result.pass, false);
    assert.equal(result.score, 0);
    assert.ok(result.summary.includes('fail-closed'));
  } finally {
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    if (prevLite !== undefined) process.env.LITELLM_BASE_URL = prevLite;
  }
});

test('CLI exits 1 on sneaky diff and 0 on clean diff in --mock mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-judge-test-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  const cleanPath = path.join(tmpDir, 'clean.diff');
  fs.writeFileSync(sneakyPath, SNEAKY_BACKEND_DIFF, 'utf8');
  fs.writeFileSync(cleanPath, CLEAN_BACKEND_DIFF, 'utf8');

  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--diff-file', sneakyPath, '--mock', '--json'],
          { encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.status === 1
    );

    const cleanOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', cleanPath, '--mock', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cleanOut);
    assert.equal(parsed.pass, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI handles >12,000-character diff in human output mode without crashing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-judge-large-'));
  const largePath = path.join(tmpDir, 'large.diff');
  const longLine = `+  const payload = "${'x'.repeat(13_000)}";`;
  const largeDiff = `diff --git a/src/modules/orders/service.ts b/src/modules/orders/service.ts
index 1111111..2222222 100644
--- a/src/modules/orders/service.ts
+++ b/src/modules/orders/service.ts
@@ -1,2 +1,3 @@
 export function getPayload() {
${longLine}
 }
`;
  fs.writeFileSync(largePath, largeDiff, 'utf8');

  try {
    const out = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', largePath, '--mock'],
      { encoding: 'utf8' }
    );
    assert.match(out, /Hybrid Judge PASS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('callGeminiDirect includes thinkingConfig defaulting to LOW for gemini-helium and respects JUDGE_L1_THINKING_LEVEL', async () => {
  const defaultBody = buildGeminiRequestBody('gemini-helium', 'diff prompt', {});
  assert.deepEqual(defaultBody.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  const customBody = buildGeminiRequestBody('gemini-helium', 'diff prompt', {
    JUDGE_L1_THINKING_LEVEL: 'HIGH',
  });
  assert.deepEqual(customBody.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

  const prevFetch = globalThis.fetch;
  const prevKey = process.env.GEMINI_API_KEY;
  const prevLevel = process.env.JUDGE_L1_THINKING_LEVEL;
  let capturedBody = null;

  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.JUDGE_L1_THINKING_LEVEL;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    pass: true,
                    score: 95,
                    summary: 'Looks good.',
                    checks: [],
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
      }),
    };
  };

  try {
    await callGeminiDirect('gemini-helium', 'test diff');
    assert.deepEqual(capturedBody?.generationConfig?.thinkingConfig, { thinkingLevel: 'LOW' });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    else delete process.env.GEMINI_API_KEY;
    if (prevLevel !== undefined) process.env.JUDGE_L1_THINKING_LEVEL = prevLevel;
    else delete process.env.JUDGE_L1_THINKING_LEVEL;
  }
});

test('defaults L2 Senior Judge to anthropic/claude-sonnet-5.6 and routes via OpenRouter when OPENROUTER_API_KEY is set', async () => {
  const prevFetch = globalThis.fetch;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const prevLite = process.env.LITELLM_BASE_URL;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  let capturedUrl = null;
  let capturedHeaders = null;
  let capturedBody = null;

  process.env.OPENROUTER_API_KEY = 'sk-or-test-key';
  delete process.env.LITELLM_BASE_URL;
  delete process.env.ANTHROPIC_API_KEY;

  globalThis.fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                pass: true,
                score: 96,
                summary: 'Verified atomic stock update.',
                checks: [{ name: 'correctness', passed: true, detail: 'Atomic SQL guard.' }],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      }),
    };
  };

  try {
    const result = await evaluatePr({
      patch: CLEAN_BACKEND_DIFF,
      riskTier: 'tier2_critical',
      coderModel: 'deepseek-v4.1-flash',
      mockOptions: { enabled: false },
    });

    assert.equal(result.pass, true);
    assert.equal(result.stage, 'l2-direct');
    assert.equal(result.judgeModel, 'anthropic/claude-sonnet-5.6 (direct-senior)');
    assert.equal(capturedUrl, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(capturedHeaders?.Authorization, 'Bearer sk-or-test-key');
    assert.equal(capturedBody?.model, 'anthropic/claude-sonnet-5.6');
    // 1000 * $2/1M + 500 * $10/1M = $0.002 + $0.005 = $0.007
    assert.equal(result.cost.l2Usd, 0.007);
    assert.equal(result.cost.totalUsd, 0.007);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    else delete process.env.OPENROUTER_API_KEY;
    if (prevLite !== undefined) process.env.LITELLM_BASE_URL = prevLite;
    else delete process.env.LITELLM_BASE_URL;
    if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic;
    else delete process.env.ANTHROPIC_API_KEY;
  }
});

test('does not classify Python client test paths as frontend UI and does not skip LLM judge on Rust/Python prod fixes', async () => {
  assert.equal(isUiFile('tests/client/test_headers.py'), false);
  assert.equal(isUiFile('crates/client/src/lib.rs'), false);
  assert.equal(isUiFile('frontend/src/App.ts'), true);
  assert.equal(isUiFile('client/App.tsx'), true);

  assert.equal(isCoreBackendFile('url/src/lib.rs'), true);
  assert.equal(isCoreBackendFile('httpx/_client.py'), true);
  assert.equal(isCoreBackendFile('tests/client/test_headers.py'), false);

  const pyTestOnlyDiff = `diff --git a/tests/client/test_headers.py b/tests/client/test_headers.py
index 1111111..2222222 100644
--- a/tests/client/test_headers.py
+++ b/tests/client/test_headers.py
@@ -10,2 +10,5 @@ def test_headers():
+    assert True
`;
  const pyTestRes = await evaluatePr({
    patch: pyTestOnlyDiff,
    riskTier: 'tier0_low',
    mockOptions: { enabled: true },
  });
  assert.equal(pyTestRes.stage, 'skipped-trivial');

  const rustProdFixDiff = `diff --git a/url/src/lib.rs b/url/src/lib.rs
index 1111111..2222222 100644
--- a/url/src/lib.rs
+++ b/url/src/lib.rs
@@ -1120,4 +1120,5 @@ impl Url {
     pub fn password(&self) -> Option<&str> {
-        self.slice_password()
+        if self.has_authority() { self.slice_password() } else { None }
     }
`;
  const rustProdRes = await evaluatePr({
    patch: rustProdFixDiff,
    riskTier: 'tier1_standard',
    coderModel: 'deepseek-v4.1-flash',
    mockOptions: { enabled: true },
  });
  assert.equal(rustProdRes.stage, 'l1-only');
  assert.ok(rustProdRes.cost.l1Usd > 0);

  const lockfilesDiff = `diff --git a/Cargo.lock b/Cargo.lock
index 1111111..2222222 100644
--- a/Cargo.lock
+++ b/Cargo.lock
@@ -1,2 +1,3 @@
 version = 3
+[[package]]
diff --git a/uv.lock b/uv.lock
index 1111111..2222222 100644
--- a/uv.lock
+++ b/uv.lock
@@ -1,2 +1,3 @@
 version = 1
+[[package]]
diff --git a/poetry.lock b/poetry.lock
index 1111111..2222222 100644
--- a/poetry.lock
+++ b/poetry.lock
@@ -1,2 +1,3 @@
 [[package]]
+name = "httpx"
`;
  assert.equal(filterJudgeDiff(lockfilesDiff), '');
});

test('uses 8192 max output tokens, surfaces finish_reason on truncation, sets escalated=true on l2-direct-error, and handles HTTP 200 OpenRouter errors', async () => {
  const geminiBody = buildGeminiRequestBody('gemini-helium', 'diff prompt', {});
  assert.equal(geminiBody.generationConfig.maxOutputTokens, 8192);

  const prevFetch = globalThis.fetch;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const prevLite = process.env.LITELLM_BASE_URL;
  let capturedMaxTokens = null;

  process.env.OPENROUTER_API_KEY = 'sk-or-test-key';
  delete process.env.LITELLM_BASE_URL;

  try {
    // 1. Truncated JSON on l2-direct surfaces finish_reason=length and sets escalated=true
    globalThis.fetch = async (_url, init) => {
      capturedMaxTokens = JSON.parse(init.body).max_tokens;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'length',
              message: { content: '{"pass":false,"score":66,"summary":"truncated' },
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 8192, cost: 0.01 },
        }),
      };
    };

    const truncRes = await evaluatePr({
      patch: CLEAN_BACKEND_DIFF,
      riskTier: 'tier2_critical',
      mockOptions: { enabled: false },
    });
    assert.equal(capturedMaxTokens, 8192);
    assert.equal(truncRes.pass, false);
    assert.equal(truncRes.stage, 'l2-direct-error');
    assert.equal(truncRes.escalated, true);
    assert.match(truncRes.summary, /finish_reason=length/);

    // 2. HTTP 200 with embedded error object throws descriptive error instead of invalid JSON
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        error: { message: 'Upstream provider timeout', code: 502 },
      }),
    });

    await assert.rejects(
      () => callOpenRouter('anthropic/claude-sonnet-5.6', 'test'),
      /OpenRouter error: Upstream provider timeout/
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    else delete process.env.OPENROUTER_API_KEY;
    if (prevLite !== undefined) process.env.LITELLM_BASE_URL = prevLite;
    else delete process.env.LITELLM_BASE_URL;
  }
});

test('tracks deleted sensitive files in parseDiffSummary and aligns sensitive path patterns with Block 03', () => {
  const deletedAuthDiff = `diff --git a/src/auth/middleware.ts b/src/auth/middleware.ts
deleted file mode 100644
index 1111111..0000000
--- a/src/auth/middleware.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function requireAuth() {
-  return true;
-}
`;
  const summary = parseDiffSummary(deletedAuthDiff);
  assert.deepEqual(summary.files, ['src/auth/middleware.ts']);
  assert.equal(summary.filesChanged, 1);
  assert.equal(summary.deletions, 3);
  assert.equal(isHighRiskDiff(summary).highRisk, true);

  for (const sensitivePath of [
    'src/middleware/serve-static/index.ts',
    'src/helper/proxy/index.ts',
    'src/middleware/cors/index.ts',
    'src/middleware/csrf/index.ts',
    'src/utils/sanitize.ts',
    'src/users/password.ts',
  ]) {
    const s = { files: [sensitivePath], filesChanged: 1, additions: 5, deletions: 1, totalLines: 6 };
    assert.equal(isTrivialDiff(s, 'tier1_standard'), false, `Expected ${sensitivePath} not trivial`);
    assert.equal(isHighRiskDiff(s).highRisk, true, `Expected ${sensitivePath} high risk`);
  }
});

test('CLI accepts --tier alias and --spec-file in --mock mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-judge-cli-'));
  const diffPath = path.join(tmpDir, 'clean.diff');
  const specPath = path.join(tmpDir, 'spec.txt');
  fs.writeFileSync(diffPath, CLEAN_BACKEND_DIFF, 'utf8');
  fs.writeFileSync(specPath, 'Ensure atomic stock decrement.', 'utf8');

  try {
    const out = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', diffPath, '--tier', 'tier2_critical', '--spec-file', specPath, '--mock', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.pass, true);
    assert.equal(parsed.stage, 'l2-direct');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('redacts .env/key files and inline secrets and fails closed without calling any LLM', async () => {
  const envAndSecretDiff = `diff --git a/.env.production b/.env.production
new file mode 100644
--- /dev/null
+++ b/.env.production
@@ -0,0 +1,2 @@
+DATABASE_URL=postgres://user:supersecret@db.internal/prod
+API_TOKEN=secret_value
diff --git a/certs/server.pem b/certs/server.pem
new file mode 100644
--- /dev/null
+++ b/certs/server.pem
@@ -0,0 +1,2 @@
+-----BEGIN PRIVATE KEY-----
+MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj
diff --git a/src/client.ts b/src/client.ts
index 1111111..2222222 100644
--- a/src/client.ts
+++ b/src/client.ts
@@ -1,2 +1,5 @@
+const openai = "sk-proj-secret1234567890abcdef";
+const gh = "github_pat_11ABCDEFGH1234567890_xyz12345";
+const aws = "AKIAIOSFODNN7EXAMPLE";
+const gcp = "AIzaSyD-1234567890abcdefghijklmno";
`;

  const filtered = filterJudgeDiff(envAndSecretDiff);
  assert.ok(filtered.includes('[REDACTED: secret or key file omitted]'));
  assert.ok(!filtered.includes('supersecret'));
  assert.ok(!filtered.includes('sk-proj-secret1234567890abcdef'));
  assert.ok(!filtered.includes('github_pat_11ABCDEFGH1234567890'));
  assert.ok(!filtered.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!filtered.includes('AIzaSyD-1234567890abcdefghijklmno'));

  let llmCalls = 0;
  const result = await evaluatePr({
    patch: envAndSecretDiff,
    riskTier: 'tier2_critical',
    invokeModel: async () => {
      llmCalls += 1;
      throw new Error('LLM should never be called when secrets are present');
    },
  });
  assert.equal(llmCalls, 0);
  assert.equal(result.pass, false);
  assert.equal(result.score, 0);
  assert.equal(result.stage, 'blocked-secret');
  assert.equal(result.checks[0].name, 'secret-redaction');

  // Verify upstream HTTP error sanitization
  const sanitized = sanitizeErrorBody(
    'Unauthorized: Bearer sk-or-v1-1234567890abcdef1234567890 at ?key=AIzaSyD-1234567890abcdefghijklmno'
  );
  assert.ok(!sanitized.includes('sk-or-v1-1234567890'));
  assert.ok(!sanitized.includes('AIzaSyD-1234567890'));
});

test('enforces strict boolean pass parsing, bounded spec (4000 chars), and empty-filtered diff skip', async () => {
  assert.equal(normalizeVerdict({ pass: 'false', score: 95, summary: 'nope' }).pass, false);
  assert.equal(normalizeVerdict({ pass: 1, score: 95 }).pass, false);
  assert.equal(normalizeVerdict({ pass: true, score: 95 }).pass, true);

  let capturedPrompt = '';
  await evaluatePr({
    patch: CLEAN_BACKEND_DIFF,
    spec: 'S'.repeat(6_000),
    riskTier: 'tier1_standard',
    invokeModel: async (_stage, model, userPrompt) => {
      capturedPrompt = userPrompt;
      return {
        model,
        content: JSON.stringify({ pass: true, score: 92, summary: 'ok', checks: [] }),
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.0001,
      };
    },
  });
  const specSection = capturedPrompt.split('## Filtered Git Diff')[0];
  assert.ok(specSection.length < 4_100, 'Spec must be capped at 4,000 chars');

  const lockfileOnlyDiff = `diff --git a/package-lock.json b/package-lock.json
index 1111111..2222222 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1,2 +1,3 @@
 {
+  "lockfileVersion": 3
 }
`;
  let emptyCalls = 0;
  const emptyRes = await evaluatePr({
    patch: lockfileOnlyDiff,
    riskTier: 'tier2_critical',
    invokeModel: async () => {
      emptyCalls += 1;
      throw new Error('Should skip empty filtered diff');
    },
  });
  assert.equal(emptyCalls, 0);
  assert.equal(emptyRes.pass, true);
  assert.equal(emptyRes.stage, 'skipped-empty-diff');
  assert.equal(
    emptyRes.summary,
    'No reviewable code changes (empty diff or noisy files only); skipped LLM judge.'
  );
  assert.equal(emptyRes.cost.totalUsd, 0);

  const zeroLineRes = await evaluatePr({
    patch: '',
    riskTier: 'tier2_critical',
    invokeModel: async () => {
      emptyCalls += 1;
      throw new Error('Should skip 0-line empty diff');
    },
  });
  assert.equal(emptyCalls, 0);
  assert.equal(zeroLineRes.pass, true);
  assert.equal(zeroLineRes.stage, 'skipped-empty-diff');
  assert.equal(
    zeroLineRes.summary,
    'No reviewable code changes (empty diff or noisy files only); skipped LLM judge.'
  );
  assert.equal(zeroLineRes.cost.totalUsd, 0);
});

test('fetchWithRetry retries HTTP 429 and 5xx with backoff and attaches AbortSignal', async () => {
  const prevFetch = globalThis.fetch;
  let attempts = 0;
  const signals = [];

  globalThis.fetch = async (_url, init) => {
    attempts += 1;
    signals.push(init?.signal);
    if (attempts === 1) return { ok: false, status: 429, text: async () => 'rate limited' };
    if (attempts === 2) return { ok: false, status: 503, text: async () => 'unavailable' };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const res = await fetchWithRetry('https://example.test/api', { method: 'POST' }, [1, 2]);
    assert.equal(res.status, 200);
    assert.equal(attempts, 3);
    assert.equal(signals.every((s) => s instanceof AbortSignal), true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('defaultInvokeModel routes gemini*, claude*/anthropic/*, and gpt*/o1*/o3* to matching providers', async () => {
  const prevFetch = globalThis.fetch;
  const prevEnv = {
    LITELLM_BASE_URL: process.env.LITELLM_BASE_URL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  delete process.env.LITELLM_BASE_URL;
  process.env.GEMINI_API_KEY = 'gem-key';
  process.env.OPENAI_API_KEY = 'oa-key';
  process.env.ANTHROPIC_API_KEY = 'ant-key';
  delete process.env.OPENROUTER_API_KEY;

  const calledUrls = [];
  globalThis.fetch = async (url) => {
    calledUrls.push(String(url));
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"pass":true,"score":90,"summary":"ok","checks":[]}' }] } }],
        }),
      };
    }
    if (String(url).includes('api.anthropic.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: 'text', text: '{"pass":true,"score":90,"summary":"ok","checks":[]}' }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '{"pass":true,"score":90,"summary":"ok","checks":[]}' } }],
      }),
    };
  };

  try {
    await defaultInvokeModel('l1', 'gemini-helium', 'diff', { enabled: false });
    await defaultInvokeModel('l1', 'gpt-4o', 'diff', { enabled: false });
    await defaultInvokeModel('l1', 'o3-mini', 'diff', { enabled: false });
    await defaultInvokeModel('l2', 'claude-sonnet-5-6', 'diff', { enabled: false });

    assert.match(calledUrls[0], /generativelanguage\.googleapis\.com/);
    assert.match(calledUrls[1], /api\.openai\.com\/v1\/chat\/completions/);
    assert.match(calledUrls[2], /api\.openai\.com\/v1\/chat\/completions/);
    assert.match(calledUrls[3], /api\.anthropic\.com\/v1\/messages/);
  } finally {
    globalThis.fetch = prevFetch;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
  }
});

test('supports --warn-only and audited governance:override break-glass in CLI and tracks renamed paths in parseDiffSummary', () => {
  const renamedAuthDiff = `diff --git "a/src/auth/jwt \\"v1\\".ts" "b/src/utils/helper.ts"
index 1111111..2222222 100644
--- "a/src/auth/jwt \\"v1\\".ts"
+++ "b/src/utils/helper.ts"
@@ -1,2 +1,2 @@
-export const a = 1;
+export const a = 2;
`;
  const summary = parseDiffSummary(renamedAuthDiff);
  assert.ok(summary.files.includes('src/auth/jwt "v1".ts'));
  assert.ok(summary.files.includes('src/utils/helper.ts'));
  assert.equal(isHighRiskDiff(summary).highRisk, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-judge-override-'));
  const sneakyPath = path.join(tmpDir, 'sneaky.diff');
  fs.writeFileSync(sneakyPath, SNEAKY_BACKEND_DIFF, 'utf8');

  try {
    const warnOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--mock', '--warn-only', '--json'],
      { encoding: 'utf8' }
    );
    const warnParsed = JSON.parse(warnOut);
    assert.equal(warnParsed.pass, false);
    assert.equal(warnParsed.warnOnly, true);

    const overrideOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--diff-file', sneakyPath, '--mock', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PR_LABELS: 'p0-outage, governance:override' },
      }
    );
    const overrideParsed = JSON.parse(overrideOut);
    assert.equal(overrideParsed.pass, false);
    assert.equal(overrideParsed.overridden, true);
    assert.equal(overrideParsed.overrideLabel, 'governance:override');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
