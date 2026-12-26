/**
 * @fileoverview Quick-create "Scheduled Prompt" modal creating a 1-step `agent` automation
 * workflow with a local IANA timezone cron schedule.
 */
import { h } from '../core/dom.js';
import { addOpts, PROVIDERS } from '../dag/dag-workbench-drawer.js';
import { syncAutomationModelSelect } from './automations-inbox-tab.js';

const COMMON_TIMEZONES = [
  'UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'Europe/London', 'Europe/Berlin', 'Europe/Paris', 'Asia/Kolkata', 'Asia/Singapore',
  'Asia/Tokyo', 'Australia/Sydney',
];
const CADENCE_OPTIONS = [
  ['hourly', 'Hourly'],
  ['daily', 'Daily'],
  ['weekdays', 'Weekdays (Mon–Fri)'],
  ['weekly', 'Weekly'],
  ['custom', 'Custom cron'],
];
const WEEKDAY_OPTIONS = [
  ['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'], ['4', 'Thursday'],
  ['5', 'Friday'], ['6', 'Saturday'], ['0', 'Sunday'],
];

let activeClose = null;

function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function buildCronExpr(cadence, timeStr, dow, customCron) {
  if (cadence === 'custom') return (customCron || '').trim();
  if (cadence === 'hourly') return '0 * * * *';
  const [rawH, rawM] = String(timeStr || '09:00').split(':');
  const hh = Math.max(0, Math.min(23, Number(rawH) || 0));
  const mm = Math.max(0, Math.min(59, Number(rawM) || 0));
  if (cadence === 'weekdays') return `${mm} ${hh} * * 1-5`;
  if (cadence === 'weekly') return `${mm} ${hh} * * ${dow}`;
  return `${mm} ${hh} * * *`;
}

const mkField = (label, inputEl) => h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, label), inputEl);

/**
 * Opens the Simple Scheduled Prompt quick-create modal in `#modal-root`.
 * @param {Record<string, any>} ctx Shell context (`invokeIpc`, `state`, `showToast`).
 * @param {{ hasWorkspace: boolean; modelsByProv: Map<string, string[]>; onCreated?: (workflowId: string) => Promise<void> | void }} opts
 */
export function openSimpleScheduleModal(ctx, opts = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();

  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };

  const titleIn = h('input', { className: 'mx-input', type: 'text', placeholder: 'e.g. Morning PR & Test Digest' });
  const promptIn = h('textarea', { className: 'mx-textarea', rows: 4, placeholder: 'What should the agent do on schedule?' });
  const cadenceSel = addOpts(h('select', { className: 'mx-select' }), CADENCE_OPTIONS);
  cadenceSel.value = 'weekdays';
  const timeIn = h('input', { className: 'mx-input mx-mono', type: 'time', value: '09:00' });
  const dowSel = addOpts(h('select', { className: 'mx-select' }), WEEKDAY_OPTIONS);
  dowSel.value = '1';
  const customCronIn = h('input', { className: 'mx-input mx-mono', type: 'text', value: '0 9 * * 1-5', placeholder: 'min hr dom mon dow' });

  const defaultTz = localTimeZone();
  const tzId = 'mx-simple-sched-tz-list';
  const tzIn = h('input', { className: 'mx-input mx-mono', type: 'text', value: defaultTz, list: tzId, placeholder: 'IANA timezone' });
  const tzList = h('datalist', { id: tzId }, [...new Set([defaultTz, ...COMMON_TIMEZONES])].map((z) => h('option', { value: z })));

  const isoSel = addOpts(h('select', { className: 'mx-select' }), [
    ['read-only', 'read-only (safe default)'],
    ['worktree', 'worktree (isolated branch)'],
    ['shared', 'shared (workspace)'],
  ]);
  isoSel.value = 'read-only';
  const roleSel = addOpts(h('select', { className: 'mx-select' }), [['planner', 'planner'], ['coder', 'coder'], ['reviewer', 'reviewer']]);
  roleSel.value = 'coder';
  const provSel = addOpts(h('select', { className: 'mx-select' }), PROVIDERS.map((p) => [p, p]));
  const modelsByProv = opts.modelsByProv instanceof Map ? opts.modelsByProv : new Map();
  const firstActiveProv = [...modelsByProv.keys()].find((p) => PROVIDERS.includes(p)) || 'gemini';
  provSel.value = firstActiveProv;
  const modelSel = h('select', { className: 'mx-select mx-mono' });
  syncAutomationModelSelect(modelSel, modelsByProv, provSel.value);
  provSel.addEventListener('change', () => syncAutomationModelSelect(modelSel, modelsByProv, provSel.value));
  const thinkSel = addOpts(h('select', { className: 'mx-select' }), [['auto', 'auto'], ['off', 'off'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'max']]);
  thinkSel.value = 'auto';

  const missedSel = addOpts(h('select', { className: 'mx-select' }), [
    ['catch_up_once', 'catch_up_once on startup'],
    ['skip', 'skip missed runs'],
  ]);
  missedSel.value = 'catch_up_once';

  const timeField = mkField('Local Time', timeIn);
  const dowField = mkField('Day of Week', dowSel);
  const customField = mkField('Custom Cron Expression', customCronIn);
  const previewEl = h('span', { className: 'mx-tag mx-mono' });
  const errEl = h('span', { className: 'mx-tag', dataset: { tone: 'danger' }, hidden: true });

  const syncVisibilityAndPreview = () => {
    const cad = cadenceSel.value;
    timeField.hidden = cad === 'hourly' || cad === 'custom';
    dowField.hidden = cad !== 'weekly';
    customField.hidden = cad !== 'custom';
    const expr = buildCronExpr(cad, timeIn.value, dowSel.value, customCronIn.value);
    const tz = tzIn.value.trim() || 'UTC';
    const valid = /^[\d*/,-]+(\s+[\d*/,-]+){4}$/.test(expr);
    previewEl.textContent = valid ? `Schedule: ${expr} (${tz})` : 'Enter a valid 5-field cron expression';
    previewEl.dataset.tone = valid ? 'ok' : 'danger';
  };
  for (const el of [cadenceSel, timeIn, dowSel, customCronIn, tzIn]) {
    el.addEventListener('input', syncVisibilityAndPreview);
    el.addEventListener('change', syncVisibilityAndPreview);
  }
  syncVisibilityAndPreview();

  const submitBtn = h('button', { className: 'mx-btn mx-btn-primary', type: 'submit' }, 'Create Scheduled Prompt');
  const form = h('form', { className: 'modal-body' },
    mkField('Title', titleIn),
    mkField('Prompt', promptIn),
    h('div', { className: 'mx-form-grid' }, mkField('Cadence', cadenceSel), timeField, dowField, customField),
    h('div', { className: 'mx-form-grid' }, mkField('Time Zone (IANA)', h('div', null, tzIn, tzList)), mkField('Missed-Run Policy', missedSel)),
    h('div', { className: 'mx-form-grid' }, mkField('Isolation', isoSel), mkField('Role', roleSel), mkField('Thinking Level', thinkSel)),
    h('div', { className: 'mx-form-grid' }, mkField('Provider', provSel), mkField('Model', modelSel)),
    h('div', { className: 'mx-inline-actions' }, previewEl, errEl),
    h('div', { className: 'mx-inline-actions', style: 'justify-content: flex-end; margin-top: 8px;' },
      h('button', { className: 'mx-btn', type: 'button', onClick: close }, 'Cancel'),
      submitBtn,
    ),
  );

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.hidden = true;
    const name = titleIn.value.trim();
    const prompt = promptIn.value.trim();
    const cronExpr = buildCronExpr(cadenceSel.value, timeIn.value, dowSel.value, customCronIn.value);
    const timezone = tzIn.value.trim() || defaultTz;
    if (!name || !prompt) { errEl.textContent = 'Title and prompt are required.'; errEl.hidden = false; return; }
    if (!/^[\d*/,-]+(\s+[\d*/,-]+){4}$/.test(cronExpr)) { errEl.textContent = 'Invalid 5-field cron expression.'; errEl.hidden = false; return; }
    submitBtn.disabled = true;
    try {
      const now = new Date().toISOString();
      const scope = opts.hasWorkspace ? 'workspace' : 'global';
      const wfRes = await ctx.invokeIpc('automations:saveWorkflow', {
        workspaceId: ctx?.state?.workspaceId,
        workflow: {
          id: `sched-prompt-${Date.now().toString(36)}`,
          name,
          kind: 'automation',
          scope,
          description: `Scheduled prompt (${cronExpr} ${timezone})`,
          isolation: isoSel.value,
          maxBudgetUsd: 0.5,
          maxSteps: 3,
          createdAt: now,
          updatedAt: now,
          steps: [{
            id: 'agent-1',
            kind: 'agent',
            when: 'always',
            role: roleSel.value,
            provider: provSel.value,
            modelId: modelSel.value,
            ...(thinkSel.value !== 'auto' ? { thinkingLevel: thinkSel.value } : {}),
            prompt,
          }],
        },
      });
      const saved = wfRes?.workflow;
      if (!saved?.id) throw new Error('Workflow save did not return an ID.');
      await ctx.invokeIpc('automations:upsertSchedule', {
        workspaceId: scope === 'global' ? 'global' : ctx?.state?.workspaceId,
        workflowId: saved.id,
        name: `${saved.name} Schedule`,
        cronExpr,
        timezone,
        enabled: true,
        missedRunPolicy: missedSel.value,
        isolation: saved.isolation,
        maxBudgetUsd: saved.maxBudgetUsd,
      });
      ctx?.showToast?.(`Created scheduled prompt "${saved.name}" (${cronExpr} ${timezone})`);
      close();
      await opts.onCreated?.(saved.id);
    } catch (err) {
      errEl.textContent = err instanceof Error ? err.message : String(err);
      errEl.hidden = false;
      submitBtn.disabled = false;
    }
  });

  const closeBtn = h('button', { className: 'modal-close', type: 'button', 'aria-label': 'Close', onClick: close }, '×');
  const dlg = h('div', { className: 'modal-dialog', role: 'dialog', tabIndex: -1, style: 'width: min(640px, 100%);' },
    h('div', { className: 'modal-head' }, h('h3', { id: 'mx-simple-sched-title' }, 'New Scheduled Prompt'), closeBtn),
    form,
  );
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'mx-simple-sched-title');
  const bd = h('div', { className: 'modal-backdrop' }, dlg);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  activeClose = close;
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);
  titleIn.focus();
}
