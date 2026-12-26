/** @fileoverview Right-hand Node Inspector (Trigger + Cron, Shell, Agent, MCP) for Automation Studio. */
import { h } from '../core/dom.js';
import { mxSwitch } from '../core/mx-primitives.js';
import { addOpts, PROVIDERS } from '../dag/dag-workbench-drawer.js';
import { syncAutomationModelSelect } from './automations-inbox-tab.js';

const CRON_PRESETS = [
  ['custom', 'Custom cron expression'],
  ['*/15 * * * *', 'Every 15 minutes (*/15 * * * *)'],
  ['0 * * * *', 'Hourly (0 * * * *)'],
  ['0 9 * * *', 'Daily at 9:00 AM (0 9 * * *)'],
  ['0 9 * * 1-5', 'Weekdays at 9:00 AM (0 9 * * 1-5)'],
];

const lbl = (text, node) => h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, text), node);
const mkSel = (opts, val, cls = 'mx-select') => {
  const s = addOpts(h('select', { className: cls }), opts);
  if (val !== undefined) s.value = val;
  return s;
};

/** Formats a lightweight YAML preview of the workflow draft. */
export function formatWorkflowYamlPreview(wf) {
  const lines = [`id: ${wf.id || '(auto)'}`, `name: ${wf.name}`, `kind: ${wf.kind}`, `scope: ${wf.scope}`, `isolation: ${wf.isolation}`, `maxBudgetUsd: ${wf.maxBudgetUsd ?? 0}`, 'steps:'];
  for (const s of wf.steps) {
    lines.push(`  - id: ${s.id}`, `    kind: ${s.kind}`, `    when: ${s.when || 'always'}`);
    if (s.kind === 'shell') lines.push(`    command: ${JSON.stringify(s.command || '')}`, ...(s.background ? ['    background: true'] : []));
    else if (s.kind === 'mcp') lines.push(`    serverId: ${s.serverId || ''}`, `    toolName: ${s.toolName || ''}`, `    args: ${JSON.stringify(s.args || {})}`);
    else lines.push(`    role: ${s.role || 'coder'}`, `    provider: ${s.provider || 'anthropic'}`, `    modelId: ${s.modelId || ''}`, ...(s.thinkingLevel ? [`    thinkingLevel: ${s.thinkingLevel}`] : []), `    prompt: ${JSON.stringify(s.prompt || '')}`);
  }
  return lines.join('\n');
}

function renderTriggerInspector(host, state, cb) {
  const wf = state.draft, sched = state.scheduleDraft;
  const nameIn = h('input', { className: 'mx-input', value: wf.name || '', placeholder: 'Workflow name', onInput: () => { wf.name = nameIn.value; cb.onCanvasSync(); } });
  const kindSel = mkSel([['macro', 'macro (quick /macro:<id>)'], ['automation', 'automation (background/scheduled)']], wf.kind || 'macro');
  kindSel.addEventListener('change', () => { wf.kind = kindSel.value; cb.onCanvasSync(); });

  const scopeOpts = state.hasWorkspace
    ? [['workspace', 'workspace (.matrix/)'], ['global', 'global (~/.matrix/)']]
    : [['global', 'global (~/.matrix/)'], ['workspace', 'workspace (open a project first)']];
  const scopeSel = mkSel(scopeOpts, wf.scope || (state.hasWorkspace ? 'workspace' : 'global'));
  if (!state.hasWorkspace) {
    if (wf.scope === 'workspace') wf.scope = 'global';
    const wsOpt = Array.from(scopeSel.options).find((o) => o.value === 'workspace');
    if (wsOpt) wsOpt.disabled = true;
    scopeSel.value = 'global';
  }
  scopeSel.addEventListener('change', () => { wf.scope = scopeSel.value; cb.onCanvasSync(); });

  const isoSel = mkSel([['shared', 'shared'], ['read-only', 'read-only'], ['worktree', 'worktree']], wf.isolation || 'shared');
  isoSel.addEventListener('change', () => { wf.isolation = isoSel.value; cb.onCanvasSync(); });

  const descIn = h('input', { className: 'mx-input', value: wf.description || '', placeholder: 'What does this automation do?', onInput: () => { wf.description = descIn.value; } });
  const inPrompt = h('input', { className: 'mx-input', value: wf.inputPrompt || '', placeholder: 'Optional prompt label for {{input}}', onInput: () => { wf.inputPrompt = inPrompt.value; } });
  const budgetIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', step: '0.05', min: '0', value: String(wf.maxBudgetUsd ?? 0.25), onInput: () => { wf.maxBudgetUsd = Math.max(0, Number(budgetIn.value) || 0); } });

  const schedChildren = [mxSwitch({ label: 'Enable Cron Schedule', checked: sched.enabled, onChange: (v) => { sched.enabled = v; cb.onRerender(); } })];
  if (sched.enabled) {
    const preSel = mkSel(CRON_PRESETS, CRON_PRESETS.some(([k]) => k === sched.cronExpr) ? sched.cronExpr : 'custom');
    const cronIn = h('input', { className: 'mx-input mx-mono', value: sched.cronExpr || '0 9 * * 1-5', placeholder: 'e.g. 0 9 * * 1-5' });
    const cronHint = h('span', { className: 'mx-tag' });
    const syncCronHint = () => {
      const ok = /^[\d*/,-]+(\s+[\d*/,-]+){4}$/.test((cronIn.value || '').trim());
      cronHint.textContent = ok ? 'Valid 5-field cron (min hr dom mon dow)' : 'Expected 5 fields: min hr dom mon dow';
      cronHint.dataset.tone = ok ? 'ok' : 'danger';
    };
    syncCronHint();
    preSel.addEventListener('change', () => { if (preSel.value !== 'custom') { sched.cronExpr = preSel.value; cronIn.value = preSel.value; syncCronHint(); cb.onCanvasSync(); } });
    cronIn.addEventListener('input', () => { sched.cronExpr = cronIn.value; syncCronHint(); cb.onCanvasSync(); });
    const tzIn = h('input', {
      className: 'mx-input mx-mono',
      value: sched.timezone || 'UTC',
      placeholder: 'e.g. Asia/Kolkata or America/New_York',
      onInput: () => { sched.timezone = tzIn.value.trim(); cb.onCanvasSync(); },
    });
    const missSel = mkSel([['skip', 'skip missed runs'], ['catch_up_once', 'catch_up_once on startup']], sched.missedRunPolicy || 'skip');
    missSel.addEventListener('change', () => { sched.missedRunPolicy = missSel.value; });
    schedChildren.push(lbl('Schedule Preset', preSel), lbl('Cron Expression', cronIn), cronHint, lbl('Time Zone (IANA)', tzIn), lbl('Missed-Run Policy', missSel));
  }

  host.append(
    h('h3', { className: 'mx-sec-title' }, 'Trigger & Workflow Settings'),
    lbl('Name', nameIn), lbl('Kind', kindSel), lbl('Scope', scopeSel), lbl('Isolation', isoSel),
    lbl('Description', descIn), lbl('Input Prompt ({{input}})', inPrompt), lbl('Max Budget (USD, 0 = uncapped)', budgetIn),
    h('div', { className: 'mx-tool-row' }, schedChildren),
  );
}

/** Renders the inspector panel for the currently selected Trigger or Step node. */
export function renderStudioInspector(host, state, cb) {
  host.replaceChildren();
  if (state.showYaml) {
    host.append(h('h3', { className: 'mx-sec-title' }, 'YAML Preview (Read-Only)'), h('pre', { className: 'mx-swarm-preview' }, formatWorkflowYamlPreview(state.draft)));
    return;
  }
  if (state.selectedKey === '__trigger__') { renderTriggerInspector(host, state, cb); return; }

  const idx = Number(state.selectedKey);
  const step = state.draft.steps[idx];
  if (!step) { host.append(h('div', { className: 'mx-small' }, 'Select a node to configure it.')); return; }

  const idIn = h('input', { className: 'mx-input mx-mono', value: step.id || '', onInput: () => { step.id = idIn.value.trim() || `step-${idx + 1}`; cb.onCanvasSync(); } });
  const whenSel = mkSel([['always', 'always'], ['on_success', 'on_success'], ['on_non_empty', 'on_non_empty'], ['on_fail', 'on_fail']], step.when || 'always');
  whenSel.addEventListener('change', () => { step.when = whenSel.value; cb.onCanvasSync(); });
  host.append(h('h3', { className: 'mx-sec-title' }, `Step #${idx + 1} · ${step.kind.toUpperCase()}`), lbl('Step ID', idIn), lbl('Run Condition (when)', whenSel));

  if (step.kind === 'shell') {
    const cmdIn = h('textarea', { className: 'mx-textarea mx-mono', rows: 4, value: step.command || '', placeholder: 'e.g. git status --short', onInput: () => { step.command = cmdIn.value; cb.onCanvasSync(); } });
    host.append(lbl('Shell Command (0 tokens · no model)', cmdIn), mxSwitch({ label: 'Run in background (daemon)', checked: step.background, onChange: (v) => { step.background = v; cb.onCanvasSync(); } }));
    return;
  }

  if (step.kind === 'mcp') {
    const servers = state.mcpServers || [];
    const srvOpts = servers.map((s) => [s.serverId, `${s.serverId}${s.scope ? ` (${s.scope})` : ''}`]);
    if (step.serverId && !servers.some((s) => s.serverId === step.serverId)) srvOpts.unshift([step.serverId, step.serverId]);
    if (!srvOpts.length) srvOpts.push(['', '(no MCP servers registered)']);
    const srvSel = mkSel(srvOpts, step.serverId || srvOpts[0][0], 'mx-select mx-mono');
    if (!step.serverId && srvSel.value) { step.serverId = srvSel.value; cb.onCanvasSync(); }
    srvSel.addEventListener('change', () => { step.serverId = srvSel.value; cb.onCanvasSync(); });

    const getTools = () => {
      const srv = servers.find((s) => s.serverId === step.serverId);
      return [...new Set([...(srv?.pinnedTools || []), ...(srv?.manualTools || [])].map((t) => t.name).filter(Boolean))];
    };
    const toolIn = h('input', {
      className: 'mx-input mx-mono',
      list: `mx-mcp-tools-${idx}`,
      value: step.toolName || '',
      placeholder: 'Filter or type MCP tool name',
      onInput: () => { step.toolName = toolIn.value.trim(); cb.onCanvasSync(); },
    });
    const dl = h('datalist', { id: `mx-mcp-tools-${idx}` }, getTools().map((name) => h('option', { value: name })));

    const errEl = h('span', { className: 'mx-tag', dataset: { tone: 'danger' }, hidden: true });
    const argsIn = h('textarea', {
      className: 'mx-textarea mx-mono',
      rows: 4,
      value: JSON.stringify(step.args || {}, null, 2),
      onInput: () => {
        try { step.args = JSON.parse(argsIn.value || '{}'); errEl.hidden = true; }
        catch (e) { errEl.textContent = e instanceof Error ? e.message : 'Invalid JSON'; errEl.hidden = false; }
      },
    });
    host.append(lbl('MCP Server', srvSel), lbl('Tool Name', h('div', null, toolIn, dl)), lbl('Arguments (JSON)', argsIn), errEl);
    return;
  }

  const modeSel = mkSel([['agent', 'agent (inline step)'], ['subagent', 'subagent (isolated report)']], step.kind === 'subagent' ? 'subagent' : 'agent');
  modeSel.addEventListener('change', () => { step.kind = modeSel.value; cb.onCanvasSync(); });
  const roleSel = mkSel([['coder', 'coder'], ['planner', 'planner'], ['reviewer', 'reviewer']], step.role || 'coder');
  roleSel.addEventListener('change', () => { step.role = roleSel.value; cb.onCanvasSync(); });
  const provSel = mkSel(PROVIDERS.map((p) => [p, p]), PROVIDERS.includes(step.provider) ? step.provider : 'anthropic');
  const modelSel = h('select', { className: 'mx-select mx-mono' });
  syncAutomationModelSelect(modelSel, state.modelsByProv, provSel.value, step.modelId);
  step.provider = provSel.value; step.modelId = modelSel.value;
  provSel.addEventListener('change', () => { step.provider = provSel.value; syncAutomationModelSelect(modelSel, state.modelsByProv, provSel.value); step.modelId = modelSel.value; cb.onCanvasSync(); });
  modelSel.addEventListener('change', () => { step.modelId = modelSel.value; cb.onCanvasSync(); });

  const thinkSel = mkSel([['auto', 'auto'], ['off', 'off'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'max']], step.thinkingLevel || 'auto');
  thinkSel.addEventListener('change', () => { step.thinkingLevel = thinkSel.value === 'auto' ? undefined : thinkSel.value; cb.onCanvasSync(); });
  const promptIn = h('textarea', { className: 'mx-textarea', rows: 5, value: step.prompt || '', placeholder: 'Instructions for the agent...', onInput: () => { step.prompt = promptIn.value; cb.onCanvasSync(); } });
  const chips = h('div', { className: 'mx-studio-var-chips' }, ['{{input}}', ...state.draft.steps.slice(0, idx).map((s) => `{{steps.${s.id}.output}}`)].map((token) =>
    h('button', {
      className: 'mx-studio-var-chip',
      type: 'button',
      textContent: token,
      onClick: () => { promptIn.value += (promptIn.value ? '\n' : '') + token; step.prompt = promptIn.value; cb.onCanvasSync(); },
    }),
  ));

  host.append(
    lbl('Agent Mode', modeSel), lbl('Role', roleSel), lbl('Provider', provSel), lbl('Model', modelSel), lbl('Thinking Level', thinkSel),
    lbl('Prompt', promptIn), chips,
    mxSwitch({ label: 'Create Review Tasks from output', checked: step.createReviewTasks, onChange: (v) => { step.createReviewTasks = v; } }),
  );
}
