/** @fileoverview Drawer for editing post-provisioning API key spend caps, alert threshold, hard-stop, and pricing tier. */
import { h } from '../core/dom.js';
import { mxButton, mxProviderChip, mxStatus, mxSwitch } from '../core/mx-primitives.js';
import { openMxDrawer } from '../core/mx-overlays.js';

const parseOptUsd = (raw, name) => {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number or blank for unlimited.`);
  return n;
};

/** Opens the Edit Key Policy / Spend Caps drawer for an already-provisioned API key. */
export function openEditKeyPolicyModal(ctx, keyRecord, onSaved) {
  if (!keyRecord?.id) return;
  openMxDrawer({
    title: `Edit Spend Caps: ${keyRecord.label || keyRecord.id}`,
    subtitle: `${keyRecord.provider} · ${keyRecord.keyHint || keyRecord.id}`,
    renderBody: (body, close) => {
      const labelIn = h('input', { className: 'mx-input', type: 'text', value: keyRecord.label || '', required: true, placeholder: 'Key label' });
      const dailyIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', value: keyRecord.dailyBudgetUsd != null ? String(keyRecord.dailyBudgetUsd) : '', min: '0', step: '0.01', placeholder: 'Unlimited (leave blank)' });
      const monthlyIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', value: keyRecord.monthlyBudgetUsd != null ? String(keyRecord.monthlyBudgetUsd) : '', min: '0', step: '0.01', placeholder: 'Unlimited (leave blank)' });
      const threshIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', value: String(Math.round((keyRecord.alertThresholdPct ?? 0.8) * 100)), min: '5', max: '100', step: '1', required: true });
      let isFreeTier = Boolean(keyRecord.isFreeTier);
      let hardStopOnLimit = Boolean(keyRecord.hardStopOnLimit);

      const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: 'Save Policy' });
      const form = h('form', {
        className: 'mx-drawer-form',
        onSubmit: async (ev) => {
          ev.preventDefault();
          submitBtn.disabled = true;
          try {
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
              hardStopOnLimit,
              isFreeTier,
            });
            ctx.showToast?.(`Updated policy for ${label}`);
            await onSaved?.();
            await ctx.refreshTopTelemetry?.();
            close();
          } catch (err) {
            ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            submitBtn.disabled = false;
          }
        },
      },
        h('div', { className: 'mx-inline-actions' },
          mxProviderChip(keyRecord.provider, { showGateway: false }),
          h('span', { className: 'mx-tag' }, keyRecord.keyHint || keyRecord.id),
          mxStatus(keyRecord.status === 'ACTIVE' ? 'done' : 'paused', { text: keyRecord.status || 'ACTIVE' }),
        ),
        h('div', { className: 'mx-form-grid' },
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Key Label'), labelIn),
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Soft Warning Threshold (%)'), threshIn),
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Daily Spend Cap (USD)'), dailyIn),
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Monthly Spend Cap (USD)'), monthlyIn),
        ),
        mxSwitch({ label: 'Free Tier ($0 — disables USD cap enforcement & future $0 cost)', checked: isFreeTier, onChange: (v) => { isFreeTier = v; } }),
        mxSwitch({ label: 'Hard-stop on limit & trigger failover', checked: hardStopOnLimit, onChange: (v) => { hardStopOnLimit = v; } }),
        h('div', { className: 'mx-field-hint' }, 'Spend cap changes apply immediately to live FinOps quota checks. Toggling Free/Paid affects future turns only.'),
        h('div', { className: 'mx-inline-actions' }, submitBtn, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close })),
      );
      body.append(form);
    },
  });
}
