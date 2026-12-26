/**
 * @fileoverview Compact quick-execute modal for running Automations & Macros from the chat toolbar (`ADR D14`).
 * Creation, editing, multi-step node pipelines, and scheduling live in the full-page Automation Studio.
 */
import { addOpts, mk } from '../dag/dag-workbench-drawer.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';
import { startMacroRunningStatus } from './automations-inbox-tab.js';

const KIND_BADGE = { SUB_AGENT: ['badge badge-openrouter', 'SUB-AGENT'], MACRO: ['badge badge-openai', 'MACRO'] };
const col = (gap = 8) => ({ display: 'flex', flexDirection: 'column', gap: `${gap}px` });
const row = (gap = 6, extra) => ({ display: 'flex', alignItems: 'center', gap: `${gap}px`, flexWrap: 'wrap', ...extra });
let activeClose = null;

async function runAction(ctx, btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { if (btn?.isConnected) btn.disabled = false; }
}

/** Opens the compact Quick-Execute Automations & Macros modal. */
export function openAutomationsModal(ctx, targetNodeId, onMutated) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();

  const bd = mk('div', 'modal-backdrop');
  const dlg = mk('div', 'modal-dialog', null, { width: 'min(640px, 100%)' }, { role: 'dialog', tabIndex: -1 });
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'automations-modal-title');
  const closeBtn = mk('button', 'modal-close', '×', null, { type: 'button' });
  closeBtn.setAttribute('aria-label', 'Close');

  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey);

  const studioBtn = mk('button', 'btn btn-sm', 'Open Studio', { marginLeft: 'auto', marginRight: '8px' }, {
    type: 'button',
    onclick: () => { close(); void ctx?.switchView?.('automations'); },
  });
  const head = mk('div', 'modal-head');
  head.append(mk('h3', null, 'Run Automation / Macro', null, { id: 'automations-modal-title' }), studioBtn, closeBtn);

  const body = mk('div', 'modal-body');
  dlg.append(head, body);
  bd.appendChild(dlg);
  root.replaceChildren(bd);

  const targetSel = mk('select', 'select select-inline', null, { maxWidth: '280px' });
  const targetRow = mk('div', null, null, row(8, { justifyContent: 'space-between' }));
  targetRow.append(mk('span', 'muted', 'Run target conversation node:', { fontSize: '11.5px' }), targetSel);
  const inputIn = mk('input', 'input mono', null, null, { placeholder: 'Optional {{input}} parameter for workflow steps' });

  const listBox = mk('div', null, null, { ...col(8), maxHeight: '320px', overflowY: 'auto' });
  const outBox = mk('div', 'view-stack', null, { display: 'none', gap: '6px', minHeight: '0' });

  const paintList = (items) => {
    listBox.replaceChildren();
    if (!items.length) {
      listBox.appendChild(mk('div', 'muted mono', 'No automations configured yet. Click "Open Studio" to create one.', { fontSize: '11.5px' }));
      return;
    }
    for (const a of items) {
      const card = mk('div', 'card', null, { ...col(6), padding: '10px', background: 'var(--mx-panel)', borderColor: 'var(--mx-line-subtle)' });
      const top = mk('div', null, null, row(6, { justifyContent: 'space-between' }));
      const left = mk('div', null, null, row(6));
      const [bCls, bTxt] = KIND_BADGE[a.kind] || ['badge', a.kind || 'MACRO'];
      left.append(mk('strong', null, a.title, { fontSize: '12.5px', color: 'var(--mx-ink-1)' }), mk('span', bCls, bTxt));
      top.append(left, mk('span', 'mono muted', `${a.runCount ?? 0} runs`, { fontSize: '10.5px' }));

      const runBtn = mk('button', 'btn btn-sm btn-primary', '▶ Run', null, { type: 'button' });
      runBtn.onclick = () => void runAction(ctx, runBtn, async () => {
        const parentNodeId = targetSel.value || targetNodeId || ctx?.state?.selectedNodeId;
        if (!parentNodeId) { ctx?.showToast?.('Create or select a conversation node first.', 'error'); return; }
        runBtn.textContent = 'Running…';
        const stopStatus = startMacroRunningStatus(outBox, a.title);
        try {
          const res = await ctx.invokeIpc('automation:invoke', { automationId: a.id, parentNodeId, input: inputIn.value.trim() || undefined });
          stopStatus();
          const parts = [];
          if (res?.reportSummary) {
            const md = mk('div', 'mem-md-body', null, { maxHeight: '160px', overflowY: 'auto', padding: '10px 12px', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' });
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

      const foot = mk('div', null, null, row(8, { justifyContent: 'space-between' }));
      foot.append(mk('span', 'mono muted', a.kind === 'MACRO' ? 'macro' : `${a.provider || 'anthropic'}/${a.modelId || '-'}`, { fontSize: '10.5px' }), runBtn);
      card.append(top, mk('div', 'secondary', a.description || 'Workspace automation', { fontSize: '11.5px' }), mk('div', 'mono', `$ ${a.commandOrPrompt}`, { fontSize: '11px', color: 'var(--mx-ink-1)', wordBreak: 'break-word' }), foot);
      listBox.appendChild(card);
    }
  };

  const reload = async () => {
    const items = await ctx?.invokeIpc?.('automation:list');
    const list = Array.isArray(items) ? items : [];
    if (ctx?.state) ctx.state.automations = list;
    paintList(list);
  };

  body.append(targetRow, inputIn, listBox, outBox);
  void (async () => {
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
}
