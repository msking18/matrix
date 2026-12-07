/** @fileoverview Right-hand Node Inspector (Trigger + Cron, Shell, Agent, MCP) for Automation Studio. */
import { addOpts, mk, PROVIDERS } from './dag-workbench-drawer.js';
import { syncAutomationModelSelect } from './automations-inbox-tab.js';

const CRON_PRESETS = [
  ['custom', 'Custom cron expression'],
  ['*/15 * * * *', 'Every 15 minutes (*/15 * * * *)'],
  ['0 * * * *', 'Hourly (0 * * * *)'],
  ['0 9 * * *', 'Daily at 9:00 AM (0 9 * * *)'],
  ['0 9 * * 1-5', 'Weekdays at 9:00 AM (0 9 * * 1-5)'],
];

const lbl = (text, node) => {
  const wrap = mk('label', null, null, { display: 'flex', flexDirection: 'column', gap: '4px' });
  wrap.append(mk('span', 'field-label', text, { marginBottom: '0', fontSize: '11px' }), node);
  return wrap;
};

const chk = (text, checked, onChange) => {
  const wrap = mk('label', null, null, { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' });
  const cb = mk('input', null, null, null, { type: 'checkbox', checked: Boolean(checked) });
  cb.addEventListener('change', () => onChange(cb.checked));
  wrap.append(cb, mk('span', null, text));
  return wrap;
};

/** Formats a lightweight YAML preview of the workflow draft. */
export function formatWorkflowYamlPreview(wf) {
  const lines = [`id: ${wf.id || '(auto)'}`, `name: ${wf.name}`, `kind: ${wf.kind}`, `scope: ${wf.scope}`, `isolation: ${wf.isolation}`, `maxBudgetUsd: ${wf.maxBudgetUsd ?? 0}`, 'steps:'];
  for (const s of wf.steps) {
    lines.push(`  - id: ${s.id}`, `    kind: ${s.kind}`, `    when: ${s.when || 'always'}`);
    if (s.kind === 'shell') lines.push(`    command: ${JSON.stringify(s.command || '')}`, ...(s.background ? ['    background: true'] : []));
    else if (s.kind === 'mcp') lines.push(`    serverId: ${s.serverId || ''}`, `    toolName: ${s.toolName || ''}`, `    args: ${JSON.stringify(s.args || {})}`);
    else lines.push(`    role: ${s.role || 'coder'}`, `    provider: ${s.provider || 'anthropic'}`, `    modelId: ${s.modelId || ''}`, `    prompt: ${JSON.stringify(s.prompt || '')}`);
  }
  return lines.join('\n');
}

function renderTriggerInspector(host, state, cb) {
  const wf = state.draft, sched = state.scheduleDraft;
  const nameIn = mk('input', 'input', null, null, { value: wf.name || '', placeholder: 'Workflow name' });
  nameIn.addEventListener('input', () => { wf.name = nameIn.value; cb.onCanvasSync(); });
  const kindSel = addOpts(mk('select', 'select'), [['macro', 'macro (quick /macro:<id>)'], ['automation', 'automation (background/scheduled)']]);
  kindSel.value = wf.kind || 'macro';
  kindSel.addEventListener('change', () => { wf.kind = kindSel.value; cb.onCanvasSync(); });
  const scopeOpts = state.hasWorkspace
    ? [['workspace', 'workspace (.matrix/)'], ['global', 'global (~/.matrix/)']]
    : [['global', 'global (~/.matrix/)'], ['workspace', 'workspace (open a project first)']];
  const scopeSel = addOpts(mk('select', 'select'), scopeOpts);
  if (!state.hasWorkspace) {
    if (wf.scope === 'workspace') wf.scope = 'global';
    const wsOpt = Array.from(scopeSel.options).find((o) => o.value === 'workspace');
    if (wsOpt) wsOpt.disabled = true;
  }
  scopeSel.value = wf.scope || (state.hasWorkspace ? 'workspace' : 'global');
  scopeSel.addEventListener('change', () => { wf.scope = scopeSel.value; cb.onCanvasSync(); });
  const isoSel = addOpts(mk('select', 'select'), [['shared', 'shared'], ['read-only', 'read-only'], ['worktree', 'worktree']]);
  isoSel.value = wf.isolation || 'shared';
  isoSel.addEventListener('change', () => { wf.isolation = isoSel.value; cb.onCanvasSync(); });
  const descIn = mk('input', 'input', null, null, { value: wf.description || '', placeholder: 'What does this automation do?' });
  descIn.addEventListener('input', () => { wf.description = descIn.value; });
  const inPrompt = mk('input', 'input', null, null, { value: wf.inputPrompt || '', placeholder: 'Optional prompt label for {{input}}' });
  inPrompt.addEventListener('input', () => { wf.inputPrompt = inPrompt.value; });
  const budgetIn = mk('input', 'input mono', null, null, { type: 'number', step: '0.05', min: '0', value: String(wf.maxBudgetUsd ?? 0.25) });
  budgetIn.addEventListener('input', () => { wf.maxBudgetUsd = Math.max(0, Number(budgetIn.value) || 0); });

  host.append(mk('strong', null, '⚡ Trigger & Workflow Settings', { fontSize: '12.5px' }), lbl('Name', nameIn), lbl('Kind', kindSel), lbl('Scope', scopeSel), lbl('Isolation', isoSel), lbl('Description', descIn), lbl('Input Prompt ({{input}})', inPrompt), lbl('Max Budget (USD, 0 = uncapped)', budgetIn));

  // Coupled Cron Schedule section
  const schedBox = mk('div', 'card', null, { padding: '10px', display: 'flex', flexDirection: 'column', gap: '8px', background: 'rgba(245, 158, 11, 0.06)' });
  schedBox.append(chk('Enable Cron Schedule (run automatically)', sched.enabled, (v) => { sched.enabled = v; cb.onRerender(); }));
  if (sched.enabled) {
    const preSel = addOpts(mk('select', 'select'), CRON_PRESETS);
    preSel.value = CRON_PRESETS.some(([k]) => k === sched.cronExpr) ? sched.cronExpr : 'custom';
    const cronIn = mk('input', 'input mono', null, null, { value: sched.cronExpr || '0 9 * * 1-5', placeholder: 'e.g. 0 9 * * 1-5' });
    const cronHint = mk('div', 'mono', '', { fontSize: '10.5px' });
    const syncCronHint = () => {
      const ok = /^[\d*/,-]+(\s+[\d*/,-]+){4}$/.test((cronIn.value || '').trim());
      cronHint.textContent = ok ? '✓ Valid 5-field cron (min hr dom mon dow)' : '✗ Expected 5 space-separated fields: min hr dom mon dow';
      cronHint.style.color = ok ? '#4ade80' : '#f87171';
    };
    syncCronHint();
    preSel.addEventListener('change', () => { if (preSel.value !== 'custom') { sched.cronExpr = preSel.value; cronIn.value = preSel.value; syncCronHint(); cb.onCanvasSync(); } });
    cronIn.addEventListener('input', () => { sched.cronExpr = cronIn.value; syncCronHint(); cb.onCanvasSync(); });
    const missSel = addOpts(mk('select', 'select'), [['skip', 'skip missed runs'], ['catch_up_once', 'catch_up_once on startup']]);
    missSel.value = sched.missedRunPolicy || 'skip';
    missSel.addEventListener('change', () => { sched.missedRunPolicy = missSel.value; });
    schedBox.append(lbl('Schedule Preset', preSel), lbl('Cron Expression', cronIn), cronHint, lbl('Missed-Run Policy', missSel));
  }
  host.appendChild(schedBox);
}

/** Renders the inspector panel for the currently selected Trigger or Step node. */
export function renderStudioInspector(host, state, cb) {
  host.replaceChildren();
  if (state.showYaml) {
    host.append(mk('strong', null, 'YAML Preview (Read-Only)', { fontSize: '12.5px' }), mk('pre', 'wb-terminal-out', formatWorkflowYamlPreview(state.draft), { maxHeight: '100%', flex: '1 1 auto' }));
    return;
  }
  if (state.selectedKey === '__trigger__') { renderTriggerInspector(host, state, cb); return; }

  const idx = Number(state.selectedKey);
  const step = state.draft.steps[idx];
  if (!step) { host.appendChild(mk('div', 'muted', 'Select a node on the canvas to configure it.')); return; }

  const idIn = mk('input', 'input mono', null, null, { value: step.id || '' });
  idIn.addEventListener('input', () => { step.id = idIn.value.trim() || `step-${idx + 1}`; cb.onCanvasSync(); });
  const whenSel = addOpts(mk('select', 'select'), [['always', 'always'], ['on_success', 'on_success'], ['on_non_empty', 'on_non_empty']]);
  whenSel.value = step.when || 'always';
  whenSel.addEventListener('change', () => { step.when = whenSel.value; cb.onCanvasSync(); });
  host.append(mk('strong', null, `Step #${idx + 1} · ${step.kind.toUpperCase()}`, { fontSize: '12.5px' }), lbl('Step ID', idIn), lbl('Run Condition (when)', whenSel));

  if (step.kind === 'shell') {
    const cmdIn = mk('textarea', 'textarea mono', null, null, { rows: 4, value: step.command || '', placeholder: 'e.g. git status --short' });
    cmdIn.addEventListener('input', () => { step.command = cmdIn.value; cb.onCanvasSync(); });
    host.append(lbl('Shell Command (0 tokens · no model)', cmdIn), chk('Run in background (daemon)', step.background, (v) => { step.background = v; cb.onCanvasSync(); }));
    return;
  }

  if (step.kind === 'mcp') {
    const servers = state.mcpServers || [];
    const srvOpts = servers.map((s) => [s.serverId, `${s.serverId}${s.scope ? ` (${s.scope})` : ''}`]);
    if (step.serverId && !servers.some((s) => s.serverId === step.serverId)) srvOpts.unshift([step.serverId, step.serverId]);
    if (!srvOpts.length) srvOpts.push(['', '(no MCP servers registered)']);
    const srvSel = addOpts(mk('select', 'select mono'), srvOpts);
    srvSel.value = step.serverId || srvOpts[0][0];
    if (!step.serverId && srvSel.value) { step.serverId = srvSel.value; cb.onCanvasSync(); }

    const toolWrap = mk('div', 'auto-tool-wrap');
    const toolIn = mk('input', 'input mono', null, null, { value: step.toolName || '', placeholder: 'Filter or type MCP tool name' });
    const toolDrop = mk('div', 'auto-tool-drop', null, { display: 'none' });
    const getTools = () => {
      const srv = servers.find((s) => s.serverId === step.serverId);
      return [...new Set([...(srv?.pinnedTools || []), ...(srv?.manualTools || [])].map((t) => t.name).filter(Boolean))];
    };
    const paintDrop = (filter = '') => {
      const q = filter.trim().toLowerCase();
      const hits = getTools().filter((n) => !q || n.toLowerCase().includes(q));
      if (!hits.length) { toolDrop.style.display = 'none'; return; }
      toolDrop.replaceChildren(...hits.map((name) => {
        const b = mk('button', 'auto-tool-opt mono', name, null, { type: 'button' });
        b.onmousedown = (ev) => { ev.preventDefault(); toolIn.value = name; step.toolName = name; toolDrop.style.display = 'none'; cb.onCanvasSync(); };
        return b;
      }));
      toolDrop.style.display = 'block';
    };
    toolIn.addEventListener('focus', () => paintDrop(''));
    toolIn.addEventListener('blur', () => { toolDrop.style.display = 'none'; });
    srvSel.addEventListener('change', () => { step.serverId = srvSel.value; cb.onCanvasSync(); });
    toolIn.addEventListener('input', () => { step.toolName = toolIn.value.trim(); paintDrop(toolIn.value); cb.onCanvasSync(); });
    toolWrap.append(toolIn, toolDrop);

    const errEl = mk('div', 'muted', '', { fontSize: '11px', color: '#f87171', display: 'none' });
    const argsIn = mk('textarea', 'textarea mono', null, null, { rows: 4, value: JSON.stringify(step.args || {}, null, 2) });
    argsIn.addEventListener('input', () => {
      try { step.args = JSON.parse(argsIn.value || '{}'); errEl.style.display = 'none'; }
      catch (e) { errEl.textContent = e instanceof Error ? e.message : 'Invalid JSON'; errEl.style.display = 'block'; }
    });
    host.append(lbl('MCP Server', srvSel), lbl('Tool Name', toolWrap), lbl('Arguments (JSON)', argsIn), errEl);
    return;
  }

  // Agent / Sub-Agent step
  const modeSel = addOpts(mk('select', 'select'), [['agent', 'agent (inline step)'], ['subagent', 'subagent (isolated report)']]);
  modeSel.value = step.kind === 'subagent' ? 'subagent' : 'agent';
  modeSel.addEventListener('change', () => { step.kind = modeSel.value; cb.onCanvasSync(); });
  const roleSel = addOpts(mk('select', 'select'), [['coder', 'coder'], ['planner', 'planner'], ['reviewer', 'reviewer']]);
  roleSel.value = step.role || 'coder';
  roleSel.addEventListener('change', () => { step.role = roleSel.value; cb.onCanvasSync(); });
  const provSel = addOpts(mk('select', 'select'), PROVIDERS.map((p) => [p, p]));
  provSel.value = PROVIDERS.includes(step.provider) ? step.provider : 'anthropic';
  const modelSel = mk('select', 'select mono');
  syncAutomationModelSelect(modelSel, state.modelsByProv, provSel.value, step.modelId);
  step.provider = provSel.value; step.modelId = modelSel.value;
  provSel.addEventListener('change', () => { step.provider = provSel.value; syncAutomationModelSelect(modelSel, state.modelsByProv, provSel.value); step.modelId = modelSel.value; cb.onCanvasSync(); });
  modelSel.addEventListener('change', () => { step.modelId = modelSel.value; cb.onCanvasSync(); });

  const promptIn = mk('textarea', 'textarea', null, null, { rows: 5, value: step.prompt || '', placeholder: 'Instructions for the agent...' });
  promptIn.addEventListener('input', () => { step.prompt = promptIn.value; cb.onCanvasSync(); });
  const chips = mk('div', 'auto-var-chips');
  for (const token of ['{{input}}', ...state.draft.steps.slice(0, idx).map((s) => `{{steps.${s.id}.output}}`)]) {
    const chip = mk('button', 'auto-var-chip mono', token, null, { type: 'button' });
    chip.onclick = () => { promptIn.value += (promptIn.value ? '\n' : '') + token; step.prompt = promptIn.value; cb.onCanvasSync(); };
    chips.appendChild(chip);
  }
  host.append(lbl('Agent Mode', modeSel), lbl('Role', roleSel), lbl('Provider', provSel), lbl('Model', modelSel), lbl('Prompt', promptIn), chips, chk('Create #4 Review Tasks from output', step.createReviewTasks, (v) => { step.createReviewTasks = v; }));
}
