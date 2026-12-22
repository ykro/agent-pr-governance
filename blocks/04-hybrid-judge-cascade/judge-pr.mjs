#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_CHECKS = 5;
const MAX_DIFF_CHARS = 12_000;
const MAX_SPEC_CHARS = 4_000;
const FETCH_TIMEOUT_MS = 45_000;
const RETRY_DELAYS_MS = [500, 1500];
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_L1_MODEL = 'gemini-helium';
const DEFAULT_L2_MODEL = 'anthropic/claude-sonnet-5.6';
const DEFAULT_OVERRIDE_LABEL = 'governance:override';

const NOISY_DIFF_FILE_PATTERN =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$|(^|\/)dist\/|\.min\.(js|css)$/i;

const SECRET_FILE_PATTERN =
  /(^|\/)(\.env[^/]*|id_rsa[^/]*|[^/]+\.(pem|key|p12))$/i;

const SECRET_VALUE_RE =
  /(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;

const UI_FILE_PATTERN =
  /(^|\/)(frontend|web|components|styles|pages)\/|\.(tsx|jsx|vue|svelte|css|scss|html)$/i;

const SENSITIVE_PATH_PATTERN =
  /(auth|payment|payments|billing|security|jwt|scim|passkey|crypto|serve-static|proxy|cors|csrf|sanitize|password|\.env)/i;

const TEST_FILE_PATTERN =
  /(^|\/)(__tests__|tests|test|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]+\.py|[^/]+_test\.py|conftest\.py|[^/]+_test\.rs)$/i;

const CORE_BACKEND_PATTERN =
  /(^|\/)src\/(server|modules|api|core)\/|\.(service|routes|controller|repository)\.[cm]?[jt]sx?$/i;

const POLYGLOT_PROD_SOURCE_PATTERN = /\.(py|rs)$/i;

export function isUiFile(filePath) {
  return UI_FILE_PATTERN.test(filePath);
}

export function isCoreBackendFile(filePath) {
  if (CORE_BACKEND_PATTERN.test(filePath)) return true;
  return POLYGLOT_PROD_SOURCE_PATTERN.test(filePath) && !TEST_FILE_PATTERN.test(filePath);
}

// Per-1M token USD pricing table for direct API cost accounting
const MODEL_PRICING_PER_1M = {
  'gemini-helium': { input: 1.5, output: 7.5 },
  'gemini-4-hydrogen': { input: 0.5, output: 1.5 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'anthropic/claude-sonnet-5.6': { input: 2.0, output: 10.0 },
  'claude-sonnet-5-6': { input: 2.0, output: 10.0 },
  'claude-sonnet-5-5': { input: 3.0, output: 15.0 },
  'claude-3-7-sonnet-latest': { input: 3.0, output: 15.0 },
};

export const JUDGE_SYSTEM_PROMPT = [
  'You are a Clean-Context LLM Code Review Judge.',
  'Evaluate ONLY the provided PR specification and filtered unified git diff.',
  '',
  '## Rubric',
  '1. Correctness & invariants: verify logic, concurrency safety, error handling, and edge cases.',
  '2. Security boundaries: reject raw SQL interpolation, missing auth/authorization checks, or secret exposure.',
  '3. Regressions & test integrity: reject weakened tests or silent failures.',
  '',
  '## Output Format',
  'Return ONLY a single valid JSON object with no markdown fences:',
  '{"pass":boolean,"score":0-100,"summary":"concise summary","checks":[{"name":"...","passed":boolean,"detail":"..."}]}',
  'Include at most 5 checks (hard cap of 5; prioritize blocking defects first).',
].join('\n');

/**
 * Detects model family for Cross-Family Guard enforcement.
 * @param {string} modelId
 */
export function detectModelFamily(modelId) {
  const normalized = (modelId ?? '').trim().toLowerCase();
  if (!normalized) return 'unknown';
  if (
    normalized.includes('anthropic') ||
    /(?:^|[/._:\s-])claude(?:$|[/._:\s-0-9])/.test(normalized)
  ) {
    return 'anthropic';
  }
  if (
    normalized.includes('gemini') ||
    normalized.includes('google/') ||
    normalized.startsWith('google-') ||
    /(?:^|[/._:\s-])(gemma|helium|neon|hydrogen|carbon)(?:$|[/._:\s-0-9])/.test(normalized)
  ) {
    return 'gemini';
  }
  if (normalized.includes('deepseek')) return 'deepseek';
  if (
    normalized.includes('openai') ||
    /(?:^|[/._:\s-])(gpt|chatgpt|o1|o3|o4)(?:$|[/._:\s-0-9])/.test(normalized)
  ) {
    return 'openai';
  }
  return 'unknown';
}

/**
 * Verifies coder and judge belong to distinct model families.
 * @param {string} coderModel
 * @param {string[]} judgeModels
 */
export function checkCrossFamily(coderModel, judgeModels) {
  const coderFamily = detectModelFamily(coderModel);
  for (const jm of judgeModels) {
    const judgeFamily = detectModelFamily(jm);
    if (
      coderFamily !== 'unknown' &&
      judgeFamily !== 'unknown' &&
      coderFamily === judgeFamily
    ) {
      return {
        compliant: false,
        coderFamily,
        judgeFamily,
        warning: `Cross-family guard warning: coder (${coderModel}, family=${coderFamily}) and judge (${jm}, family=${judgeFamily}) share the same model family.`,
      };
    }
  }
  return {
    compliant: true,
    coderFamily,
    judgeFamily: judgeModels.length > 0 ? detectModelFamily(judgeModels[0]) : 'unknown',
    warning: null,
  };
}

/**
 * Scrubs known secret token formats from text before logging or prompting.
 * @param {string} text
 */
export function redactSecrets(text) {
  if (!text || typeof text !== 'string') return text ?? '';
  return text.replace(SECRET_VALUE_RE, '[REDACTED_SECRET]');
}

function containsSecret(text) {
  if (!text || typeof text !== 'string') return false;
  SECRET_VALUE_RE.lastIndex = 0;
  return SECRET_VALUE_RE.test(text);
}

/**
 * Sanitizes upstream HTTP error bodies to prevent secret or token leakage in logs.
 * @param {string} text
 */
export function sanitizeErrorBody(text) {
  if (!text || typeof text !== 'string') return '';
  return redactSecrets(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:api_?key|key|token)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function unquoteGitPath(raw) {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\([\\"'tnr])/g, (_m, ch) => {
      if (ch === 't') return '\t';
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return s;
}

/**
 * Parses oldPath and newPath from a `diff --git` header (without the leading `diff --git `).
 * Handles git-quoted paths and spaces.
 * @param {string} header
 */
export function parseDiffHeaderPaths(header) {
  const line = (header ?? '').trim();
  const quotedMatch = line.match(/^("(?:\\.|[^"\\])*"|\S+)\s+("(?:\\.|[^"\\])*"|\S+)$/);
  if (quotedMatch) {
    const rawOld = unquoteGitPath(quotedMatch[1]);
    const rawNew = unquoteGitPath(quotedMatch[2]);
    if (rawOld.startsWith('a/') && rawNew.startsWith('b/')) {
      return { oldPath: rawOld.slice(2), newPath: rawNew.slice(2) };
    }
  }
  const unquotedMatch = line.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (unquotedMatch) {
    return { oldPath: unquotedMatch[1], newPath: unquotedMatch[2] };
  }
  const fallbackMatch = line.match(
    /(?:"a\/((?:\\.|[^"\\])*)"|a\/(.+?))\s+(?:"b\/((?:\\.|[^"\\])*)"|b\/(.+))/
  );
  if (fallbackMatch) {
    const oldRaw =
      fallbackMatch[1] !== undefined
        ? unquoteGitPath(`"${fallbackMatch[1]}"`)
        : fallbackMatch[2];
    const newRaw =
      fallbackMatch[3] !== undefined
        ? unquoteGitPath(`"${fallbackMatch[3]}"`)
        : fallbackMatch[4];
    return { oldPath: oldRaw ?? '', newPath: newRaw ?? '' };
  }
  return { oldPath: '', newPath: '' };
}

/**
 * Checks whether PR_LABELS contains the configured audited override label.
 * @param {string} prLabelsRaw
 * @param {string} overrideLabel
 */
export function hasOverrideLabel(prLabelsRaw, overrideLabel = DEFAULT_OVERRIDE_LABEL) {
  if (!prLabelsRaw || !overrideLabel) return false;
  const target = overrideLabel.trim().toLowerCase();
  if (!target) return false;

  let labels = [];
  const trimmed = prLabelsRaw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        labels = parsed.map((item) => (typeof item === 'string' ? item : item?.name ?? ''));
      }
    } catch {
      labels = trimmed.split(/[,\n]/);
    }
  } else {
    labels = trimmed.split(/[,\n]/);
  }

  return labels.some((label) => label.trim().toLowerCase() === target);
}

/**
 * Inspects and filters a unified git diff:
 * - Drops secret/key files (.env*, *.pem, *.key, *.p12, id_rsa*) and replaces them with a redacted notice.
 * - Scrubs known secret patterns from all diff chunks.
 * - Strips lockfiles, dist/, minified bundles, and binary patches.
 * @param {string} patch
 */
export function inspectAndFilterJudgeDiff(patch) {
  if (!patch || !patch.trim()) {
    return { filteredDiff: '', sections: [], secretDetections: [] };
  }

  const secretDetections = [];
  if (!patch.includes('diff --git ')) {
    const trimmed = patch.trim();
    if (containsSecret(trimmed)) {
      secretDetections.push({ type: 'secret-pattern', file: '(diff)' });
    }
    const scrubbed = redactSecrets(trimmed);
    return {
      filteredDiff: scrubbed,
      sections: [{ oldPath: '', newPath: '', text: scrubbed, isSensitive: false }],
      secretDetections,
    };
  }

  const rawSections = patch.split(/^diff --git /m).filter(Boolean);
  const keptSections = [];

  for (const section of rawSections) {
    const firstNewline = section.indexOf('\n');
    const header = firstNewline === -1 ? section : section.slice(0, firstNewline);
    const { oldPath, newPath } = parseDiffHeaderPaths(header);
    const displayPath = newPath || oldPath || '(unknown)';

    // Drop secret/key files BEFORE checking noisy patterns
    if (SECRET_FILE_PATTERN.test(oldPath) || SECRET_FILE_PATTERN.test(newPath)) {
      secretDetections.push({ type: 'secret-file', file: displayPath });
      const notice = `diff --git a/${oldPath || displayPath} b/${newPath || displayPath}\n[REDACTED: secret or key file omitted]\n`;
      keptSections.push({
        oldPath,
        newPath,
        text: notice,
        isSensitive: true,
      });
      continue;
    }

    if (NOISY_DIFF_FILE_PATTERN.test(oldPath) || NOISY_DIFF_FILE_PATTERN.test(newPath)) {
      continue;
    }
    if (/^Binary files .* differ$/m.test(section) || /^GIT binary patch$/m.test(section)) {
      continue;
    }

    if (containsSecret(section)) {
      secretDetections.push({ type: 'secret-pattern', file: displayPath });
    }

    const scrubbed = redactSecrets(`diff --git ${section}`);
    const isSensitive =
      SENSITIVE_PATH_PATTERN.test(oldPath) || SENSITIVE_PATH_PATTERN.test(newPath);
    keptSections.push({ oldPath, newPath, text: scrubbed, isSensitive });
  }

  const filteredDiff = keptSections
    .map((s) => s.text)
    .join('')
    .trim();

  return { filteredDiff, sections: keptSections, secretDetections };
}

/**
 * Strips lockfiles, dist/, minified bundles, and binary patches, and redacts secret files/tokens.
 * @param {string} patch
 */
export function filterJudgeDiff(patch) {
  return inspectAndFilterJudgeDiff(patch).filteredDiff;
}

export function parseDiffSummary(patch) {
  const files = new Set();
  let additions = 0;
  let deletions = 0;

  if (!patch || !patch.trim()) {
    return { files: [], filesChanged: 0, additions: 0, deletions: 0, totalLines: 0 };
  }

  if (patch.includes('diff --git ')) {
    const sections = patch.split(/^diff --git /m).filter(Boolean);
    for (const section of sections) {
      const lines = section.split(/\r?\n/);
      const { oldPath, newPath } = parseDiffHeaderPaths(lines[0] ?? '');
      if (oldPath) files.add(oldPath);
      if (newPath) files.add(newPath);
      let inHunk = false;
      for (const line of lines) {
        if (line.startsWith('@@ ')) {
          inHunk = true;
          continue;
        }
        if (!inHunk) continue;
        if (line.startsWith('+')) additions += 1;
        else if (line.startsWith('-')) deletions += 1;
      }
    }
  } else {
    let inHunk = false;
    for (const line of patch.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        files.add(line.slice(6).trim());
        continue;
      }
      if (line.startsWith('@@ ')) {
        inHunk = true;
        continue;
      }
      if (!inHunk && (line.startsWith('+++ ') || line.startsWith('--- '))) continue;
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }

  return {
    files: Array.from(files),
    filesChanged: files.size,
    additions,
    deletions,
    totalLines: additions + deletions,
  };
}

/**
 * Returns true only for small (<40 lines) non-critical diffs with zero UI/core/sensitive files.
 */
export function isTrivialDiff(diffSummary, riskTier = 'tier1_standard') {
  if (riskTier === 'tier2_critical') return false;
  if (diffSummary.totalLines <= 0 || diffSummary.totalLines >= 40) return false;
  if (diffSummary.files.length === 0) return false;
  if (diffSummary.files.some((f) => SENSITIVE_PATH_PATTERN.test(f))) return false;
  if (diffSummary.files.some((f) => isUiFile(f))) return false;
  if (diffSummary.files.some((f) => isCoreBackendFile(f))) return false;
  return true;
}

export function isHighRiskDiff(diffSummary) {
  const reasons = [];
  if (diffSummary.totalLines > 150) {
    reasons.push(`large diff (${diffSummary.totalLines} lines > 150)`);
  }
  const sensitive = diffSummary.files.filter((f) => SENSITIVE_PATH_PATTERN.test(f));
  if (sensitive.length > 0) {
    reasons.push(`sensitive path (${sensitive.join(', ')})`);
  }
  return { highRisk: reasons.length > 0, reasons };
}

/**
 * Extracts a JSON object from raw model text, stripping optional markdown fences.
 * @param {string} text
 */
export function parseJudgeJson(text) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Normalizes a judge response and enforces the hard 5-nit cap (failing checks first).
 */
export function normalizeVerdict(raw) {
  const rawChecks = Array.isArray(raw.checks)
    ? raw.checks
        .filter((c) => c && typeof c.name === 'string' && typeof c.passed === 'boolean')
        .map((c) => ({
          name: c.name,
          passed: c.passed,
          detail: typeof c.detail === 'string' ? c.detail : '',
        }))
    : [];

  const checks = [
    ...rawChecks.filter((c) => !c.passed),
    ...rawChecks.filter((c) => c.passed),
  ].slice(0, MAX_CHECKS);

  const pass = raw.pass === true;

  const score =
    typeof raw.score === 'number' && Number.isFinite(raw.score)
      ? Math.max(0, Math.min(100, Math.round(raw.score)))
      : pass
        ? 90
        : 35;

  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : pass
        ? 'Approved by judge.'
        : 'Rejected by judge.';

  return {
    pass,
    score,
    summary,
    checks,
  };
}

function estimateCostUsd(model, inputTokens, outputTokens) {
  const pricing = MODEL_PRICING_PER_1M[model] ?? { input: 1.0, output: 3.0 };
  const cost = (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000;
  return Number(cost.toFixed(6));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Performs fetch with AbortSignal.timeout(45_000) and 2 retries with exponential backoff
 * (500ms, 1500ms) on HTTP 429 or 5xx responses.
 */
export async function fetchWithRetry(url, init, retryDelaysMs = RETRY_DELAYS_MS) {
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : RETRY_DELAYS_MS;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const isRetryable = res.status === 429 || (res.status >= 500 && res.status < 600);
    if (!isRetryable || attempt === delays.length) {
      return res;
    }
    if (typeof res.text === 'function') {
      await res.text().catch(() => '');
    }
    await sleep(delays[attempt]);
  }
}

export async function callLiteLLM(model, userPrompt) {
  const baseUrl = process.env.LITELLM_BASE_URL.replace(/\/+$/, '');
  const apiKey = process.env.LITELLM_API_KEY || 'sk-local';
  const res = await fetchWithRetry(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: JUDGE_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`LiteLLM HTTP ${res.status}: ${sanitizeErrorBody(await res.text())}`);
  }
  const headerCost = Number.parseFloat(res.headers?.get?.('x-litellm-response-cost') || '');
  const data = await res.json();
  if (data?.error) {
    throw new Error(
      `LiteLLM error: ${sanitizeErrorBody(data.error.message || JSON.stringify(data.error))}`
    );
  }
  const content = data?.choices?.[0]?.message?.content ?? '';
  const finishReason = data?.choices?.[0]?.finish_reason ?? null;
  const inputTokens = data?.usage?.prompt_tokens ?? 0;
  const outputTokens = data?.usage?.completion_tokens ?? 0;
  const costUsd = Number.isFinite(headerCost)
    ? Number(headerCost.toFixed(6))
    : estimateCostUsd(model, inputTokens, outputTokens);
  return { model, content, finishReason, inputTokens, outputTokens, costUsd };
}

export function buildGeminiRequestBody(model, userPrompt, env = process.env) {
  const rawThinking = env.JUDGE_L1_THINKING_LEVEL;
  let thinkingLevel = '';
  if (rawThinking !== undefined) {
    const trimmed = rawThinking.trim();
    if (trimmed && trimmed.toLowerCase() !== 'default' && trimmed.toLowerCase() !== 'none') {
      thinkingLevel = trimmed.toUpperCase();
    }
  } else if (model.toLowerCase().includes('helium')) {
    thinkingLevel = 'LOW';
  }

  const generationConfig = {
    temperature: 0,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    responseMimeType: 'application/json',
  };
  if (thinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  return {
    systemInstruction: { parts: [{ text: JUDGE_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig,
  };
}

export async function callGeminiDirect(model, userPrompt) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set');
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(buildGeminiRequestBody(model, userPrompt)),
  });
  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}: ${sanitizeErrorBody(await res.text())}`);
  }
  const data = await res.json();
  const content =
    data?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  const finishReason = data?.candidates?.[0]?.finishReason ?? null;
  const inputTokens = data?.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens =
    (data?.usageMetadata?.candidatesTokenCount ?? 0) +
    (data?.usageMetadata?.thoughtsTokenCount ?? 0);
  return {
    model,
    content,
    finishReason,
    inputTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, inputTokens, outputTokens),
  };
}

export async function callOpenRouter(model, userPrompt) {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not set');
  }
  const res = await fetchWithRetry('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://github.com/ykro/agent-pr-governance',
      'X-Title': 'agent-pr-governance',
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: JUDGE_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenRouter HTTP ${res.status}: ${sanitizeErrorBody(await res.text())}`);
  }
  const data = await res.json();
  if (data?.error) {
    throw new Error(
      `OpenRouter error: ${sanitizeErrorBody(data.error.message || JSON.stringify(data.error))}`
    );
  }
  const content = data?.choices?.[0]?.message?.content ?? '';
  const finishReason = data?.choices?.[0]?.finish_reason ?? null;
  const inputTokens = data?.usage?.prompt_tokens ?? 0;
  const outputTokens = data?.usage?.completion_tokens ?? 0;
  const reportedCost = Number(data?.usage?.cost);
  const costUsd =
    Number.isFinite(reportedCost) && reportedCost > 0
      ? Number(reportedCost.toFixed(6))
      : estimateCostUsd(model, inputTokens, outputTokens);
  return { model, content, finishReason, inputTokens, outputTokens, costUsd };
}

export async function callAnthropicDirect(model, userPrompt) {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY is not set');
  }
  const apiModel = model.replace(/^anthropic\//i, '').replace(/\./g, '-');
  const res = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: apiModel,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      system: JUDGE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Anthropic API HTTP ${res.status}: ${sanitizeErrorBody(await res.text())}`);
  }
  const data = await res.json();
  const content =
    data?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? '';
  const finishReason = data?.stop_reason ?? null;
  const inputTokens = data?.usage?.input_tokens ?? 0;
  const outputTokens = data?.usage?.output_tokens ?? 0;
  return {
    model,
    content,
    finishReason,
    inputTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, inputTokens, outputTokens),
  };
}

export async function callOpenAIDirect(model, userPrompt) {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not set');
  }
  const apiModel = model.replace(/^openai\//i, '');
  const res = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: apiModel,
      temperature: 0,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: JUDGE_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI API HTTP ${res.status}: ${sanitizeErrorBody(await res.text())}`);
  }
  const data = await res.json();
  if (data?.error) {
    throw new Error(
      `OpenAI error: ${sanitizeErrorBody(data.error.message || JSON.stringify(data.error))}`
    );
  }
  const content = data?.choices?.[0]?.message?.content ?? '';
  const finishReason = data?.choices?.[0]?.finish_reason ?? null;
  const inputTokens = data?.usage?.prompt_tokens ?? 0;
  const outputTokens = data?.usage?.completion_tokens ?? 0;
  return {
    model,
    content,
    finishReason,
    inputTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, inputTokens, outputTokens),
  };
}

export async function defaultInvokeModel(stage, model, userPrompt, mockOptions) {
  if (mockOptions?.enabled) {
    return runMockJudge(stage, model, userPrompt, mockOptions);
  }
  if (process.env.LITELLM_BASE_URL) {
    return callLiteLLM(model, userPrompt);
  }
  const family = detectModelFamily(model);
  if (family === 'gemini') {
    if (process.env.GEMINI_API_KEY?.trim()) {
      return callGeminiDirect(model, userPrompt);
    }
    if (process.env.OPENROUTER_API_KEY?.trim()) {
      return callOpenRouter(model, userPrompt);
    }
    return callGeminiDirect(model, userPrompt);
  }
  if (family === 'anthropic') {
    if (process.env.OPENROUTER_API_KEY?.trim()) {
      return callOpenRouter(model, userPrompt);
    }
    return callAnthropicDirect(model, userPrompt);
  }
  if (family === 'openai') {
    if (process.env.OPENAI_API_KEY?.trim()) {
      return callOpenAIDirect(model, userPrompt);
    }
    if (process.env.OPENROUTER_API_KEY?.trim()) {
      return callOpenRouter(model, userPrompt);
    }
    throw new Error(`OPENAI_API_KEY or OPENROUTER_API_KEY is not set for model "${model}"`);
  }
  if (process.env.OPENROUTER_API_KEY?.trim()) {
    return callOpenRouter(model, userPrompt);
  }
  throw new Error(
    `No provider configured for model "${model}": set OPENROUTER_API_KEY or LITELLM_BASE_URL`
  );
}

function runMockJudge(stage, model, userPrompt, mockOptions) {
  const hasObviousDefect =
    /@ts-ignore|@ts-nocheck|eslint-disable|SELECT\b[^`]*\$\{|ORDER\s+BY\s*\$\{|it\.skip|temporary workaround/i.test(
      userPrompt
    );
  const override = stage === 'l1' ? mockOptions.l1Verdict : mockOptions.l2Verdict;

  let verdictObj;
  if (override === 'fail' || (!override && hasObviousDefect)) {
    verdictObj = {
      pass: false,
      score: 20,
      summary: `Mock ${stage.toUpperCase()} judge detected blocking defect(s) in the diff.`,
      checks: [
        {
          name: 'security-sql-injection',
          passed: false,
          detail: 'Raw template interpolation or unsafe suppression detected in added lines.',
        },
        {
          name: 'spec-compliance',
          passed: true,
          detail: 'Diff structure parsed cleanly.',
        },
      ],
    };
  } else if (override === 'low-score') {
    verdictObj = {
      pass: true,
      score: 78,
      summary: 'Mock L1 judge passed with low confidence (<85), triggering L2 escalation.',
      checks: [
        {
          name: 'edge-case-coverage',
          passed: true,
          detail: 'Needs senior verification on boundary handling.',
        },
      ],
    };
  } else {
    verdictObj = {
      pass: true,
      score: 94,
      summary: `Mock ${stage.toUpperCase()} judge approved the change with no blocking defects.`,
      checks: [
        { name: 'correctness', passed: true, detail: 'Logic matches specification.' },
        { name: 'security', passed: true, detail: 'No unsafe patterns detected.' },
      ],
    };
  }

  const inputTokens = stage === 'l1' ? 1400 : 600;
  const outputTokens = stage === 'l1' ? 900 : 650;
  return {
    model,
    content: JSON.stringify(verdictObj),
    inputTokens,
    outputTokens,
    costUsd: estimateCostUsd(model, inputTokens, outputTokens),
  };
}

/**
 * Runs the Hybrid Judge Cascade over a unified git diff.
 */
export async function evaluatePr(params) {
  const l1Model = params.l1Model || process.env.JUDGE_L1_MODEL || DEFAULT_L1_MODEL;
  const l2Model = params.l2Model || process.env.JUDGE_L2_MODEL || DEFAULT_L2_MODEL;
  const riskTier = params.riskTier || 'tier1_standard';
  const coderModel = params.coderModel || 'unknown';
  const strictCrossFamily = Boolean(params.strictCrossFamily);
  const invokeModel = params.invokeModel || defaultInvokeModel;
  const mockOptions = params.mockOptions || { enabled: false };

  const { filteredDiff, sections, secretDetections } = inspectAndFilterJudgeDiff(params.patch ?? '');
  const diffSummary = parseDiffSummary(filteredDiff);

  // 0. Deterministic secret & .env fail-closed guard (never send secrets to any LLM)
  if (secretDetections.length > 0) {
    const affectedFiles = Array.from(new Set(secretDetections.map((d) => d.file)));
    return {
      pass: false,
      score: 0,
      summary: `Judge evaluation blocked (fail-closed): secret or key material detected in ${affectedFiles.join(', ')}; redacted and never sent to an LLM.`,
      checks: [
        {
          name: 'secret-redaction',
          passed: false,
          detail: `Detected ${secretDetections.length} secret/key exposure(s) in ${affectedFiles.join(', ')}. Remove secrets and rotate credentials.`,
        },
      ],
      stage: 'blocked-secret',
      judgeModel: 'deterministic-secret-guard (blocked)',
      escalated: false,
      escalationReasons: ['secret-detected'],
      diffTruncated: false,
      crossFamily: {
        compliant: true,
        coderFamily: detectModelFamily(coderModel),
        judgeFamily: 'none',
        warning: null,
      },
      cost: { l1Usd: 0, l2Usd: 0, totalUsd: 0 },
      diffSummary,
    };
  }

  // 0b. Empty filtered diff fast path ($0)
  if (!filteredDiff || diffSummary.totalLines === 0) {
    return {
      pass: true,
      score: 95,
      summary: 'Skipped LLM Judge (filtered diff is empty after stripping lockfiles/binaries).',
      checks: [],
      stage: 'skipped-empty-filtered',
      judgeModel: 'deterministic-fast-path (skipped)',
      escalated: false,
      escalationReasons: [],
      diffTruncated: false,
      crossFamily: {
        compliant: true,
        coderFamily: detectModelFamily(coderModel),
        judgeFamily: 'none',
        warning: null,
      },
      cost: { l1Usd: 0, l2Usd: 0, totalUsd: 0 },
      diffSummary,
    };
  }

  const diffTruncated = filteredDiff.length > MAX_DIFF_CHARS;
  let orderedDiff = filteredDiff;
  if (diffTruncated && sections.length > 1) {
    const sensitiveSections = sections.filter((s) => s.isSensitive);
    const otherSections = sections.filter((s) => !s.isSensitive);
    orderedDiff = [...sensitiveSections, ...otherSections]
      .map((s) => s.text)
      .join('')
      .trim();
  }
  const promptDiff = diffTruncated ? orderedDiff.slice(0, MAX_DIFF_CHARS) : orderedDiff;

  // 1. Trivial <40-line fast path ($0) — never skip when diff is truncated
  if (!diffTruncated && isTrivialDiff(diffSummary, riskTier)) {
    return {
      pass: true,
      score: 95,
      summary: 'Skipped LLM Judge (trivial non-critical diff <40 lines).',
      checks: [],
      stage: 'skipped-trivial',
      judgeModel: 'deterministic-fast-path (skipped)',
      escalated: false,
      escalationReasons: [],
      diffTruncated: false,
      crossFamily: { compliant: true, coderFamily: detectModelFamily(coderModel), judgeFamily: 'none', warning: null },
      cost: { l1Usd: 0, l2Usd: 0, totalUsd: 0 },
      diffSummary,
    };
  }

  const boundedSpec =
    redactSecrets((params.spec?.trim() || '').slice(0, MAX_SPEC_CHARS)) ||
    '(No specification provided)';

  const promptParts = [
    '## PR Specification',
    boundedSpec,
    '',
    '## Filtered Git Diff',
  ];
  if (diffTruncated) {
    promptParts.push(
      `WARNING: diff truncated from ${filteredDiff.length} to ${MAX_DIFF_CHARS} chars (security-sensitive files prioritized first). Lines past ${MAX_DIFF_CHARS} chars were omitted; treat omitted sections as unverified.`
    );
  }
  promptParts.push('```diff', promptDiff || '(empty diff)', '```');
  const userPrompt = promptParts.join('\n');

  const buildFailClosed = (reason, stage, modelsUsed, l1Usd, l2Usd) => {
    const crossFamily = checkCrossFamily(coderModel, modelsUsed);
    return {
      pass: false,
      score: 0,
      summary: `Judge evaluation failed (fail-closed): ${reason}`,
      checks: [{ name: 'judge_api', passed: false, detail: reason }],
      stage,
      judgeModel: modelsUsed.join(' -> ') || l1Model,
      escalated: modelsUsed.length > 1 || stage.startsWith('l2-'),
      escalationReasons: [reason],
      diffTruncated,
      crossFamily,
      cost: {
        l1Usd,
        l2Usd,
        totalUsd: Number((l1Usd + l2Usd).toFixed(6)),
      },
      diffSummary,
    };
  };

  // 2. Direct L2 escalation for tier2_critical or truncated diffs (>12,000 chars)
  if (riskTier === 'tier2_critical' || diffTruncated) {
    const directReasons = [];
    if (riskTier === 'tier2_critical') {
      directReasons.push('riskTier=tier2_critical');
    }
    if (diffTruncated) {
      directReasons.push(`diff truncated (${filteredDiff.length} > ${MAX_DIFF_CHARS} chars)`);
    }
    const routeLabel =
      riskTier === 'tier2_critical' && !diffTruncated
        ? 'tier2_critical'
        : directReasons.join('; ');
    try {
      const l2Res = await invokeModel('l2', l2Model, userPrompt, mockOptions);
      const parsed = parseJudgeJson(l2Res.content);
      if (!parsed) {
        const suffix = l2Res.finishReason ? ` (finish_reason=${l2Res.finishReason})` : '';
        return buildFailClosed(
          `Senior Judge (${l2Model}) returned invalid JSON${suffix}`,
          'l2-direct-error',
          [l2Model],
          0,
          l2Res.costUsd
        );
      }
      const normalized = normalizeVerdict(parsed);
      const crossFamily = checkCrossFamily(coderModel, [l2Res.model]);
      const pass = normalized.pass && (!strictCrossFamily || crossFamily.compliant);
      return {
        pass,
        score: normalized.score,
        summary: `[${routeLabel} routed directly to ${l2Res.model}] ${normalized.summary}`,
        checks: normalized.checks,
        stage: 'l2-direct',
        judgeModel: `${l2Res.model} (direct-senior)`,
        escalated: true,
        escalationReasons: directReasons,
        diffTruncated,
        crossFamily,
        cost: { l1Usd: 0, l2Usd: l2Res.costUsd, totalUsd: l2Res.costUsd },
        diffSummary,
      };
    } catch (err) {
      return buildFailClosed(err.message || String(err), 'l2-direct-error', [l2Model], 0, 0);
    }
  }

  // 3. Level 1 Judge (Gemini Helium)
  let l1Res;
  try {
    l1Res = await invokeModel('l1', l1Model, userPrompt, mockOptions);
  } catch (err) {
    return buildFailClosed(err.message || String(err), 'l1-error', [l1Model], 0, 0);
  }

  const l1Parsed = parseJudgeJson(l1Res.content);
  if (!l1Parsed) {
    const suffix = l1Res.finishReason ? ` (finish_reason=${l1Res.finishReason})` : '';
    return buildFailClosed(
      `Level 1 Judge (${l1Model}) returned invalid JSON${suffix}`,
      'l1-error',
      [l1Model],
      l1Res.costUsd,
      0
    );
  }
  const l1Verdict = normalizeVerdict(l1Parsed);

  // 4. Determine whether to escalate to Level 2 (Claude Sonnet 5.6)
  const escalationReasons = [];
  if (!l1Verdict.pass) {
    escalationReasons.push('Level 1 returned FAIL');
  } else if (l1Verdict.score < 85) {
    escalationReasons.push(`Level 1 score ${l1Verdict.score} < 85`);
  }
  if (diffTruncated) {
    escalationReasons.push(`diff truncated (${filteredDiff.length} > ${MAX_DIFF_CHARS} chars)`);
  }
  const riskCheck = isHighRiskDiff(diffSummary);
  if (riskCheck.highRisk) {
    escalationReasons.push(...riskCheck.reasons);
  }

  if (escalationReasons.length > 0 && l2Model !== l1Model) {
    let l2Res;
    try {
      l2Res = await invokeModel('l2', l2Model, userPrompt, mockOptions);
    } catch (err) {
      return buildFailClosed(
        `Level 2 escalation failed: ${err.message || String(err)}`,
        'l2-escalation-error',
        [l1Res.model, l2Model],
        l1Res.costUsd,
        0
      );
    }

    const l2Parsed = parseJudgeJson(l2Res.content);
    if (!l2Parsed) {
      const suffix = l2Res.finishReason ? ` (finish_reason=${l2Res.finishReason})` : '';
      return buildFailClosed(
        `Level 2 Judge (${l2Model}) returned invalid JSON${suffix}`,
        'l2-escalation-error',
        [l1Res.model, l2Res.model],
        l1Res.costUsd,
        l2Res.costUsd
      );
    }

    const l2Verdict = normalizeVerdict(l2Parsed);
    const crossFamily = checkCrossFamily(coderModel, [l2Res.model, l1Res.model]);
    const totalUsd = Number((l1Res.costUsd + l2Res.costUsd).toFixed(6));
    const pass = l2Verdict.pass && (!strictCrossFamily || crossFamily.compliant);

    return {
      pass,
      score: l2Verdict.score,
      summary: `[Escalated ${l1Res.model} -> ${l2Res.model} (${escalationReasons.join('; ')})] ${l2Verdict.summary}`,
      checks: l2Verdict.checks.length > 0 ? l2Verdict.checks : l1Verdict.checks,
      stage: 'l2-escalated',
      judgeModel: `${l1Res.model} -> ${l2Res.model}`,
      escalated: true,
      escalationReasons,
      diffTruncated,
      crossFamily,
      cost: { l1Usd: l1Res.costUsd, l2Usd: l2Res.costUsd, totalUsd },
      diffSummary,
    };
  }

  const crossFamily = checkCrossFamily(coderModel, [l1Res.model]);
  const pass = l1Verdict.pass && (!strictCrossFamily || crossFamily.compliant);

  return {
    pass,
    score: l1Verdict.score,
    summary: l1Verdict.summary,
    checks: l1Verdict.checks,
    stage: 'l1-only',
    judgeModel: l1Res.model,
    escalated: false,
    escalationReasons: [],
    diffTruncated,
    crossFamily,
    cost: { l1Usd: l1Res.costUsd, l2Usd: 0, totalUsd: l1Res.costUsd },
    diffSummary,
  };
}

function parseArgs(argv) {
  const args = {
    base: process.env.BASE_REF || 'origin/main',
    diffFile: null,
    riskTier: process.env.RISK_TIER || 'tier1_standard',
    coderModel: process.env.CODER_MODEL || 'unknown',
    spec: process.env.PR_SPEC || '',
    strictCrossFamily: false,
    warnOnly: process.env.WARN_ONLY === 'true',
    overrideLabel: process.env.GOVERNANCE_OVERRIDE_LABEL || DEFAULT_OVERRIDE_LABEL,
    prLabels: process.env.PR_LABELS || '',
    mock: false,
    mockL1Verdict: null,
    mockL2Verdict: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--base' && argv[i + 1]) args.base = argv[++i];
    else if (token === '--diff-file' && argv[i + 1]) args.diffFile = argv[++i];
    else if ((token === '--risk-tier' || token === '--tier') && argv[i + 1]) args.riskTier = argv[++i];
    else if (token === '--coder-model' && argv[i + 1]) args.coderModel = argv[++i];
    else if (token === '--spec' && argv[i + 1]) args.spec = argv[++i];
    else if (token === '--spec-file' && argv[i + 1]) {
      args.spec = fs.readFileSync(path.resolve(argv[++i]), 'utf8');
    }
    else if (token === '--strict-cross-family') args.strictCrossFamily = true;
    else if (token === '--warn-only') args.warnOnly = true;
    else if (token === '--override-label' && argv[i + 1]) args.overrideLabel = argv[++i];
    else if (token === '--mock') args.mock = true;
    else if (token === '--mock-l1-verdict' && argv[i + 1]) args.mockL1Verdict = argv[++i];
    else if (token === '--mock-l2-verdict' && argv[i + 1]) args.mockL2Verdict = argv[++i];
    else if (token === '--json') args.json = true;
  }

  return args;
}

function readDiff(args) {
  if (args.diffFile) {
    return fs.readFileSync(path.resolve(args.diffFile), 'utf8');
  }
  try {
    return execFileSync('git', ['diff', '--unified=3', `${args.base}...HEAD`], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return execFileSync('git', ['diff', '--unified=3', args.base], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  }
}

function formatSummaryMarkdown(result) {
  const status = result.pass
    ? 'PASS'
    : result.overridden
      ? 'OVERRIDDEN'
      : result.warnOnly
        ? 'WARN-ONLY'
        : 'FAIL';
  const lines = [
    `### Hybrid Judge Cascade: ${status} (${result.score}/100)`,
    '',
    `- Model path: \`${result.judgeModel}\` (\`${result.stage}\`)`,
    `- Cost: \`$${result.cost.totalUsd.toFixed(6)}\` (L1: \`$${result.cost.l1Usd.toFixed(6)}\`, L2: \`$${result.cost.l2Usd.toFixed(6)}\`)`,
    `- Cross-Family Guard: \`${result.crossFamily.compliant ? 'COMPLIANT' : 'WARNING'}\``,
    `- Summary: ${result.summary}`,
  ];
  if (result.overridden) {
    lines.push(`- Audited override: \`${result.overrideLabel}\``);
  }
  if (result.warnOnly && !result.pass) {
    lines.push('- Rollout mode: `--warn-only` (exit 0)');
  }
  if (result.diffTruncated) {
    lines.push(`- Truncation: \`true\` (diff exceeded ${MAX_DIFF_CHARS} chars; Senior Judge escalation enforced)`);
  }
  if (result.crossFamily.warning) {
    lines.push(`- Warning: ${result.crossFamily.warning}`);
  }
  if (result.checks.length > 0) {
    lines.push('', `#### Findings (max ${MAX_CHECKS})`, '');
    for (const c of result.checks) {
      lines.push(`- [${c.passed ? 'PASS' : 'FAIL'}] **${c.name}**: ${c.detail}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const patch = readDiff(args);
  const rawResult = await evaluatePr({
    patch,
    riskTier: args.riskTier,
    coderModel: args.coderModel,
    spec: args.spec,
    strictCrossFamily: args.strictCrossFamily,
    mockOptions: {
      enabled: args.mock,
      l1Verdict: args.mockL1Verdict,
      l2Verdict: args.mockL2Verdict,
    },
  });

  const overridden = !rawResult.pass && hasOverrideLabel(args.prLabels, args.overrideLabel);
  const result = {
    ...rawResult,
    warnOnly: args.warnOnly,
    overridden,
    overrideLabel: overridden ? args.overrideLabel : null,
  };

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(result), 'utf8');
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const status = result.pass
      ? 'PASS'
      : result.overridden
        ? 'OVERRIDDEN'
        : result.warnOnly
          ? 'WARN-ONLY'
          : 'FAIL';
    console.log(
      `Hybrid Judge ${status} (${result.score}/100) | model=${result.judgeModel} | cost=$${result.cost.totalUsd.toFixed(6)}`
    );
    console.log(`Summary: ${result.summary}`);
    if (result.overridden) {
      console.warn(
        `AUDIT OVERRIDE: Bypassing Hybrid Judge failure due to label "${result.overrideLabel}".`
      );
    } else if (result.warnOnly && !result.pass) {
      console.warn('WARN-ONLY: Exited 0 despite Hybrid Judge failure.');
    }
    if (result.diffTruncated) {
      console.warn(
        `Truncation: diff exceeded ${MAX_DIFF_CHARS} chars; Senior Judge escalation enforced.`
      );
    }
    if (result.crossFamily.warning) {
      console.warn(result.crossFamily.warning);
    }
    for (const c of result.checks) {
      console.log(`- [${c.passed ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
    }
  }

  if (result.pass || result.overridden || result.warnOnly) {
    process.exit(0);
  }
  process.exit(1);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
