/**
 * @fileoverview First-class Warm Obsidian Automations & Macros modal (`ADR D14`)
 * supporting `automation:list`, `automation:create`, `automation:update`, `automation:delete`, and `automation:invoke`.
 */
import { addOpts, mk, PROVIDERS } from './dag-workbench-drawer.js';
import { renderSafeMarkdown } from './markdown-renderer.js';
import { loadAutomationModels, renderAutomationsInboxPane, startMacroRunningStatus, syncAutomationModelSelect } from './automations-inbox-tab.js';

const KIND_BADGE = { SUB_AGENT: ['badge badge-openrouter', 'SUB-AGENT'], MACRO: ['badge badge-openai', 'MACRO'] };
const col = (gap = 8) => ({ display: 'flex', flexDirection: 'column', gap: `${gap}px` });
const row = (gap = 6, extra) => ({ display: 'flex', alignItems: 'center', gap: `${gap}px`, flexWrap: 'wrap', ...extra });
let activeClose = null;

async function runAction(ctx, btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { if (btn?.isConnected) btn.disabled = false; }
}

/** Opens the Workspace Automations, Macros, Templates & Runs Inbox modal. */
export function openAutomationsModal(ctx, targetNodeId, onMutated) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();

  const bd = mk('div', 'modal-backdrop');
  const dlg = mk('div', 'modal-dialog', null, { width: 'min(680px, 100%)' }, { role: 'dialog', tabIndex: -1 });
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'automations-modal-title');
  const closeBtn = mk('button', 'modal-close', '×', null, { type: 'button' });
  closeBtn.setAttribute('aria-label', 'Close');
  const head = mk('div', 'modal-head');
  const inboxBtn = mk('button', 'btn btn-sm', 'Templates, Schedules & Inbox', null, { type: 'button', marginLeft: 'auto', marginRight: '8px' });
  const inboxPane = mk('div', 'view-stack', null, { display: 'none', gap: '8px', minHeight: '0' });
  let showingInbox = false;
  inboxBtn.addEventListener('click', () => {
    showingInbox = !showingInbox;
    inboxBtn.textContent = showingInbox ? 'Back to Workflows' : 'Templates, Schedules & Inbox';
    inboxPane.style.display = showingInbox ? 'flex' : 'none';
    for (const n of [targetRow, listBox, outBox, form]) n.style.display = showingInbox ? 'none' : '';
    if (showingInbox) void renderAutomationsInboxPane(inboxPane, ctx, async () => { await reload(); await onMutated?.(); });
  });
  head.append(mk('h3', null, 'Automations & Sub-Agent Macros ⚡', null, { id: 'automations-modal-title' }), inboxBtn, closeBtn);
  const body = mk('div', 'modal-body');
  dlg.append(head, body);
  bd.appendChild(dlg);

  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);

  const targetSel = mk('select', 'select select-inline', null, { maxWidth: '280px' });
  const targetRow = mk('div', null, null, row(8, { justifyContent: 'space-between' }));
  targetRow.append(mk('span', 'muted', 'Run target conversation node:', { fontSize: '11.5px' }), targetSel);

  const listBox = mk('div', null, null, { ...col(8), maxHeight: '240px', overflowY: 'auto' });
  const outBox = mk('div', 'view-stack', null, { display: 'none', gap: '6px', minHeight: '0' });

  let editingId = null;
  const form = mk('form', 'card', null, { ...col(8), padding: '12px', background: 'rgba(15, 14, 13, 0.82)', borderColor: 'var(--border-hairline)' });
  const formHead = mk('div', null, null, row(8, { justifyContent: 'space-between' }));
  const formTitle = mk('span', 'field-label', '+ Create Automation / Macro', { color: 'var(--accent-primary-bright)', fontWeight: 600, marginBottom: '0' });
  const cancelEditBtn = mk('button', 'btn btn-sm btn-ghost', 'Cancel Edit', { display: 'none' }, { type: 'button' });
  formHead.append(formTitle, cancelEditBtn);

  const titleIn = mk('input', 'input', null, null, { required: true, placeholder: 'Title (e.g. Git Commit & Push)' });
  const kindSel = addOpts(mk('select', 'select', null, { flex: '1 1 160px' }), [['SUB_AGENT', 'SUB_AGENT · Sub-Agent Task'], ['MACRO', 'MACRO · Shell / Daemon Macro']]);
  const provSel = addOpts(mk('select', 'select', null, { flex: '1 1 120px' }), PROVIDERS.map((p) => [p, p]));
  provSel.value = 'anthropic';
  const modelSel = mk('select', 'select mono', null, { flex: '1 1 160px' });
  let modelsByProv = new Map();
  const syncModels = (prov, pref) => syncAutomationModelSelect(modelSel, modelsByProv, prov, pref);
  syncModels(provSel.value);
  provSel.addEventListener('change', () => syncModels(provSel.value));
  const descIn = mk('input', 'input', null, null, { placeholder: 'Description (optional)' });
  const cmdIn = mk('input', 'input mono', null, null, { required: true, placeholder: 'Shell command or sub-agent task prompt' });
  const submitBtn = mk('button', 'btn btn-sm btn-primary', '+ Create Automation', null, { type: 'submit' });
  const gridRow = mk('div', null, null, row(6));
  gridRow.append(kindSel, provSel, modelSel);
  form.append(formHead, titleIn, gridRow, descIn, cmdIn, submitBtn);

  const setEditMode = (auto) => {
    editingId = auto ? auto.id : null;
    formTitle.textContent = auto ? `Edit Automation · ${auto.title}` : '+ Create Automation / Macro';
    submitBtn.textContent = auto ? 'Save Automation' : '+ Create Automation';
    cancelEditBtn.style.display = auto ? '' : 'none';
    titleIn.value = auto?.title || '';
    kindSel.value = auto?.kind === 'MACRO' ? 'MACRO' : 'SUB_AGENT';
    provSel.value = PROVIDERS.includes(auto?.provider) ? auto.provider : 'anthropic';
    syncModels(provSel.value, auto?.modelId);
    descIn.value = auto?.description || '';
    cmdIn.value = auto?.commandOrPrompt || '';
    titleIn.focus();
  };
  cancelEditBtn.onclick = () => setEditMode(null);

  const paintList = (items) => {
    listBox.replaceChildren();
    if (!items.length) { listBox.appendChild(mk('div', 'muted mono', 'No automations configured yet.', { fontSize: '11px' })); return; }
    for (const a of items) {
      const card = mk('div', 'card', null, { ...col(6), padding: '10px', background: 'rgba(20, 18, 16, 0.84)', borderColor: 'var(--border-hairline)' });
      const top = mk('div', null, null, row(6, { justifyContent: 'space-between' }));
      const left = mk('div', null, null, row(6));
      const [bCls, bTxt] = KIND_BADGE[a.kind] || ['badge', a.kind || 'MACRO'];
      left.append(mk('strong', null, a.title, { fontSize: '12.5px', color: 'var(--text-primary)' }), mk('span', bCls, bTxt));
      top.append(left, mk('span', 'mono muted', `${a.runCount ?? 0} runs`, { fontSize: '10.5px' }));

      const runBtn = mk('button', 'btn btn-sm btn-primary', '▶ Run', null, { type: 'button' });
      runBtn.onclick = () => void runAction(ctx, runBtn, async () => {
        const parentNodeId = targetSel.value || targetNodeId || ctx?.state?.selectedNodeId;
        if (!parentNodeId) { ctx?.showToast?.('Create or select a conversation node first.', 'error'); return; }
        runBtn.textContent = 'Running…';
        const stopStatus = startMacroRunningStatus(outBox, a.title);
        try {
          const res = await ctx.invokeIpc('automation:invoke', { automationId: a.id, parentNodeId });
          stopStatus();
          const parts = [];
          if (res?.reportSummary) {
            const md = mk('div', 'mem-md-body', null, { maxHeight: '160px', overflowY: 'auto', padding: '10px 12px', borderRadius: '8px', background: 'rgba(11, 10, 9, 0.55)', border: '1px solid rgba(247, 244, 239, 0.08)' });
            md.append(renderSafeMarkdown(res.reportSummary));
            parts.push(md);
          }
          if (res?.commandOutput) parts.push(mk('pre', 'wb-terminal-out', res.commandOutput, { maxHeight: '130px' }));
          if (!parts.length) parts.push(mk('pre', 'wb-terminal-out', `Run ${res?.runId || ''} (${res?.status || 'COMPLETED'})`, { maxHeight: '130px' }));
          outBox.replaceChildren(...parts);
          outBox.style.display = 'flex';
          ctx?.showToast?.(`Automation "${a.title}" ${res?.status === 'BLOCKED' ? 'blocked' : 'completed'}`, res?.status === 'BLOCKED' ? 'error' : 'info');
          ctx?.refreshTopTelemetry?.();
          await reload();
          await onMutated?.();
        } finally {
          stopStatus();
          if (runBtn.isConnected) runBtn.textContent = '▶ Run';
        }
      });
      const editBtn = mk('button', 'btn btn-sm', 'Edit', null, { type: 'button', onclick: () => setEditMode(a) });
      const delBtn = mk('button', 'btn btn-sm btn-danger', 'Delete', null, { type: 'button' });
      delBtn.onclick = () => void runAction(ctx, delBtn, async () => {
        await ctx.invokeIpc('automation:delete', { automationId: a.id });
        if (editingId === a.id) setEditMode(null);
        ctx?.showToast?.(`Deleted "${a.title}"`);
        await reload();
        await onMutated?.();
      });
      const btns = mk('div', null, null, row(6));
      btns.append(runBtn, editBtn, delBtn);
      card.append(
        top,
        mk('div', 'secondary', a.description || 'Workspace automation', { fontSize: '11.5px' }),
        mk('div', 'mono', `$ ${a.commandOrPrompt}`, { fontSize: '11px', color: 'var(--text-primary)', wordBreak: 'break-word' }),
        mk('div', 'mono muted', a.kind === 'MACRO' ? 'shell macro' : `${a.provider || 'anthropic'}/${a.modelId || '-'}`, { fontSize: '10.5px' }),
        btns,
      );
      listBox.appendChild(card);
    }
  };

  const reload = async () => {
    const items = await ctx?.invokeIpc?.('automation:list');
    const list = Array.isArray(items) ? items : [];
    if (ctx?.state) ctx.state.automations = list;
    paintList(list);
  };

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const [title, commandOrPrompt] = [titleIn.value.trim(), cmdIn.value.trim()];
    if (!title || !commandOrPrompt) { ctx?.showToast?.('Title and Command or Prompt are required.', 'error'); return; }
    void runAction(ctx, submitBtn, async () => {
      const payload = { title, kind: kindSel.value, description: descIn.value.trim() || undefined, commandOrPrompt, provider: provSel.value, modelId: modelSel.value || undefined };
      await ctx.invokeIpc(editingId ? 'automation:update' : 'automation:create', editingId ? { id: editingId, ...payload } : payload);
      ctx?.showToast?.(`${editingId ? 'Updated' : 'Created'} "${title}"`);
      setEditMode(null);
      await reload();
      await onMutated?.();
    });
  });

  body.append(targetRow, listBox, outBox, form, inboxPane);

  void (async () => {
    modelsByProv = await loadAutomationModels(ctx);
    syncModels(provSel.value, modelSel.value);
    try {
      const g = await ctx?.invokeIpc?.('dag:getWorkspaceGraph', {});
      const convNodes = (g?.nodes || []).filter((n) => n.type !== 'MemoryADRNode' && n.type !== 'CommitProvenanceNode');
      targetSel.replaceChildren();
      addOpts(targetSel, convNodes.length ? convNodes.map((n) => [n.id, n.data?.label || n.id]) : [['', '(no conversation node)']]);
      if (targetNodeId && convNodes.some((n) => n.id === targetNodeId)) targetSel.value = targetNodeId;
      else if (convNodes[0]) targetSel.value = convNodes[0].id;
    } catch { addOpts(targetSel, [[targetNodeId || '', targetNodeId || '(default)']]); }
  })();
  void reload().catch((err) => listBox.replaceChildren(mk('div', 'muted mono', err instanceof Error ? err.message : String(err), { fontSize: '11px' })));
  titleIn.focus();
}
