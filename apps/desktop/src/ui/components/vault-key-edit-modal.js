/** @fileoverview Modal for editing post-provisioning API key spend caps, alert threshold, hard-stop, and pricing tier. */
import { field, mkIn, modalActions, mountModal, runSubmit } from './workspace-modals.js';

const el = (tag, cls, text, styles) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {});
  if (styles) Object.assign(n.style, styles);
  return n;
};

const parseOptUsd = (raw, name) => {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number or blank for unlimited.`);
  return n;
};

/**
 * Opens the Edit Key Policy / Spend Caps modal for an already-provisioned API key.
 * @param {Record<string, any>} ctx Shell IPC context.
 * @param {Record<string, any>} keyRecord Masked API key record.
 * @param {Function} [onSaved] Callback invoked after a successful update.
 */
export function openEditKeyPolicyModal(ctx, keyRecord, onSaved) {
  if (!keyRecord?.id) return;
  mountModal(`Edit Spend Caps: ${keyRecord.label || keyRecord.id}`, false, (body, close) => {
    const form = el('form', 'view-stack');
    const headBadges = el('div', 'wb-chip-row');
    headBadges.append(
      el('span', 'badge badge-gold mono', keyRecord.provider),
      el('span', 'badge mono', keyRecord.keyHint || keyRecord.id),
      el('span', `badge ${keyRecord.status === 'ACTIVE' ? 'badge-openai' : 'badge-danger'} mono`, keyRecord.status || 'ACTIVE'),
    );

    const labelIn = mkIn('text', 'input', { value: keyRecord.label || '', required: true, placeholder: 'Key label' });
    const dailyIn = mkIn('number', 'input mono', { value: keyRecord.dailyBudgetUsd != null ? String(keyRecord.dailyBudgetUsd) : '', min: '0', step: '0.01', placeholder: 'Unlimited (leave blank)' });
    const monthlyIn = mkIn('number', 'input mono', { value: keyRecord.monthlyBudgetUsd != null ? String(keyRecord.monthlyBudgetUsd) : '', min: '0', step: '0.01', placeholder: 'Unlimited (leave blank)' });
    const threshIn = mkIn('number', 'input mono', { value: String(Math.round((keyRecord.alertThresholdPct ?? 0.8) * 100)), min: '5', max: '100', step: '1', required: true });

    const freeRow = el('label', 'toggle-row');
    const freeCb = mkIn('checkbox', null, { checked: Boolean(keyRecord.isFreeTier) });
    freeRow.append(el('span', 'secondary', 'Free Tier ($0 — disables USD cap enforcement & future $0 cost)'), freeCb);

    const stopRow = el('label', 'toggle-row');
    const stopCb = mkIn('checkbox', null, { checked: Boolean(keyRecord.hardStopOnLimit) });
    stopRow.append(el('span', 'secondary', 'Hard-stop on limit & trigger failover'), stopCb);

    const grid = el('div', 'form-grid');
    grid.append(
      field('Key Label', labelIn),
      field('Soft Warning Threshold (%)', threshIn),
      field('Daily Spend Cap (USD)', dailyIn),
      field('Monthly Spend Cap (USD)', monthlyIn),
    );

    const note = el('div', 'muted', 'Spend cap changes apply immediately to live FinOps quota checks against existing spend. Toggling Free/Paid affects future turns only; historical ledger rows remain unchanged.', { fontSize: '11px', lineHeight: '1.4' });
    const { actions, submitBtn } = modalActions('Save Policy', close);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void runSubmit(ctx, submitBtn, async () => {
        const label = labelIn.value.trim();
        if (!label) throw new Error('Key label is required.');
        const dailyBudgetUsd = parseOptUsd(dailyIn.value, 'Daily Spend Cap');
        const monthlyBudgetUsd = parseOptUsd(monthlyIn.value, 'Monthly Spend Cap');
        const pct = Number(threshIn.value);
        if (!Number.isFinite(pct) || pct < 5 || pct > 100) throw new Error('Soft warning threshold must be between 5% and 100%.');
        await ctx.invokeIpc('vault:updateKey', {
          id: keyRecord.id,
          label,
          dailyBudgetUsd,
          monthlyBudgetUsd,
          alertThresholdPct: pct / 100,
          hardStopOnLimit: stopCb.checked,
          isFreeTier: freeCb.checked,
        });
        ctx.showToast?.(`Updated policy for ${label}`);
        await onSaved?.();
        await ctx.refreshTopTelemetry?.();
        close();
      });
    });

    form.append(headBadges, grid, freeRow, stopRow, note, actions);
    body.append(form);
  });
}
