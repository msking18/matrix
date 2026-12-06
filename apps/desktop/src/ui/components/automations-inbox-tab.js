/** @fileoverview Starter Templates, Cron Schedules, and Runs Inbox sub-panel for Automations modal. */
const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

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
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center' });
    row.append(el('span', 'mono', `${s.name} [${s.cronExpr}] -> ${s.workflowId} (${s.missedRunPolicy})`, null, { fontSize: '11.5px' }));
    const delBtn = el('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
    delBtn.addEventListener('click', async () => { await ctx.invokeIpc('automations:deleteSchedule', { scheduleId: s.id }); await renderAutomationsInboxPane(host, ctx, onInstalled); });
    row.append(delBtn);
    schedCard.append(row);
  }

  // Runs Inbox
  const inboxCard = el('div', 'card', null, null, { padding: '10px', display: 'flex', flexDirection: 'column', gap: '6px' });
  inboxCard.append(el('strong', '', `Automation Runs Inbox (${runs.length})`));
  if (!runs.length) inboxCard.append(el('div', 'muted', 'No background automation runs yet.', null, { fontSize: '11.5px' }));
  for (const r of runs) {
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' });
    row.append(el('span', 'mono', `${r.workflowName} · ${r.status} · $${Number(r.costUsd).toFixed(4)} · ${r.generatedTaskIds.length} task(s)`, null, { fontSize: '11.5px', opacity: r.readAt ? '0.6' : '1' }));
    if (!r.readAt) {
      const readBtn = el('button', 'btn btn-sm', 'Mark Read', { type: 'button' });
      readBtn.addEventListener('click', async () => { await ctx.invokeIpc('automations:markInboxRead', { runId: r.id }); await renderAutomationsInboxPane(host, ctx, onInstalled); });
      row.append(readBtn);
    }
    inboxCard.append(row);
  }

  root.append(tplCard, schedCard, inboxCard);
  host.replaceChildren(root);
}
