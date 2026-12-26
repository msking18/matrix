/** @fileoverview Compact composer context window pill with expandable token breakdown & `/compact` trigger (MX-115). */
import { h } from '../core/dom.js';
import { mxButton } from '../core/mx-primitives.js';

const CHARS_PER_TOKEN = 3.6;
const SYSTEM_TOOL_RESERVE = 1_500;
const THINKING_RESERVE = { off: 0, auto: 4_096, low: 2_048, medium: 8_192, high: 24_576, max: 32_768 };

const fmtK = (n) => {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 2))}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(Math.max(0, Math.round(n)));
};

function computeUiBudget(info) {
  const rawCtx = Number(info.contextWindow) > 0 ? Number(info.contextWindow) : 128_000;
  const outRes = Math.min(Math.floor(rawCtx * 0.25), Math.max(1_024, Number(info.maxOutputTokens) || 16_384));
  const thinkRes = Math.min(Math.floor(rawCtx * 0.25), THINKING_RESERVE[info.thinkingLevel || 'auto'] ?? 4_096);
  const cliff = Number(info.pricingCliffTokens) > 0 ? Number(info.pricingCliffTokens) : null;
  const capMode = info.contextWindowCapMode || 'auto';
  const customCap = Math.max(16_000, Number(info.contextWindowCapTokens) || 200_000);
  const modelUsable = Math.max(4_096, rawCtx - outRes - thinkRes);
  const sweetSpot = capMode === 'full'
    ? null
    : capMode === 'custom'
      ? customCap
      : (cliff ? Math.floor(cliff * 0.9) : (rawCtx > 256_000 ? 200_000 : null));
  const globalCeiling = sweetSpot ? Math.min(modelUsable, sweetSpot) : modelUsable;
  const modelKey = info.provider && info.modelId ? `${info.provider}::${info.modelId}` : '';
  const rawModelCap = modelKey && Number(info.modelContextCaps?.[modelKey]) > 0 ? Math.round(Number(info.modelContextCaps[modelKey])) : null;
  const eff = rawModelCap ? Math.max(16_000, Math.min(globalCeiling, rawModelCap)) : globalCeiling;
  const capReason = rawModelCap && rawModelCap < globalCeiling
    ? 'model'
    : capMode === 'full'
      ? 'full'
      : capMode === 'custom'
        ? (customCap > modelUsable ? 'clamped' : 'custom')
        : (sweetSpot && globalCeiling === sweetSpot ? 'auto' : null);
  const sysTok = Number(info.systemToolTokens) > 0 ? Math.round(Number(info.systemToolTokens)) : SYSTEM_TOOL_RESERVE;
  const historyTok = Math.ceil((Number(info.historyChars) || 0) / CHARS_PER_TOKEN);
  const draftTok = Math.ceil((Number(info.draftChars) || 0) / CHARS_PER_TOKEN);
  const actualPromptTok = Number(info.actualPromptTokens) > 0 ? Math.round(Number(info.actualPromptTokens)) : 0;
  const isActual = actualPromptTok > 0;
  const usedTok = isActual ? (actualPromptTok + draftTok) : (sysTok + historyTok + draftTok);
  const pct = Math.min(100, Math.round((usedTok / Math.max(1, eff)) * 100));
  const compactPct = Math.max(50, Math.min(95, Math.round(Number(info.autoCompactTriggerPct) || 78)));
  const triggerTok = Math.floor(eff * (compactPct / 100));
  return { rawCtx, modelUsable, globalCeiling, modelKey, rawModelCap, eff, outRes, thinkRes, cliff, sweetSpot, capMode, capReason, customCap, sysTok, historyTok, draftTok, actualPromptTok, isActual, usedTok, pct, compactPct, triggerTok };
}

/** Creates the composer context pill (`Ctx 12k / 180k`) and its expandable breakdown popover. */
export function createComposerContextPill({ onCompact, onChangeCapMode, showCompact = true } = {}) {
  const wrap = h('div', { className: 'mx-ctx-wrap' });
  const btn = h('button', {
    type: 'button',
    className: 'mx-ctx-pill mx-tabular',
    'aria-expanded': 'false',
    title: 'Estimated context window usage (click for breakdown)',
  }, 'Ctx —');
  const pop = h('div', { className: 'mx-ctx-popover is-hidden', role: 'dialog', 'aria-label': 'Context window breakdown' });
  wrap.append(btn, pop);

  let open = false;
  let lastSig = '';
  let lastInfo = { provider: '', modelId: '', contextWindow: 128_000, maxOutputTokens: 16_384, contextWindowCapMode: 'auto', contextWindowCapTokens: 200_000, modelContextCaps: {}, autoCompactTriggerPct: 78, systemToolTokens: 0, actualPromptTokens: 0, historyChars: 0, draftChars: 0, thinkingLevel: 'auto', pricingCliffTokens: null };

  const setOpen = (next) => {
    open = typeof next === 'boolean' ? next : !open;
    pop.classList.toggle('is-hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    if (open) renderPopover();
  };

  const renderPopover = () => {
    const b = computeUiBudget(lastInfo);
    const effSuffix = b.capReason === 'model'
      ? ' (model cap)'
      : b.capReason === 'clamped'
        ? ' (model max)'
        : b.capReason === 'custom'
          ? ' (global max)'
          : b.capReason === 'auto'
            ? ' (sweet spot)'
            : b.capReason === 'full' && b.rawCtx > 256_000
              ? ' (full window)'
              : '';
    const rows = [
      ['Model', `${lastInfo.provider ? `${lastInfo.provider}/` : ''}${lastInfo.modelId || '—'}`],
      ['Raw window', `${fmtK(b.rawCtx)} tok${b.cliff ? ` (>${fmtK(b.cliff)} cliff)` : ''}`],
      ['Effective budget', `${fmtK(b.eff)} tok${effSuffix}`, 'eff'],
      ...(b.isActual ? [['Last API call', `${fmtK(b.actualPromptTok)} tok (actual)`]] : []),
      ['System & tools', `~${fmtK(b.sysTok)} tok`],
      ['History turns', `~${fmtK(b.historyTok)} tok`],
      ['Current draft', `~${fmtK(b.draftTok)} tok`],
      ['Output + thinking reserve', `${fmtK(b.outRes + b.thinkRes)} tok`],
      ['Epoch auto-compact', `at ${fmtK(b.triggerTok)} tok (${b.compactPct}%)`, 'compact'],
    ];
    let capRow = null;
    let modelCapRow = null;
    let compactRow = null;
    if (onChangeCapMode) {
      const selVal = b.capMode === 'full' ? 'full' : b.capMode === 'custom' ? 'custom' : 'auto';
      const opts = [
        ['auto', 'Auto (200k sweet spot)'],
        ['full', 'Full window (no cap)'],
        ['custom', `Global max (${fmtK(b.customCap)})`],
      ];
      const capSel = h('select', {
        className: 'mx-select mx-mono',
        'aria-label': 'Budget cap',
        onClick: (ev) => ev.stopPropagation(),
        onChange: (ev) => {
          ev.stopPropagation();
          onChangeCapMode({ contextWindowCapMode: ev.target.value });
        },
      }, opts.map(([v, l]) => h('option', { value: v, selected: v === selVal }, l)));
      capSel.value = selVal;
      capRow = h('div', { className: 'mx-ctx-pop-row' }, h('span', { className: 'mx-ink-3' }, 'Budget cap'), capSel);

      if (b.modelKey && b.globalCeiling > 16_000) {
        const capValLabel = h('span', { className: 'mx-mono mx-tabular' }, b.eff >= b.globalCeiling ? `Max (${fmtK(b.globalCeiling)})` : fmtK(b.eff));
        const capSlider = h('input', {
          className: 'mx-range', type: 'range', min: '16000', max: String(b.globalCeiling), step: '4000', value: String(Math.min(b.globalCeiling, Math.max(16_000, b.eff))), 'aria-label': 'Model cap',
          onClick: (ev) => ev.stopPropagation(),
          onInput: (ev) => {
            ev.stopPropagation();
            const v = Math.max(16_000, Math.min(b.globalCeiling, Math.round(Number(capSlider.value) || b.globalCeiling)));
            const nextCaps = { ...(lastInfo.modelContextCaps || {}) };
            if (v >= b.globalCeiling) delete nextCaps[b.modelKey]; else nextCaps[b.modelKey] = v;
            lastInfo = { ...lastInfo, modelContextCaps: nextCaps };
            const nb = computeUiBudget(lastInfo);
            capValLabel.textContent = v >= b.globalCeiling ? `Max (${fmtK(b.globalCeiling)})` : fmtK(v);
            const effEl = pop.querySelector('[data-row-key="eff"]')?.lastElementChild;
            if (effEl) effEl.textContent = `${fmtK(nb.eff)} tok${v < b.globalCeiling ? ' (model cap)' : ''}`;
            const cmpEl = pop.querySelector('[data-row-key="compact"]')?.lastElementChild;
            if (cmpEl) cmpEl.textContent = `at ${fmtK(nb.triggerTok)} tok (${nb.compactPct}%)`;
          },
          onChange: (ev) => {
            ev.stopPropagation();
            const v = Math.max(16_000, Math.min(b.globalCeiling, Math.round(Number(capSlider.value) || b.globalCeiling)));
            onChangeCapMode({ modelContextCaps: { [b.modelKey]: v >= b.globalCeiling ? null : v } });
          },
        });
        modelCapRow = h('div', { className: 'mx-ctx-pop-row' }, h('span', { className: 'mx-ink-3' }, 'Model cap'), h('div', { className: 'mx-range-row' }, capSlider, capValLabel));
      }

      const valLabel = h('span', { className: 'mx-mono mx-tabular' }, `${b.compactPct}%`);
      const slider = h('input', {
        className: 'mx-range',
        type: 'range',
        min: '50',
        max: '95',
        step: '1',
        value: String(b.compactPct),
        'aria-label': 'Auto-compact limit',
        onClick: (ev) => ev.stopPropagation(),
        onInput: (ev) => {
          ev.stopPropagation();
          const next = Math.max(50, Math.min(95, Math.round(Number(slider.value) || 78)));
          lastInfo = { ...lastInfo, autoCompactTriggerPct: next };
          valLabel.textContent = `${next}%`;
          const nb = computeUiBudget(lastInfo);
          const compactInfoRow = pop.querySelector('[data-row-key="compact"]');
          if (compactInfoRow?.lastElementChild) compactInfoRow.lastElementChild.textContent = `at ${fmtK(nb.triggerTok)} tok (${nb.compactPct}%)`;
        },
        onChange: (ev) => {
          ev.stopPropagation();
          onChangeCapMode({ autoCompactTriggerPct: Math.max(50, Math.min(95, Math.round(Number(slider.value) || 78))) });
        },
      });
      compactRow = h('div', { className: 'mx-ctx-pop-row' },
        h('span', { className: 'mx-ink-3' }, 'Auto-compact limit'),
        h('div', { className: 'mx-range-row' }, slider, valLabel),
      );
    }
    pop.replaceChildren(
      h('div', { className: 'mx-ctx-pop-head' }, h('strong', null, 'Context Window'), h('span', { className: 'mx-meta-line mx-tabular' }, `${b.pct}% used`)),
      ...rows.map(([k, v, key]) => h('div', { className: 'mx-ctx-pop-row', ...(key ? { dataset: { rowKey: key } } : {}) }, h('span', { className: 'mx-ink-3' }, k), h('span', { className: 'mx-mono mx-tabular' }, v))),
      capRow,
      modelCapRow,
      compactRow,
      showCompact && onCompact ? h('div', { className: 'mx-ctx-pop-foot' },
        mxButton({ label: 'Compact now (/compact)', size: 'sm', onClick: () => { setOpen(false); void onCompact(); } }),
      ) : null,
    );
  };

  const update = (patch = {}) => {
    lastInfo = { ...lastInfo, ...patch };
    const b = computeUiBudget(lastInfo);
    const tone = b.pct >= b.compactPct ? 'danger' : b.pct >= Math.max(45, b.compactPct - 15) ? 'warn' : 'normal';
    const label = `Ctx ${fmtK(b.usedTok)} / ${fmtK(b.eff)} (${b.pct}%)`;
    const sig = `${label}|${tone}`;
    if (sig !== lastSig) {
      lastSig = sig;
      btn.textContent = label;
      if (btn.dataset) btn.dataset.tone = tone;
      else btn.setAttribute?.('data-tone', tone);
    }
    if (open) renderPopover();
  };

  btn.addEventListener('click', (ev) => { ev.stopPropagation(); setOpen(); });
  const onDocClick = (ev) => { if (open && !wrap.contains(ev.target)) setOpen(false); };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('click', onDocClick);

  update();
  return {
    el: wrap,
    update,
    dispose: () => { if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('click', onDocClick); },
  };
}
