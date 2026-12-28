/** @fileoverview Model-aware thinking/reasoning level options matching gateway adapter capabilities. */
import { h } from '../core/dom.js';

const ALL_SEVEN = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']];
const ALL_SIX = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['max', 'Max']];
const ANTHROPIC_XHIGH_RE = /(?:opus-4[.-][7-9]|(?:fable|mythos|opus|sonnet|haiku)-[5-9]|claude-[5-9])/i;
const THREE_TIER_WITH_OFF = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High']];
const THREE_TIER_NO_OFF = [['auto', 'Auto'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High']];
const FOUR_TIER_XHIGH_WITH_OFF = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh']];
const FOUR_TIER_NO_OFF = [['auto', 'Auto'], ['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['max', 'Max']];
const OLLAMA_BOOL = [['auto', 'Auto'], ['off', 'Off'], ['medium', 'On']];

/** Returns `[value, label]` options supported by `(provider, modelId)`. */
export function getSupportedThinkingLevels(provider, modelId, supportsThinking = true) {
  if (supportsThinking === false) return [['off', '—']];
  const prov = String(provider || '').toLowerCase();
  const id = String(modelId || '');
  if (prov === 'anthropic') return ANTHROPIC_XHIGH_RE.test(id) ? [...ALL_SEVEN] : [...ALL_SIX];
  if (prov === 'openai') {
    if (/^gpt-[6-9]/i.test(id)) return [...ALL_SEVEN];
    return /^o[13](?:-|$)/i.test(id) ? [...THREE_TIER_NO_OFF] : [...THREE_TIER_WITH_OFF];
  }
  if (prov === 'gemini') {
    if (/gemini-helium/i.test(id)) return [...FOUR_TIER_XHIGH_WITH_OFF];
    if (/gemini-(?:[34]|helium)/i.test(id)) return [...THREE_TIER_WITH_OFF];
    if (/gemini-2\.5-pro/i.test(id)) return [...FOUR_TIER_NO_OFF];
    return [...ALL_SIX];
  }
  if (prov === 'mistral' && /mistral-5/i.test(id)) return [...ALL_SIX];
  if (prov === 'openrouter') return [...ALL_SEVEN];
  if (prov === 'ollama') return /gpt-oss/i.test(id) ? [...THREE_TIER_WITH_OFF] : [...OLLAMA_BOOL];
  return [...THREE_TIER_WITH_OFF];
}

/** Clamps a desired thinking level to the closest supported option in `opts`. */
export function clampThinkingLevel(level, opts) {
  const list = Array.isArray(opts) && opts.length ? opts : ALL_SIX;
  const vals = new Set(list.map(([v]) => v));
  if (level && vals.has(level)) return level;
  if (level === 'max') {
    if (vals.has('xhigh')) return 'xhigh';
    if (vals.has('high')) return 'high';
  }
  if (level === 'xhigh' && vals.has('high')) return 'high';
  if ((level === 'low' || level === 'high' || level === 'xhigh' || level === 'max') && vals.has('medium')) return 'medium';
  if (vals.has('auto')) return 'auto';
  return list[0]?.[0] || 'auto';
}

/** Rebuilds `<option>` elements on `selectEl` when needed and sets the clamped value. */
export function applyThinkingOptions(selectEl, opts, desiredLevel, disabled = false) {
  if (!selectEl) return clampThinkingLevel(desiredLevel, opts);
  const sig = opts.map(([v, l]) => `${v}:${l}`).join('|');
  if (selectEl.dataset?.thinkSig !== sig) {
    selectEl.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
    if (selectEl.dataset) selectEl.dataset.thinkSig = sig;
  }
  selectEl.disabled = Boolean(disabled);
  const next = clampThinkingLevel(desiredLevel, opts);
  selectEl.value = next;
  return next;
}
