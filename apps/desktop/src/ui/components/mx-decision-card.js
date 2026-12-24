/** @fileoverview Cross-cutting Decision Card component for approvals, failover, gates, and conflicts. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { mxButton } from './mx-primitives.js';

/**
 * Builds a unified Decision Card that can collapse to a 1-line resolved record.
 * Recommended safe action should be first (`primary: true`); destructive actions are never primary.
 */
export function createDecisionCard({
  title,
  detail = '',
  consequence = '',
  tone = 'warn',
  actions = [],
  countdownSec = 0,
  onCancelCountdown = null,
} = {}) {
  const host = h('div', { className: 'mx-decision-card', dataset: { tone } });
  const headIcon = tone === 'danger' ? 'conflict' : 'needs-you';
  const head = h('div', { className: 'mx-decision-head' }, icon(headIcon, { size: 16 }), h('span', null, title));
  const detailEl = detail ? h('div', { className: 'mx-decision-detail' }, detail) : null;
  const conseqEl = consequence ? h('div', { className: 'mx-decision-consequence' }, consequence) : null;
  const countdownEl = countdownSec > 0 ? h('div', { className: 'mx-decision-consequence mx-tabular' }, `Auto-resolving in ${countdownSec}s`) : null;

  let timer = null;
  const resolve = (summaryText) => {
    if (timer) { clearInterval(timer); timer = null; }
    host.className = 'mx-decision-resolved';
    host.replaceChildren(icon('done', { size: 16 }), h('span', null, summaryText || `${title} — Resolved`));
  };

  const actionRow = h('div', { className: 'mx-decision-actions' });
  for (const act of actions) {
    actionRow.append(mxButton({
      label: act.label,
      variant: act.primary ? 'primary' : act.danger ? 'danger' : 'secondary',
      onClick: async () => {
        const res = await act.onClick?.();
        if (act.resolveText !== false) resolve(typeof res === 'string' ? res : act.resolveText || `${title} — ${act.label}`);
      },
    }));
  }

  if (countdownSec > 0) {
    let rem = Number(countdownSec);
    if (onCancelCountdown) {
      actionRow.append(mxButton({
        label: 'Cancel',
        variant: 'ghost',
        onClick: () => {
          if (timer) { clearInterval(timer); timer = null; }
          countdownEl.textContent = 'Auto-resolve cancelled';
          onCancelCountdown();
        },
      }));
    }
    timer = setInterval(() => {
      if (!host.isConnected) { clearInterval(timer); timer = null; return; }
      rem -= 1;
      if (rem <= 0) { clearInterval(timer); timer = null; return; }
      countdownEl.textContent = `Auto-resolving in ${rem}s`;
    }, 1000);
  }

  host.append(...[head, detailEl, conseqEl, countdownEl, actionRow].filter(Boolean));
  return { element: host, resolve, destroy: () => { if (timer) clearInterval(timer); } };
}
