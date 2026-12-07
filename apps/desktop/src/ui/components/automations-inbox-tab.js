/** @fileoverview Starter Templates, Cron Schedules, and Runs Inbox sub-panel for Automations modal. */
const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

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
  for (const id of ids) sel.append(Object.assign(document.createElement('option'), { value: id, textContent: id }));
  sel.value = preferred && ids.includes(preferred) ? preferred : ids[0];
}

/** Shows a live "working now" status card in `outBox` with elapsed timer; returns a cleanup fn. */
export function startMacroRunningStatus(outBox, title) {
  const started = Date.now();
  const card = el('div', 'card', null, null, {
    padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '4px',
    background: 'rgba(245, 158, 11, 0.08)', borderColor: 'rgba(245, 158, 11, 0.38)',
  });
  const top = el('div', '', null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' });
  const timer = el('span', 'mono muted', '0.0s', null, { fontSize: '11px' });
  top.append(el('strong', '', `⏳ Working on "${title}"…`, null, { fontSize: '12.5px', color: 'var(--accent-primary-bright)' }), timer);
  const sub = el('div', 'muted', 'Executing macro / agent steps in the background. Output will appear here when complete.', null, { fontSize: '11.5px' });
  card.append(top, sub);
  outBox.replaceChildren(card);
  outBox.style.display = 'flex';
  const onStep = (ev) => {
    const p = ev?.detail?.payload;
    if (!card.isConnected || !p?.stepId) return;
    sub.textContent = ev.detail.topic === 'automation.step.started'
      ? `Step ${p.index}/${p.total} · Running #${p.stepId} (${p.kind})…`
      : `Step ${p.index}/${p.total} · #${p.stepId} ${p.status || 'DONE'}`;
  };
  window.addEventListener('matrix:automation-event', onStep);
  const id = window.setInterval(() => {
    if (!card.isConnected) { window.clearInterval(id); window.removeEventListener('matrix:automation-event', onStep); return; }
    timer.textContent = `${((Date.now() - started) / 1000).toFixed(1)}s`;
  }, 200);
  return () => { window.clearInterval(id); window.removeEventListener('matrix:automation-event', onStep); };
}

/** Renders Starter Templates, Cron Schedules, and Runs Inbox into `host`. */
export async function renderAutomationsInboxPane(host, ctx, onInstalled) {
  host.replaceChildren(el('div', 'muted', 'Loading Templates, Schedules & Inbox...'));
  const wsId = ctx?.state?.workspaceId;
  const [tplRes, schedRes, inboxRes] = await Promise.allSettled([
    ctx.invokeIpc('automations:listTemplates'),
    ctx.invokeIpc('automations:listSchedules', wsId ? { workspaceId: wsId } : undefined),
    ctx.invokeIpc('automations:listInbox', wsId ? { workspaceId: wsId, limit: 20 } : { limit: 20 }),
  ]);
  const templates = tplRes.status === 'fulfilled' ? tplRes.value?.templates || [] : [];
  const schedules = schedRes.status === 'fulfilled' ? schedRes.value?.schedules || [] : [];
  const runs = inboxRes.status === 'fulfilled' ? inboxRes.value?.runs || [] : [];

  const root = el('div', 'view-stack', null, null, { gap: '10px' });

  // Starter Templates
  const tplCard = el('div', 'card', null, null, { padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px' });
  tplCard.append(el('strong', '', 'Starter Templates'));
  for (const t of templates) {
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' });
    row.append(el('span', 'mono', `${t.name} (${t.kind}) — ${t.description}`, null, { fontSize: '11.5px' }));
    const btn = el('button', 'btn btn-sm btn-primary', 'Install', { type: 'button' });
    btn.addEventListener('click', async () => {
      await ctx.invokeIpc('automations:installTemplate', { templateId: t.id, workspaceId: wsId });
      ctx?.showToast?.(`Installed template "${t.name}"`);
      await onInstalled?.();
    });
    row.append(btn);
    tplCard.append(row);
  }

  // Schedules
  const schedCard = el('div', 'card', null, null, { padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px' });
  schedCard.append(el('strong', '', `Cron Schedules (${schedules.length})`));
  if (!schedules.length) schedCard.append(el('div', 'muted', 'No cron schedules configured.', null, { fontSize: '11.5px' }));
  for (const s of schedules) {
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' });
    const meta = el('div', '', null, null, { display: 'flex', flexDirection: 'column', gap: '2px' });
    const nextTxt = s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : '—';
    const lastTxt = s.lastRunAt ? new Date(s.lastRunAt).toLocaleString() : 'never';
    meta.append(
      el('span', 'mono', `${s.name} [${s.cronExpr}] -> ${s.workflowId} (${s.missedRunPolicy})`, null, { fontSize: '11.5px' }),
      el('span', 'mono muted', `Next: ${nextTxt} · Last: ${lastTxt}`, null, { fontSize: '10.5px' }),
    );
    const delBtn = el('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
    delBtn.addEventListener('click', async () => { await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: s.id }); await renderAutomationsInboxPane(host, ctx, onInstalled); });
    row.append(meta, delBtn);
    schedCard.append(row);
  }

  // Runs Inbox
  const inboxCard = el('div', 'card', null, null, { padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px' });
  inboxCard.append(el('strong', '', `Automation Runs Inbox (${runs.length})`));
  if (!runs.length) inboxCard.append(el('div', 'muted', 'No background automation runs yet.', null, { fontSize: '11.5px' }));
  for (const r of runs) {
    const det = el('details', '', null, null, { border: '1px solid rgba(247, 244, 239, 0.08)', borderRadius: '6px', padding: '6px 8px', opacity: r.readAt ? '0.65' : '1' });
    const sum = el('summary', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', cursor: 'pointer' });
    sum.append(el('span', 'mono', `${r.workflowName} · ${r.status} · $${Number(r.costUsd).toFixed(4)} · ${r.generatedTaskIds.length} task(s)`, null, { fontSize: '11.5px' }));
    if (!r.readAt) {
      const readBtn = el('button', 'btn btn-sm', 'Mark Read', { type: 'button' });
      readBtn.addEventListener('click', async (ev) => { ev.preventDefault(); await ctx.invokeIpc('automations:markInboxRead', { runId: r.id }); await renderAutomationsInboxPane(host, ctx, onInstalled); });
      sum.append(readBtn);
    }
    const body = el('pre', 'wb-terminal-out', r.summary || '(no summary)', null, { marginTop: '6px', maxHeight: '220px', whiteSpace: 'pre-wrap' });
    const stats = el('div', 'mono muted', `Tokens: ${r.totalTokens ?? 0} · Duration: ${r.durationMs ?? 0}ms · ${r.completedAt ? new Date(r.completedAt).toLocaleString() : ''}`, null, { fontSize: '10.5px', marginTop: '4px' });
    det.append(sum, body, stats);
    inboxCard.append(det);
  }

  root.append(tplCard, schedCard, inboxCard);
  host.replaceChildren(root);
}
