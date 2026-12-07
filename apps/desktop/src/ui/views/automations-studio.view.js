/** @fileoverview Full-page node-based Automation Studio (`Builder` + `Templates & Inbox`). */
import { mk } from '../components/dag-workbench-drawer.js';
import { renderSafeMarkdown } from '../components/markdown-renderer.js';
import { loadAutomationModels, renderAutomationsInboxPane, startMacroRunningStatus } from '../components/automations-inbox-tab.js';
import { renderStudioCanvas } from '../components/automation-studio-canvas.js';
import { renderStudioInspector } from '../components/automation-studio-inspector.js';

const cloneWf = (wf) => ({ ...wf, steps: (wf.steps || []).map((s) => ({ ...s, args: s.args ? { ...s.args } : undefined })) });
const blankWorkflow = (scope = 'workspace') => ({
  id: '', name: 'New Workflow', kind: 'macro', scope, description: '',
  isolation: 'shared', maxBudgetUsd: 0.25, maxSteps: 6,
  createdAt: '', updatedAt: '',
  steps: [{ id: 'step-1', kind: 'shell', command: 'git status --short', when: 'always' }],
});

/** Mounts the full-page Automation Studio into `container`. */
export async function mountAutomationsStudioView(container, ctx) {
  const root = mk('div', 'auto-studio');
  const bar = mk('div', 'auto-studio-bar');
  const grid = mk('div', 'auto-studio-grid');
  const rail = mk('aside', 'auto-studio-rail');
  const canvas = mk('section', 'auto-canvas');
  const inspector = mk('aside', 'auto-inspector');
  const inboxHost = mk('div', 'view-stack', null, { display: 'none', flex: '1 1 auto', overflowY: 'auto', minHeight: '0' });
  grid.append(rail, canvas, inspector);
  root.append(bar, grid, inboxHost);
  container.replaceChildren(root);

  const state = {
    tab: 'builder', hasWorkspace: Boolean(ctx?.state?.workspaceDir), workflows: [], schedules: [], mcpServers: [], modelsByProv: new Map(),
    draft: blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global'),
    scheduleDraft: { id: undefined, enabled: false, cronExpr: '0 9 * * 1-5', missedRunPolicy: 'skip' },
    selectedKey: '__trigger__', showYaml: false,
    runHost: mk('div', 'view-stack', null, { display: 'none', gap: '6px', width: '100%', maxWidth: '860px', margin: '16px auto 0' }),
  };

  const syncScheduleDraft = (wfId) => {
    const sc = state.schedules.find((s) => s.workflowId === wfId);
    state.scheduleDraft = sc
      ? { id: sc.id, enabled: Boolean(sc.enabled), cronExpr: sc.cronExpr || '0 9 * * 1-5', missedRunPolicy: sc.missedRunPolicy || 'skip' }
      : { id: undefined, enabled: false, cronExpr: '0 9 * * 1-5', missedRunPolicy: 'skip' };
  };

  const loadWorkflowIntoDraft = (wf, keepRunHost = false) => {
    state.draft = cloneWf(wf);
    state.selectedKey = '__trigger__';
    if (!keepRunHost) state.runHost.style.display = 'none';
    syncScheduleDraft(wf.id);
  };

  const paintRail = () => {
    const newBtn = mk('button', 'btn btn-sm btn-primary', '+ New Workflow', null, {
      type: 'button',
      onclick: () => {
        state.draft = blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global');
        syncScheduleDraft('');
        state.selectedKey = '__trigger__';
        state.runHost.style.display = 'none';
        paintAll();
      },
    });
    rail.replaceChildren(newBtn, mk('span', 'field-label', `Workflows (${state.workflows.length})`, { marginTop: '4px', marginBottom: '0' }));
    for (const wf of state.workflows) {
      const hasSched = state.schedules.some((s) => s.workflowId === wf.id && s.enabled);
      const item = mk('button', `auto-rail-item${state.draft.id === wf.id ? ' is-active' : ''}`, null, null, { type: 'button' });
      item.onclick = () => { loadWorkflowIntoDraft(wf); paintAll(); };
      item.append(
        mk('strong', null, `${hasSched ? '⏰ ' : ''}${wf.name}`, { fontSize: '12px', color: 'var(--text-primary)' }),
        mk('span', 'mono muted', `${wf.kind} · ${wf.steps?.length || 0} step(s)`, { fontSize: '10.5px' }),
      );
      rail.appendChild(item);
    }
  };

  const paintCanvas = () => renderStudioCanvas(canvas, state, {
    onSelect: (k) => { state.selectedKey = k; paintCanvas(); paintInspector(); },
    onMutate: () => { paintCanvas(); paintInspector(); },
  });

  const paintInspector = () => renderStudioInspector(inspector, state, {
    onCanvasSync: () => { paintCanvas(); paintRail(); },
    onRerender: () => { paintCanvas(); paintInspector(); },
  });

  const runInputIn = mk('input', 'input mono', null, { width: '175px', padding: '4px 8px', fontSize: '11.5px' }, { placeholder: 'Optional {{input}}...' });
  const paintAll = () => { runInputIn.placeholder = state.draft.inputPrompt || 'Optional {{input}}...'; paintRail(); paintCanvas(); paintInspector(); };

  const reloadData = async (preserveId, keepRunHost = false) => {
    state.hasWorkspace = Boolean(ctx?.state?.workspaceDir);
    const [wfRes, scRes, models, catRes] = await Promise.all([
      ctx.invokeIpc('automations:listWorkflows', { includeGlobal: true }).catch(() => ({ workflows: [] })),
      ctx.invokeIpc('automations:listSchedules', ctx?.state?.workspaceId ? { workspaceId: ctx.state.workspaceId } : undefined).catch(() => ({ schedules: [] })),
      loadAutomationModels(ctx),
      ctx.invokeIpc('customizations:getCatalog').catch(() => ({ mcpServers: [] })),
    ]);
    state.workflows = wfRes?.workflows || [];
    state.schedules = scRes?.schedules || [];
    state.modelsByProv = models;
    state.mcpServers = catRes?.mcpServers || [];
    const targetId = preserveId ?? state.draft.id;
    const found = targetId ? state.workflows.find((w) => w.id === targetId) : state.workflows[0];
    if (found) loadWorkflowIntoDraft(found, keepRunHost);
    paintAll();
  };

  const saveCurrent = async (keepRunHost = false) => {
    const res = await ctx.invokeIpc('automations:saveWorkflow', { workflow: state.draft, workspaceId: ctx?.state?.workspaceId });
    const saved = res?.workflow;
    if (saved) {
      state.draft = cloneWf(saved);
      if (state.scheduleDraft.enabled) {
        await ctx.invokeIpc('automations:upsertSchedule', {
          id: state.scheduleDraft.id,
          workspaceId: saved.scope === 'global' ? 'global' : ctx?.state?.workspaceId,
          workflowId: saved.id,
          name: `${saved.name} Schedule`,
          cronExpr: state.scheduleDraft.cronExpr || '0 9 * * 1-5',
          enabled: true,
          missedRunPolicy: state.scheduleDraft.missedRunPolicy || 'skip',
          isolation: saved.isolation,
          maxBudgetUsd: saved.maxBudgetUsd,
        });
      } else if (state.scheduleDraft.id) {
        await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: state.scheduleDraft.id });
      }
      ctx?.showToast?.(`Saved "${saved.name}"`);
      await reloadData(saved.id, keepRunHost);
    }
    return saved;
  };

  const runCurrent = async (btn) => {
    btn.disabled = true; btn.textContent = 'Running…';
    const stopStatus = startMacroRunningStatus(state.runHost, state.draft.name || 'Workflow');
    state.runHost.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    try {
      const saved = await saveCurrent(true);
      if (!saved) return;
      const res = await ctx.invokeIpc('automations:runWorkflow', { workflowId: saved.id, input: runInputIn.value.trim() || undefined, nodeId: ctx?.state?.selectedNodeId || undefined, workspaceId: ctx?.state?.workspaceId });
      stopStatus();
      const outWrap = mk('div', 'view-stack', null, { maxHeight: '480px', overflowY: 'auto', gap: '8px', padding: '12px 14px', borderRadius: '8px', background: 'rgba(11, 10, 9, 0.72)', border: '1px solid rgba(247, 244, 239, 0.1)' });
      const stepsOut = Array.isArray(res?.stepResults) && res.stepResults.length ? res.stepResults : null;
      if (stepsOut) {
        for (const s of stepsOut) {
          const blk = mk('div', 'mem-md-body', null, { paddingBottom: '8px', borderBottom: '1px solid rgba(247, 244, 239, 0.08)' });
          blk.append(mk('div', 'mono muted', `[${s.stepId}:${s.status}] · $${Number(s.costUsd ?? 0).toFixed(4)} · ${s.tokens ?? 0} tok`, { fontSize: '10.5px', marginBottom: '4px', color: 'var(--accent-primary-bright)' }), renderSafeMarkdown(s.output || '(no output)'));
          outWrap.appendChild(blk);
        }
      } else outWrap.appendChild(renderSafeMarkdown(res?.summary || `Status: ${res?.status || 'COMPLETED'}`));
      state.runHost.replaceChildren(outWrap, mk('div', 'mono muted', `Status: ${res?.status} · Cost: $${Number(res?.costUsd ?? 0).toFixed(4)} · Tokens: ${res?.totalTokens ?? 0} · ${res?.durationMs ?? 0}ms`, { fontSize: '11px' }));
      state.runHost.style.display = 'flex';
      ctx?.refreshTopTelemetry?.();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      stopStatus();
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '▶ Test Run'; }
    }
  };

  // Top Bar
  const tabBuilder = mk('button', 'btn btn-sm btn-primary', 'Node Builder', null, { type: 'button' });
  const tabInbox = mk('button', 'btn btn-sm', 'Templates & Inbox', null, { type: 'button' });
  const setTab = (t) => {
    state.tab = t;
    const isB = t === 'builder';
    tabBuilder.className = `btn btn-sm${isB ? ' btn-primary' : ''}`;
    tabInbox.className = `btn btn-sm${!isB ? ' btn-primary' : ''}`;
    grid.style.display = isB ? 'grid' : 'none';
    inboxHost.style.display = isB ? 'none' : 'flex';
    if (!isB) void renderAutomationsInboxPane(inboxHost, ctx, () => reloadData());
  };
  tabBuilder.onclick = () => setTab('builder');
  tabInbox.onclick = () => setTab('inbox');

  const yamlBtn = mk('button', 'btn btn-sm', 'YAML', null, { type: 'button', onclick: () => { state.showYaml = !state.showYaml; yamlBtn.classList.toggle('btn-primary', state.showYaml); paintInspector(); } });
  const saveBtn = mk('button', 'btn btn-sm btn-primary', 'Save Workflow', null, { type: 'button', onclick: () => void saveCurrent().catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error')) });
  const testBtn = mk('button', 'btn btn-sm', '▶ Test Run', null, { type: 'button', onclick: () => void runCurrent(testBtn) });
  const delBtn = mk('button', 'btn btn-sm btn-danger', 'Delete', null, {
    type: 'button',
    onclick: async () => {
      if (!state.draft.id) return;
      await ctx.invokeIpc('automation:delete', { automationId: state.draft.id });
      if (state.scheduleDraft.id) await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: state.scheduleDraft.id });
      ctx?.showToast?.(`Deleted "${state.draft.name}"`); state.draft = blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global'); await reloadData();
    },
  });

  const leftBar = mk('div', 'auto-studio-tabs');
  leftBar.append(mk('strong', null, 'Automation Studio ⚡', { fontSize: '14px', marginRight: '8px' }), tabBuilder, tabInbox);
  const rightBar = mk('div', 'auto-studio-actions');
  rightBar.append(runInputIn, yamlBtn, saveBtn, testBtn, delBtn);
  bar.append(leftBar, rightBar);

  await reloadData();
}
