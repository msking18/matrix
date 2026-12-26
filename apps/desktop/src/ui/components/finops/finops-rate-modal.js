/** @fileoverview Modal for editing custom per-model $/1M token rates and recalculating FinOps ledger rows. */
import { field, mkIn, modalActions, mountModal, runSubmit } from '../modals/workspace-modals.js';

const el = (tag, cls, text, styles) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {});
  if (styles) Object.assign(n.style, styles);
  return n;
};

const parseReqRate = (raw, label) => {
  const n = Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(`${label} must be between 0 and 1000.`);
  return n;
};
const parseOptNum = (raw, max, label) => {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${label} must be between 0 and ${max}.`);
  return n;
};

/** Opens the Edit Model Pricing modal for a row in FinOps Usage by Model. */
export function openEditModelRateModal(ctx, modelRow, curRates, onSaved) {
  if (!modelRow?.modelId) return;
  const r = curRates || {};
  mountModal(`Edit Pricing: ${modelRow.modelId}`, false, (body, close) => {
    const form = el('form', 'view-stack');
    const headBadges = el('div', 'wb-chip-row');
    headBadges.append(el('span', 'badge badge-gold mono', modelRow.provider || '-'), el('span', 'badge mono', modelRow.modelId));

    const inRate = mkIn('number', 'input mono', { value: String(r.inputPer1mUsd ?? 0), min: '0', max: '1000', step: '0.0001', required: true });
    const cacheRate = mkIn('number', 'input mono', { value: String(r.cachedReadPer1mUsd ?? 0), min: '0', max: '1000', step: '0.0001', required: true });
    const outRate = mkIn('number', 'input mono', { value: String(r.outputPer1mUsd ?? 0), min: '0', max: '1000', step: '0.0001', required: true });
    const rsnRate = mkIn('number', 'input mono', { value: String(r.reasoningPer1mUsd ?? r.outputPer1mUsd ?? 0), min: '0', max: '1000', step: '0.0001', required: true });
    const threshIn = mkIn('number', 'input mono', { value: r.contextThresholdTokens != null ? String(r.contextThresholdTokens) : '', min: '0', step: '1000', placeholder: 'e.g. 200000 (blank = flat)' });
    const overInRate = mkIn('number', 'input mono', { value: r.inputOverThresholdPer1mUsd != null ? String(r.inputOverThresholdPer1mUsd) : '', min: '0', step: '0.0001', placeholder: '2x base if blank' });
    const overOutRate = mkIn('number', 'input mono', { value: r.outputOverThresholdPer1mUsd != null ? String(r.outputOverThresholdPer1mUsd) : '', min: '0', step: '0.0001', placeholder: '1.5x base if blank' });

    const recalcRow = el('label', 'toggle-row');
    const recalcCb = mkIn('checkbox', null, { checked: true });
    recalcRow.append(el('span', 'secondary', 'Recalculate existing non-free ledger rows for this model'), recalcCb);

    const grid = el('div', 'form-grid');
    grid.append(
      field('Input ($ / 1M)', inRate), field('Cached Read ($ / 1M)', cacheRate),
      field('Output ($ / 1M)', outRate), field('Reasoning ($ / 1M)', rsnRate),
      field('Tier Threshold (tok)', threshIn), field('>Tier Input ($ / 1M)', overInRate),
      field('>Tier Output ($ / 1M)', overOutRate),
    );

    const { actions, submitBtn } = modalActions('Save Rate', close);
    const resetBtn = el('button', 'btn btn-sm btn-ghost', 'Reset Default', { marginRight: 'auto' }, { type: 'button' });
    actions.prepend(resetBtn);

    const applyUpdate = async (pricing) => {
      const res = await ctx.invokeIpc('finops:updateModelPricing', {
        provider: modelRow.provider, modelId: modelRow.modelId, pricing, recalculateExisting: recalcCb.checked,
      });
      ctx.showToast?.(`Saved rates for ${modelRow.modelId}${res?.updatedCount ? ` (${res.updatedCount} rows updated)` : ''}`);
      await onSaved?.(); await ctx.refreshTopTelemetry?.(); close();
    };

    resetBtn.addEventListener('click', () => { void runSubmit(ctx, resetBtn, () => applyUpdate(null)); });
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void runSubmit(ctx, submitBtn, async () => {
        const inputPer1mUsd = parseReqRate(inRate.value, 'Input rate');
        const cachedReadPer1mUsd = parseReqRate(cacheRate.value, 'Cached Read rate');
        const outputPer1mUsd = parseReqRate(outRate.value, 'Output rate');
        const reasoningPer1mUsd = parseReqRate(rsnRate.value, 'Reasoning rate');
        const contextThresholdTokens = parseOptNum(threshIn.value, 10_000_000, 'Tier threshold');
        const inputOverThresholdPer1mUsd = parseOptNum(overInRate.value, 2000, 'Over-tier input rate');
        const outputOverThresholdPer1mUsd = parseOptNum(overOutRate.value, 2000, 'Over-tier output rate');
        await applyUpdate({
          inputPer1mUsd, cachedReadPer1mUsd, cachedWritePer1mUsd: inputPer1mUsd, outputPer1mUsd, reasoningPer1mUsd,
          ...(contextThresholdTokens != null ? { contextThresholdTokens } : {}),
          ...(inputOverThresholdPer1mUsd != null ? { inputOverThresholdPer1mUsd, cachedWriteOverThresholdPer1mUsd: inputOverThresholdPer1mUsd } : {}),
          ...(outputOverThresholdPer1mUsd != null ? { outputOverThresholdPer1mUsd, reasoningOverThresholdPer1mUsd: outputOverThresholdPer1mUsd } : {}),
        });
      });
    });

    form.append(headBadges, grid, recalcRow, el('div', 'muted', 'Rates are USD per 1M tokens. Single requests exceeding the optional threshold use long-context pricing.', { fontSize: '11px' }), actions);
    body.append(form);
  });
}
