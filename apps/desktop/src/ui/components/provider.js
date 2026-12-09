/** @fileoverview Single-source model author vs. gateway token resolver (Option B: 5 author hues). */

const AUTHOR_META = {
  anthropic: { author: 'anthropic', cssVar: '--mx-prov-anthropic', glyph: 'anthropic', label: 'Anthropic' },
  gemini: { author: 'gemini', cssVar: '--mx-prov-gemini', glyph: 'gemini', label: 'Gemini' },
  openai: { author: 'openai', cssVar: '--mx-prov-openai', glyph: 'openai', label: 'OpenAI' },
  local: { author: 'local', cssVar: '--mx-prov-local', glyph: 'local', label: 'Local' },
  open: { author: 'open', cssVar: '--mx-prov-open', glyph: 'openrouter', label: 'Open Cloud' },
  gateway: { author: 'gateway', cssVar: '--mx-ink-3', glyph: 'openrouter', label: 'OpenRouter' },
};

const OPEN_GLYPHS = [
  ['deepseek', 'deepseek', 'DeepSeek'],
  ['xai', 'xai', 'xAI'],
  ['grok', 'xai', 'xAI'],
  ['mistral', 'mistral', 'Mistral'],
  ['groq', 'groq', 'Groq'],
  ['together', 'together', 'Together'],
  ['cerebras', 'cerebras', 'Cerebras'],
];

function inferAuthorFromModel(modelId = '') {
  const m = String(modelId).toLowerCase();
  if (!m) return null;
  if (m.includes('anthropic') || m.includes('claude')) return 'anthropic';
  if (m.includes('google') || m.includes('gemini')) return 'gemini';
  if (m.includes('openai') || m.startsWith('gpt-') || /^o[134](?:-|$)/.test(m)) return 'openai';
  if (m.includes('ollama') || m.includes('qwen') || m.includes('llama') || m.includes('mistral') || m.includes('deepseek') || m.includes('grok')) {
    return m.includes(':') ? 'local' : 'open';
  }
  return 'open';
}

/**
 * Resolves a provider / model / upstreamProvider into its author color token, icon glyph, and label.
 * OpenRouter acts as a gateway: when an underlying model author is known, it inherits that author's
 * spine and sets `viaGateway: true`; for a bare OpenRouter key with no model, it returns `gateway`.
 */
export function providerToken(input) {
  const obj = typeof input === 'string' ? { provider: input } : (input || {});
  const rawProv = String(obj.upstreamProvider || obj.provider || '').toLowerCase();
  const modelId = String(obj.modelId || '');
  const viaGateway = String(obj.provider || '').toLowerCase() === 'openrouter';

  if (rawProv === 'anthropic') return { ...AUTHOR_META.anthropic, viaGateway };
  if (rawProv === 'gemini' || rawProv === 'google') return { ...AUTHOR_META.gemini, viaGateway };
  if (rawProv === 'openai') return { ...AUTHOR_META.openai, viaGateway };
  if (['ollama', 'lm-studio', 'llama-cpp', 'vllm', 'local'].includes(rawProv)) {
    return { ...AUTHOR_META.local, viaGateway };
  }

  if (viaGateway) {
    const inferred = inferAuthorFromModel(modelId);
    if (!inferred) return { ...AUTHOR_META.gateway, viaGateway: true };
    if (inferred !== 'open') return { ...AUTHOR_META[inferred], viaGateway: true };
  }

  const hay = `${rawProv} ${modelId.toLowerCase()}`;
  for (const [needle, glyph, label] of OPEN_GLYPHS) {
    if (hay.includes(needle)) return { author: 'open', cssVar: '--mx-prov-open', glyph, label, viaGateway };
  }
  if (!rawProv && !modelId) return { author: 'human', cssVar: '', glyph: 'human', label: 'Human', viaGateway: false };
  return { ...AUTHOR_META.open, viaGateway };
}
