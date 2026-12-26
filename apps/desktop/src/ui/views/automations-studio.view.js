/** @fileoverview Full-page Automation Studio (`Builder`, `Runs inbox`, `Schedules`, `Templates`). */
import { h } from '../components/core/dom.js';
import { icon } from '../components/core/icon.js';
import { mxButton, mxTabs } from '../components/core/mx-primitives.js';
import { openMxConfirmDialog } from '../components/core/mx-overlays.js';
import { renderSafeMarkdown } from '../components/core/markdown-renderer.js';
import { loadAutomationModels, renderAutomationsInboxPane, startMacroRunningStatus } from '../components/automations/automations-inbox-tab.js';
import { renderStudioCanvas } from '../components/automations/automation-studio-canvas.js';
import { renderStudioInspector } from '../components/automations/automation-studio-inspector.js';
import { openSimpleScheduleModal } from '../components/automations/simple-schedule-modal.js';

const getLocalTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

const cloneWf = (wf) => ({ ...wf, steps: (wf.steps || []).map((s) => ({ ...s, args: s.args ? { ...s.args } : undefined })) });
const blankWorkflow = (scope = 'workspace') => ({
  id: '', name: 'New Workflow', kind: 'macro', scope, description: '',
  isolation: 'shared', maxBudgetUsd: 0.25, maxSteps: 6,
  createdAt: '', updatedAt: '',
  steps: [{ id: 'step-1', kind: 'shell', command: 'git status --short', when: 'always' }],
});

/** Mounts the full-page Automation Studio into `container`. */
export async function mountAutomationsStudioView(container, ctx) {
  const rail = h('aside', { className: 'mx-studio-rail' });
  const canvas = h('section', { className: 'mx-studio-canvas' });
  const inspector = h('aside', { className: 'mx-studio-inspector' });
  const grid = h('div', { className: 'mx-studio-grid' }, rail, canvas, inspector);
  const inboxHost = h('div', { className: 'mx-studio-inbox', hidden: true });
  const bar = h('header', { className: 'mx-studio-bar' });
  container.replaceChildren(h('div', { className: 'mx-studio' }, bar, grid, inboxHost));

  const state = {
    tab: 'builder', hasWorkspace: Boolean(ctx?.state?.workspaceDir), workflows: [], schedules: [], mcpServers: [], modelsByProv: new Map(),
    draft: blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global'),
    scheduleDraft: { id: undefined, enabled: false, cronExpr: '0 9 * * 1-5', timezone: getLocalTz(), missedRunPolicy: 'skip' },
    selectedKey: '__trigger__', showYaml: false,
    runHost: h('div', { hidden: true }),
  };

  const syncScheduleDraft = (wfId) => {
    const sc = state.schedules.find((s) => s.workflowId === wfId);
    state.scheduleDraft = sc
      ? { id: sc.id, enabled: Boolean(sc.enabled), cronExpr: sc.cronExpr || '0 9 * * 1-5', timezone: sc.timezone || getLocalTz(), missedRunPolicy: sc.missedRunPolicy || 'skip' }
      : { id: undefined, enabled: false, cronExpr: '0 9 * * 1-5', timezone: getLocalTz(), missedRunPolicy: 'skip' };
  };

  const loadWorkflowIntoDraft = (wf, keepRunHost = false) => {
    state.draft = cloneWf(wf);
    state.selectedKey = '__trigger__';
    if (!keepRunHost) state.runHost.hidden = true;
    syncScheduleDraft(wf.id);
  };

  const paintRail = () => {
    const newBtn = mxButton({
      label: 'New workflow',
      iconName: 'add',
      variant: 'primary',
      size: 'sm',
      onClick: () => {
        state.draft = blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global');
        syncScheduleDraft('');
        state.selectedKey = '__trigger__';
        state.runHost.hidden = true;
        paintAll();
      },
    });
    const quickSchedBtn = mxButton({
      label: 'Scheduled prompt',
      iconName: 'clock',
      size: 'sm',
      onClick: () => openSimpleScheduleModal(ctx, {
        hasWorkspace: state.hasWorkspace,
        modelsByProv: state.modelsByProv,
        onCreated: (wfId) => reloadData(wfId),
      }),
    });
    rail.replaceChildren(
      newBtn,
      quickSchedBtn,
      h('span', { className: 'mx-field-label' }, `Workflows (${state.workflows.length})`),
      ...state.workflows.map((wf) => {
        const hasSched = state.schedules.some((s) => s.workflowId === wf.id && s.enabled);
        return h('button', {
          className: 'mx-studio-rail-item',
          type: 'button',
          'aria-current': state.draft.id === wf.id ? 'page' : undefined,
          onClick: () => { loadWorkflowIntoDraft(wf); paintAll(); },
        },
          h('span', { className: 'mx-inline-actions' }, hasSched ? icon('clock', { size: 16 }) : null, h('strong', null, wf.name)),
          h('span', { className: 'mx-meta-line' }, `${wf.kind} · ${wf.steps?.length || 0} step(s)`),
        );
      }),
    );
  };

  const paintCanvas = () => renderStudioCanvas(canvas, state, {
    onSelect: (k) => { state.selectedKey = k; paintCanvas(); paintInspector(); },
    onMutate: () => { paintCanvas(); paintInspector(); },
  });

  const paintInspector = () => renderStudioInspector(inspector, state, {
    onCanvasSync: () => { paintCanvas(); paintRail(); },
    onRerender: () => { paintCanvas(); paintInspector(); },
  });

  const runInputIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Optional {{input}}...' });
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
          timezone: state.scheduleDraft.timezone || getLocalTz(),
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
    btn.disabled = true; btn.textContent = 'Running...';
    const stopStatus = startMacroRunningStatus(state.runHost, state.draft.name || 'Workflow');
    state.runHost.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    try {
      const saved = await saveCurrent(true);
      if (!saved) return;
      const res = await ctx.invokeIpc('automations:runWorkflow', { workflowId: saved.id, input: runInputIn.value.trim() || undefined, nodeId: ctx?.state?.selectedNodeId || undefined, workspaceId: ctx?.state?.workspaceId });
      stopStatus();
      const stepsOut = Array.isArray(res?.stepResults) && res.stepResults.length ? res.stepResults : null;
      const fullSummary = stepsOut
        ? stepsOut.map((s) => `[${s.stepId}:${s.status}] ${s.output || ''}`).join('\n\n')
        : (res?.summary || '');
      const continueBtn = mxButton({
        label: 'Continue in Chat',
        size: 'sm',
        onClick: async () => {
          continueBtn.disabled = true;
          try {
            const promoted = await ctx.invokeIpc('automations:promoteRunToChat', {
              workflowName: saved.name,
              summary: fullSummary,
              workspaceId: ctx?.state?.workspaceId,
            });
            if (promoted?.mode === 'project' && promoted.nodeId) await ctx?.openNodeHarness?.(promoted.nodeId, promoted.title);
            else if (promoted?.conversationId) await ctx?.openQuickChatHarness?.(promoted.conversationId, promoted.title);
          } catch (e) {
            ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error');
            if (continueBtn.isConnected) continueBtn.disabled = false;
          }
        },
      });
      const outWrap = h('div', { className: 'mx-studio-run-out' },
        stepsOut ? stepsOut.map((s) => h('div', { className: 'mx-mem-md-body' },
          h('div', { className: 'mx-meta-line mx-tabular' }, `[${s.stepId}:${s.status}] · $${Number(s.costUsd ?? 0).toFixed(4)} · ${s.tokens ?? 0} tok`),
          renderSafeMarkdown(s.output || '(no output)'),
        )) : renderSafeMarkdown(res?.summary || `Status: ${res?.status || 'COMPLETED'}`),
        h('div', { className: 'mx-tool-head' },
          h('div', { className: 'mx-meta-line mx-tabular' }, `Status: ${res?.status} · Cost: $${Number(res?.costUsd ?? 0).toFixed(4)} · Tokens: ${res?.totalTokens ?? 0} · ${res?.durationMs ?? 0}ms`),
          continueBtn,
        ),
      );
      state.runHost.replaceChildren(outWrap);
      state.runHost.hidden = false;
      ctx?.refreshTopTelemetry?.();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      stopStatus();
      if (btn.isConnected) { btn.disabled = false; btn.replaceChildren(icon('play', { size: 16 }), 'Test run'); }
    }
  };

  const setTab = (t) => {
    state.tab = t;
    const isB = t === 'builder';
    grid.hidden = !isB;
    inboxHost.hidden = isB;
    if (!isB) void renderAutomationsInboxPane(inboxHost, ctx, () => reloadData(), t);
  };

  const testBtn = mxButton({ label: 'Test run', iconName: 'play', size: 'sm', onClick: () => { void runCurrent(testBtn); } });
  const yamlBtn = mxButton({ label: 'YAML', size: 'sm', onClick: () => { state.showYaml = !state.showYaml; yamlBtn.setAttribute('aria-pressed', String(state.showYaml)); paintInspector(); } });

  bar.append(
    h('div', { className: 'mx-tool-meta' },
      h('h1', { className: 'mx-title' }, 'Automations'),
      mxTabs({
        value: 'builder',
        items: [['builder', 'Builder'], ['inbox', 'Runs inbox'], ['schedules', 'Schedules'], ['templates', 'Templates']],
        onChange: setTab,
      }),
    ),
    h('div', { className: 'mx-tool-actions' },
      runInputIn,
      yamlBtn,
      mxButton({ label: 'Save', variant: 'primary', size: 'sm', onClick: () => void saveCurrent().catch((e) => ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error')) }),
      testBtn,
      mxButton({
        label: 'Delete',
        variant: 'danger',
        size: 'sm',
        onClick: () => {
          if (!state.draft.id) return;
          openMxConfirmDialog({
            title: 'Delete workflow',
            message: `Delete "${state.draft.name}" and any attached schedule?`,
            confirmLabel: 'Delete',
            destructive: true,
            onConfirm: async () => {
              await ctx.invokeIpc('automation:delete', { automationId: state.draft.id });
              if (state.scheduleDraft.id) await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: state.scheduleDraft.id });
              ctx?.showToast?.(`Deleted "${state.draft.name}"`);
              state.draft = blankWorkflow(ctx?.state?.workspaceDir ? 'workspace' : 'global');
              await reloadData();
            },
          });
        },
      }),
    ),
  );

  await reloadData();
}
