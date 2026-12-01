/** @fileoverview Unified provider-grouped Model `<select>` picker with `Custom model ID...` fallback. */
import { addOpts, mk, PROVIDERS } from './dag-workbench-drawer.js';

const DEFAULT_MODELS = {
  gemini: 'gemini-2.5-pro', anthropic: 'claude-sonnet-4-5', openai: 'gpt-4.1', openrouter: 'anthropic/claude-sonnet-4',
  groq: 'llama-3.3-70b-versatile', deepseek: 'deepseek-chat', xai: 'grok-3', mistral: 'codestral-latest',
  together: 'Qwen/Qwen2.5-Coder-32B-Instruct', cerebras: 'llama-3.3-70b', ollama: 'qwen2.5-coder:14b',
};
const field = (label, ctrl) => { const w = mk('div'); w.append(mk('label', 'field-label', label), ctrl); return w; };

/** Builds a unified provider-grouped Model selector defaulting to the active topbar model. */
export function buildUnifiedModelPicker(ctx) {
  const wrap = mk('div', 'view-stack', null, { gap: '8px' });
  const modelSel = mk('select', 'select');
  const customRow = mk('div', 'form-grid', null, { display: 'none' });
  const defProv = PROVIDERS.includes(ctx?.state?.activeProvider)
    ? ctx.state.activeProvider
    : (PROVIDERS.includes(ctx?.state?.settings?.defaultRoles?.planner?.provider) ? ctx.state.settings.defaultRoles.planner.provider : 'gemini');
  const provSel = addOpts(mk('select', 'select'), PROVIDERS.map((p) => [p, p]));
  provSel.value = defProv;
  const customIn = mk('input', 'input mono', null, null, { type: 'text', placeholder: 'e.g. gemini-2.5-pro', value: ctx?.state?.activeModelId || DEFAULT_MODELS[defProv] || '' });
  customRow.append(field('Custom Provider', provSel), field('Custom Model ID', customIn));

  const populate = (rawList) => {
    const list = (Array.isArray(rawList) ? rawList : []).filter((m) => m?.provider && m?.modelId && !m.hidden);
    const byProv = new Map();
    for (const m of list) {
      if (!byProv.has(m.provider)) byProv.set(m.provider, []);
      byProv.get(m.provider).push(m);
    }
    const curKey = ctx?.state?.activeProvider && ctx?.state?.activeModelId ? `${ctx.state.activeProvider}::${ctx.state.activeModelId}` : '';
    modelSel.replaceChildren();
    let matchedCur = false;
    for (const [prov, items] of byProv.entries()) {
      const grp = mk('optgroup', null, null, null, { label: prov.toUpperCase() });
      for (const m of items) {
        const key = `${m.provider}::${m.modelId}`;
        if (key === curKey) matchedCur = true;
        grp.append(mk('option', null, m.displayName || m.modelId, null, { value: key }));
      }
      modelSel.append(grp);
    }
    if (!byProv.size) {
      const grp = mk('optgroup', null, null, null, { label: defProv.toUpperCase() });
      const fallbackId = ctx?.state?.activeModelId || DEFAULT_MODELS[defProv] || 'gemini-2.5-pro';
      grp.append(mk('option', null, fallbackId, null, { value: `${defProv}::${fallbackId}` }));
      modelSel.append(grp);
    }
    const custGrp = mk('optgroup', null, null, null, { label: 'CUSTOM' });
    custGrp.append(mk('option', null, 'Custom model ID...', null, { value: '__custom__' }));
    modelSel.append(custGrp);
    if (matchedCur) modelSel.value = curKey;
    customRow.style.display = modelSel.value === '__custom__' ? '' : 'none';
  };

  modelSel.addEventListener('change', () => {
    const isCustom = modelSel.value === '__custom__';
    customRow.style.display = isCustom ? '' : 'none';
    if (isCustom) customIn.focus();
  });
  provSel.addEventListener('change', () => { if (!customIn.value.trim()) customIn.value = DEFAULT_MODELS[provSel.value] || ''; });
  populate(ctx?.state?.availableModels);
  if (!ctx?.state?.availableModels?.length && ctx?.invokeIpc) {
    void ctx.invokeIpc('vault:listAvailableModels').then((res) => {
      const incoming = Array.isArray(res?.models) ? res.models : Array.isArray(res) ? res : [];
      if (incoming.length && modelSel.isConnected) { if (ctx?.state) ctx.state.availableModels = incoming; populate(incoming); }
    }).catch(() => {});
  }
  wrap.append(field('Model', modelSel), customRow);
  const getSelection = () => {
    if (modelSel.value === '__custom__') return { provider: provSel.value, modelId: customIn.value.trim() || DEFAULT_MODELS[provSel.value] || 'gemini-2.5-pro' };
    const [provider, ...rest] = String(modelSel.value || '').split('::');
    return { provider: provider || defProv, modelId: rest.join('::') || DEFAULT_MODELS[defProv] || 'gemini-2.5-pro' };
  };
  return { el: wrap, getSelection };
}
