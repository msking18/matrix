/** @fileoverview Starter Templates, Cron Schedules, and Runs Inbox sub-panels for Automations Studio. */
import { h } from '../core/dom.js';
import { mxButton, mxEmptyState, mxStatus } from '../core/mx-primitives.js';

const DEFAULT_MODELS = { anthropic: 'claude-sonnet-4-5', gemini: 'gemini-2.5-pro', openai: 'gpt-4.1', openrouter: 'anthropic/claude-sonnet-4', ollama: 'qwen2.5-coder:14b' };

export async function loadAutomationModels(ctx) {
  const map = new Map();
  try {
    const res = await ctx?.invokeIpc?.('vault:listAvailableModels');
    for (const m of res?.models || []) {
      if (!map.has(m.provider)) map.set(m.provider, []);
      if (!map.get(m.provider).includes(m.modelId)) map.get(m.provider).push(m.modelId);
    }
  } catch { /* fallback to defaults */ }
  return map;
}

export function syncAutomationModelSelect(sel, map, prov, preferred) {
  const list = map.get(prov) || [];
  const ids = list.length ? [...list] : [DEFAULT_MODELS[prov] || 'default'];
  if (preferred && !ids.includes(preferred)) ids.unshift(preferred);
  sel.replaceChildren();
  for (const id of ids) sel.append(h('option', { value: id }, id));
  sel.value = preferred && ids.includes(preferred) ? preferred : ids[0];
}

/** Shows a live "working now" status card in `outBox` with elapsed timer; returns a cleanup fn. */
export function startMacroRunningStatus(outBox, title) {
  const started = Date.now();
  const timer = h('span', { className: 'mx-tag mx-tabular' }, '0.0s');
  const sub = h('div', { className: 'mx-small' }, 'Executing macro / agent steps in the background. Output will appear here when complete.');
  const card = h('div', { className: 'mx-studio-run-out' },
    h('div', { className: 'mx-tool-head' }, mxStatus('active', { text: `Running "${title}"...` }), timer),
    sub,
  );
  outBox.replaceChildren(card);
  outBox.hidden = false;
  const onStep = (ev) => {
    const p = ev?.detail?.payload;
    if (!card.isConnected || !p?.stepId) return;
    sub.textContent = ev.detail.topic === 'automation.step.started'
      ? `Step ${p.index}/${p.total} · Running #${p.stepId} (${p.kind})...`
      : `Step ${p.index}/${p.total} · #${p.stepId} ${p.status || 'DONE'}`;
  };
  window.addEventListener('matrix:automation-event', onStep);
  const id = window.setInterval(() => {
    if (!card.isConnected) { window.clearInterval(id); window.removeEventListener('matrix:automation-event', onStep); return; }
    timer.textContent = `${((Date.now() - started) / 1000).toFixed(1)}s`;
  }, 200);
  return () => { window.clearInterval(id); window.removeEventListener('matrix:automation-event', onStep); };
}

/** Renders Starter Templates, Cron Schedules, or Runs Inbox (`section`: `'all' | 'inbox' | 'schedules' | 'templates'`). */
export async function renderAutomationsInboxPane(host, ctx, onInstalled, section = 'all') {
  host.replaceChildren(h('div', { className: 'mx-small' }, 'Loading automations data...'));
  const wsId = ctx?.state?.workspaceId;
  const [tplRes, schedRes, inboxRes] = await Promise.allSettled([
    section === 'all' || section === 'templates' ? ctx.invokeIpc('automations:listTemplates') : Promise.resolve({ templates: [] }),
    section === 'all' || section === 'schedules' ? ctx.invokeIpc('automations:listSchedules', wsId ? { workspaceId: wsId } : undefined) : Promise.resolve({ schedules: [] }),
    section === 'all' || section === 'inbox' ? ctx.invokeIpc('automations:listInbox', wsId ? { workspaceId: wsId, limit: 20 } : { limit: 20 }) : Promise.resolve({ runs: [] }),
  ]);
  const templates = tplRes.status === 'fulfilled' ? tplRes.value?.templates || [] : [];
  const schedules = schedRes.status === 'fulfilled' ? schedRes.value?.schedules || [] : [];
  const runs = inboxRes.status === 'fulfilled' ? inboxRes.value?.runs || [] : [];

  const nodes = [];

  if (section === 'all' || section === 'inbox') {
    nodes.push(h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' }, h('h2', { className: 'mx-sec-title' }, 'Runs inbox'), h('span', { className: 'mx-tag' }, `${runs.length} runs`)),
      runs.length ? runs.map((r) => h('details', { className: 'mx-tool-row' },
        h('summary', { className: 'mx-tool-head' },
          h('div', { className: 'mx-tool-meta' },
            mxStatus(r.status === 'COMPLETED' ? 'done' : r.status === 'FAILED' ? 'failed' : 'active', { text: r.status || 'RUN' }),
            h('strong', { className: 'mx-mono' }, r.workflowName),
            h('span', { className: 'mx-meta-line mx-tabular' }, `$${Number(r.costUsd).toFixed(4)} · ${r.generatedTaskIds.length} task(s)`),
          ),
          h('div', { className: 'mx-inline-actions' },
            mxButton({
              label: 'Continue in Chat',
              size: 'sm',
              onClick: async (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                try {
                  const res = await ctx.invokeIpc('automations:promoteRunToChat', {
                    runId: r.id,
                    workspaceId: r.workspaceId && r.workspaceId !== 'global' ? r.workspaceId : wsId,
                  });
                  if (res?.mode === 'project' && res.nodeId) await ctx?.openNodeHarness?.(res.nodeId, res.title);
                  else if (res?.conversationId) await ctx?.openQuickChatHarness?.(res.conversationId, res.title);
                } catch (err) {
                  ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
                }
              },
            }),
            !r.readAt ? mxButton({
              label: 'Mark read',
              size: 'sm',
              onClick: async (ev) => { ev.preventDefault(); await ctx.invokeIpc('automations:markInboxRead', { runId: r.id }); await renderAutomationsInboxPane(host, ctx, onInstalled, section); },
            }) : h('span', { className: 'mx-tag' }, 'Read'),
          ),
        ),
        h('pre', { className: 'mx-swarm-preview' }, r.summary || '(no summary)'),
        h('div', { className: 'mx-meta-line mx-tabular' }, `Tokens: ${r.totalTokens ?? 0} · Duration: ${r.durationMs ?? 0}ms · ${r.completedAt ? new Date(r.completedAt).toLocaleString() : ''}`),
      )) : mxEmptyState({ title: 'No automation runs yet', description: 'Run a workflow or wait for a scheduled trigger to see output here.' }),
    ));
  }

  if (section === 'all' || section === 'schedules') {
    nodes.push(h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' }, h('h2', { className: 'mx-sec-title' }, 'Schedules'), h('span', { className: 'mx-tag' }, `${schedules.length} active`)),
      schedules.length ? schedules.map((s) => h('div', { className: 'mx-list-row' },
        h('div', { className: 'mx-field' },
          h('span', { className: 'mx-mono' }, `${s.name} [${s.cronExpr} · ${s.timezone || 'UTC'}] -> ${s.workflowId} (${s.missedRunPolicy})`),
          h('span', { className: 'mx-meta-line' }, `Next: ${s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : '—'} · Last: ${s.lastRunAt ? new Date(s.lastRunAt).toLocaleString() : 'never'}`),
        ),
        mxButton({
          label: 'Delete',
          variant: 'danger',
          size: 'sm',
          onClick: async () => { await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: s.id }); await renderAutomationsInboxPane(host, ctx, onInstalled, section); },
        }),
      )) : mxEmptyState({ title: 'No cron schedules', description: 'Enable a cron schedule on any workflow trigger in the Builder tab.' }),
    ));
  }

  if (section === 'all' || section === 'templates') {
    nodes.push(h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' }, h('h2', { className: 'mx-sec-title' }, 'Starter templates'), h('span', { className: 'mx-tag' }, `${templates.length} templates`)),
      templates.length ? templates.map((t) => h('div', { className: 'mx-list-row' },
        h('div', { className: 'mx-field' },
          h('strong', { className: 'mx-mono' }, `${t.name} (${t.kind})`),
          h('span', { className: 'mx-small' }, t.description),
        ),
        mxButton({
          label: 'Install',
          variant: 'primary',
          size: 'sm',
          onClick: async () => {
            await ctx.invokeIpc('automations:installTemplate', { templateId: t.id, workspaceId: wsId });
            ctx?.showToast?.(`Installed template "${t.name}"`);
            await onInstalled?.();
          },
        }),
      )) : mxEmptyState({ title: 'No templates available', description: 'Built-in starter templates will appear here.' }),
    ));
  }

  host.replaceChildren(h('div', { className: 'mx-tools-pane' }, nodes));
}
