/** @fileoverview Converts verbose provider HTTP/JSON API errors into concise, user-friendly messages. */

/** Optional provider/model context used to enrich formatted error summaries. */
export interface FormatApiErrorContext {
  provider?: string;
  modelId?: string;
}

/** Returns `true` when an error indicates an invalid, expired, or revoked API key (HTTP 401/403). */
export function isAuthGatewayError(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (status === 401 || status === 403) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\bHTTP\s*(?:401|403)\b|invalid.?api.?key|api.?key.*expired|unauthorized|authentication.?failed/i.test(msg);
}

/** Concise 1-line error summary with optional raw detail payload. */
export interface FormattedApiError {
  summary: string;
  detail?: string;
}

const PROVIDER_NAMES: Record<string, string> = {
  gemini: 'Gemini', groq: 'Groq', openai: 'OpenAI', anthropic: 'Anthropic',
  openrouter: 'OpenRouter', deepseek: 'DeepSeek', xai: 'xAI', mistral: 'Mistral',
  together: 'Together', cerebras: 'Cerebras', ollama: 'Ollama', 'lm-studio': 'LM Studio',
  'llama-cpp': 'llama.cpp', vllm: 'vLLM',
};

function fmtProvider(raw?: string, fallback?: string): string {
  const k = String(raw || fallback || '').trim().toLowerCase();
  return PROVIDER_NAMES[k] || (k ? k[0]!.toUpperCase() + k.slice(1) : 'Model API');
}

function fmtRetry(text: string): string {
  const m = text.match(/(?:try again|retry)\s+in\s+(\d+h)?(\d+m)?(\d+(?:\.\d+)?)(ms|s)/i);
  if (!m) return '';
  if (m[4]!.toLowerCase() === 'ms') {
    return Number(m[3]) < 1000 ? ' Retry in <1s.' : ` Retry in ~${Math.ceil(Number(m[3]) / 1000)}s.`;
  }
  const parts = [m[1], m[2], !m[1] && !m[2] ? `${Math.ceil(Number(m[3]))}s` : ''].filter(Boolean);
  return parts.length ? ` Retry in ~${parts.join(' ')}.` : '';
}

function extractJsonMessage(body: string): { msg: string; code: string } {
  const s = body.indexOf('{'), e = body.lastIndexOf('}');
  if (s < 0 || e <= s) return { msg: body.trim(), code: '' };
  try {
    const parsed = JSON.parse(body.slice(s, e + 1)) as Record<string, unknown>;
    const errObj = parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : parsed;
    const msg = typeof errObj?.message === 'string' ? errObj.message : typeof parsed?.message === 'string' ? parsed.message : '';
    const code = [errObj?.status, errObj?.code, errObj?.type].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join(' ').trim();
    return { msg: msg.trim(), code: code.trim() };
  } catch {
    return { msg: body.trim(), code: '' };
  }
}

function cleanSnippet(text: string, maxLen = 140): string {
  const line = String(text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().split(/\r?\n/)[0] || '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
}

/** Formats a raw provider error string into a concise 1-line `summary` and optional `detail`. */
export function formatApiError(rawError: unknown, ctx: FormatApiErrorContext = {}): FormattedApiError {
  const raw = String(rawError ?? 'Unknown error').trim();
  const http = raw.match(/^([a-z0-9-]+)\s+HTTP\s+(\d{3})\s*:\s*([\s\S]*)$/i);
  const prov = fmtProvider(http?.[1], ctx.provider);
  const status = http ? Number(http[2]) : 0;
  const body = http ? http[3]! : raw;
  const { msg, code } = extractJsonMessage(body);
  const text = msg || body;
  const modelTag = ctx.modelId ? ` for ${ctx.modelId}` : '';
  const retry = fmtRetry(text);
  let summary = '';

  if (status === 413 || /request too large|payload too large|entity too large|context.?length|maximum context/i.test(text)) {
    const lim = text.match(/Limit\s+(\d+(?:,\d{3})*)/i)?.[1], req = text.match(/Requested\s+(\d+(?:,\d{3})*)/i)?.[1];
    const why = lim && req ? `Sent ${req} tokens, exceeding the ${lim} TPM limit.` : lim ? `Exceeded the ${lim} token limit.` : 'Combined chat history and rules exceeded the model token limit.';
    summary = `${prov} request too large${modelTag} (HTTP ${status || 413}) — ${why} Start a new chat or switch models.`;
  } else if (status === 429 || /RESOURCE_EXHAUSTED|rate.?limit/i.test(`${code} ${text}`)) {
    if (/limit:\s*0\b/i.test(text) && /free.?tier/i.test(text)) {
      summary = `${prov} quota unavailable${modelTag} (HTTP 429) — Free Tier has no quota for this model. Switch models or check billing.`;
    } else if (/quota|RESOURCE_EXHAUSTED/i.test(`${code} ${text}`)) {
      summary = `${prov} quota exceeded${modelTag} (HTTP 429) — Check your plan/billing or switch models.${retry}`;
    } else {
      summary = `${prov} rate limit reached${modelTag} (HTTP 429) — Too many requests or tokens per minute.${retry}`;
    }
  } else if (status === 503 || /UNAVAILABLE|high demand|overloaded/i.test(`${code} ${text}`)) {
    summary = `${prov} is temporarily overloaded (HTTP ${status || 503}) — Try again shortly or switch models.`;
  } else if (status === 401 || status === 403 || /invalid.?api.?key|unauthorized|forbidden/i.test(text)) {
    summary = `${prov} authentication failed (HTTP ${status || 401}) — Key may be invalid, expired, or revoked. Check your API key in Keys (Ctrl+7).`;
  } else if (status === 404) {
    summary = `${prov} model or endpoint not found (HTTP 404) — Check if ${ctx.modelId || 'this model'} is available.`;
  } else if (status === 400 || status === 422) {
    const clean = cleanSnippet(text) || 'Invalid request parameters.';
    summary = `${prov} rejected the request (HTTP ${status}) — ${clean}`;
  } else if (/timed?\s*out|timeout|ETIMEDOUT/i.test(raw)) {
    summary = `${prov} request timed out — Try again or switch models.`;
  } else if (status >= 500) {
    summary = `${prov} service error (HTTP ${status}) — Upstream service is temporarily unavailable. Try again shortly.`;
  } else {
    summary = cleanSnippet(text, 160) || 'Turn failed due to an unexpected error.';
  }

  const hasExtra = raw.includes('\n') || raw.includes('{') || raw.length > summary.length + 20;
  return hasExtra ? { summary, detail: raw } : { summary };
}
