/** @fileoverview Per-conversation unsent composer draft store (localStorage + in-memory attachments). */

const PREFIX = 'matrix:composer-draft:';
const memAttachments = new Map();

/** Loads a saved unsent draft for `draftKey`, or `null` if none exists. */
export function loadHarnessDraft(draftKey) {
  if (!draftKey) return null;
  let stored = null;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`${PREFIX}${draftKey}`) : null;
    if (raw) stored = JSON.parse(raw);
  } catch { /* ignore storage errors */ }
  const attachments = memAttachments.get(draftKey) || [];
  if (!stored && !attachments.length) return null;
  return {
    prompt: typeof stored?.prompt === 'string' ? stored.prompt : '',
    thinkingLevel: typeof stored?.thinkingLevel === 'string' ? stored.thinkingLevel : 'auto',
    confidencePct: typeof stored?.confidencePct === 'string' ? stored.confidencePct : '',
    attachments: [...attachments],
  };
}

/** Saves an unsent draft for `draftKey`; removes it if empty. */
export function saveHarnessDraft(draftKey, draft) {
  if (!draftKey || !draft) return;
  const prompt = String(draft.prompt || '');
  const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  if (attachments.length) memAttachments.set(draftKey, [...attachments]);
  else memAttachments.delete(draftKey);
  try {
    if (typeof localStorage === 'undefined') return;
    if (!prompt && !attachments.length && !draft.confidencePct) {
      localStorage.removeItem(`${PREFIX}${draftKey}`);
      return;
    }
    localStorage.setItem(`${PREFIX}${draftKey}`, JSON.stringify({
      prompt,
      thinkingLevel: draft.thinkingLevel || 'auto',
      confidencePct: String(draft.confidencePct || ''),
    }));
  } catch { /* ignore storage errors */ }
}

/** Clears any saved unsent draft for `draftKey`. */
export function clearHarnessDraft(draftKey) {
  if (!draftKey) return;
  memAttachments.delete(draftKey);
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(`${PREFIX}${draftKey}`); } catch { /* ignore */ }
}

const LAST_MODEL_KEY = 'matrix:last-model-selection';

/** Loads the last selected chat model and thinking level from `localStorage`. */
export function loadLastModelSelection() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LAST_MODEL_KEY) : null;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

/** Persists the active chat model and thinking level to `localStorage`. */
export function saveLastModelSelection(state) {
  if (!state) return;
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LAST_MODEL_KEY, JSON.stringify({
      provider: state.activeProvider || 'gemini',
      modelId: state.activeModelId || 'gemini-2.5-pro',
      activeModel: state.activeModel || state.activeModelId || 'Gemini 2.5 Pro',
      thinkingLevel: state.thinkingLevel || 'auto',
    }));
  } catch { /* ignore storage errors */ }
}
