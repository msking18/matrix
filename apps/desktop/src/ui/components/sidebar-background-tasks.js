/** @fileoverview Left sidebar renderers for Epics, Quick Chats, and Persistent Background Tasks & Sub-Agents. */
import { promptArchiveOrDeleteItem } from './confirm-modal.js';

const mk = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (css) Object.assign(n.style, css);
  return n;
};

/** Builds a compact left-rail list row with optional archive/remove action button. */
export function mkRailRow(cls, title, label, tagTxt, active, onClick, onArchive) {
  const wrap = mk('div', 'rail-item-wrap');
  const btn = mk('button', `${cls}${active ? ' is-active' : ''}`, null, { type: 'button', title });
  const left = mk('span', null, label, null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' });
  const tag = mk('span', 'mono', tagTxt, null, { fontSize: '9px', flexShrink: '0', color: active ? 'var(--accent-primary-bright)' : 'var(--text-muted)' });
  btn.append(left, tag);
  btn.addEventListener('click', onClick);
  wrap.append(btn);
  if (onArchive) {
    const act = mk('button', 'rail-item-act', '×', { type: 'button', title: 'Archive or remove' });
    act.addEventListener('click', (ev) => { ev.stopPropagation(); onArchive(); });
    wrap.append(act);
  }
  return wrap;
}

/** Renders the CONVERSATIONS list in the left sidebar. */
export function renderSidebarConversations(box, { state, ctx, openNodeHarness, loadHealth, switchView }) {
  if (!box) return;
  const list = Array.isArray(state.conversations) ? state.conversations : [];
  if (!list.length) { box.replaceChildren(mk('div', 'muted mono', 'No conversations yet')); return; }
  box.replaceChildren(...list.map((n) => {
    const label = n.data?.label || n.id, status = n.data?.status || 'IDLE';
    const row = { id: n.id, title: label };
    return mkRailRow(
      'rail-epic-item', `${label} (${n.data?.modelId || n.id})`, label,
      n.id === state.selectedNodeId ? 'ACT' : status, n.id === state.selectedNodeId,
      () => void openNodeHarness(n.id),
      () => promptArchiveOrDeleteItem(ctx, 'node', row, async () => { await loadHealth(); if (state.activeView === 'dag') await switchView('dag'); }),
    );
  }));
}

/** Renders the QUICK CHATS list in the left sidebar. */
export function renderSidebarQuickChats(box, { state, ctx, openImpromptuHarness, refreshQuickChats, switchView }) {
  if (!box) return;
  const curImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'impromptu' ? state.harnessTarget.conversationId : null;
  if (!state.impromptuConversations.length) { box.replaceChildren(mk('div', 'muted mono', 'No quick chats')); return; }
  box.replaceChildren(...state.impromptuConversations.map((c) => mkRailRow(
    'rail-quick-item', `${c.title || c.id} (${c.provider}/${c.modelId})`, c.title || c.id,
    c.provider || 'chat', c.id === curImp, () => void openImpromptuHarness(c.id),
    () => promptArchiveOrDeleteItem(ctx, 'impromptu', c, async () => { await refreshQuickChats(); if (curImp === c.id) await switchView('launchpad'); }),
  )));
}

const getApi = () => (typeof window !== 'undefined' ? window.matrixApi : null);

async function safeFetchTasks(invokeIpc) {
  try {
    const api = getApi();
    const res = typeof api?.tasksList === 'function' ? await api.tasksList() : await invokeIpc?.('tasks:list');
    return Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
  } catch { return []; }
}

async function safeFetchSubagents(invokeIpc) {
  try {
    const api = getApi();
    const res = typeof api?.listSubagents === 'function'
      ? await api.listSubagents(undefined, true)
      : await invokeIpc?.('subagent:list', { includeTerminal: true });
    const list = Array.isArray(res) ? res : (Array.isArray(res?.runs) ? res.runs : (Array.isArray(res?.subagents) ? res.subagents : []));
    return list.filter((s) => !s?.dismissed);
  } catch { return []; }
}

/** Mounts the persistent BACKGROUND TASKS section combining shell tasks and sub-agents. */
export function mountSidebarBackgroundTasks({ listEl, clearBtn, invokeIpc, showToast, openNodeHarness }) {
  if (!listEl) return { refresh: async () => {}, destroy: () => {} };
  let timer = null;
  let busy = false;

  const act = async (fn, msg) => {
    try { await fn(); if (msg) showToast?.(msg); } catch (err) { showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    await refresh();
  };

  const renderTaskRow = (t) => {
    const st = String(t?.status || 'RUNNING').toUpperCase();
    const running = st === 'RUNNING';
    const wrap = mk('div', 'rail-item-wrap');
    const title = String(t?.title || t?.command || t?.id || 'Shell task');
    const btn = mk('button', 'rail-quick-item', null, { type: 'button', title: `${title} [${st}]${t?.cwd ? ` (${t.cwd})` : ''}` });
    const dot = mk('span', null, null, null, {
      width: '6px', height: '6px', borderRadius: '50%', flexShrink: '0',
      background: running ? 'var(--accent-primary-bright, #4ade80)' : st === 'FAILED' || st === 'KILLED' ? 'var(--danger, #f87171)' : 'var(--text-muted)',
    });
    const lbl = mk('span', 'mono', title, null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0', fontSize: '10.5px', flex: '1', textAlign: 'left' });
    btn.append(dot, lbl);
    wrap.append(btn);
    if (running && t?.id) {
      const killBtn = mk('button', 'btn btn-xs btn-danger', 'Kill', { type: 'button', title: 'Kill background task' }, { padding: '1px 5px', fontSize: '9px' });
      killBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const api = getApi();
        void act(() => (typeof api?.tasksKill === 'function' ? api.tasksKill(t.id) : invokeIpc?.('tasks:kill', { taskId: t.id })), 'Task killed');
      });
      wrap.append(killBtn);
    }
    return wrap;
  };

  const renderSubagentRow = (s) => {
    const st = String(s?.status || 'RUNNING').toUpperCase();
    const id = s?.subagentId || s?.childNodeId || s?.runId;
    const roleModel = `${s?.role || 'subagent'} · ${s?.modelId || s?.provider || '-'}`;
    const wrap = mk('div', 'rail-item-wrap');
    const btn = mk('button', 'rail-quick-item', null, { type: 'button', title: `${roleModel}${s?.error ? ` — ${s.error}` : s?.message ? ` — ${s.message}` : ''}` });
    const lbl = mk('span', 'mono', roleModel, null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0', fontSize: '10.5px', flex: '1', textAlign: 'left' });
    const stCls = st === 'COMPLETED' ? 'badge badge-openai' : (st === 'FAILED' || st === 'ABORTED') ? 'badge badge-danger' : 'badge badge-gold';
    const bdg = mk('span', `${stCls} mono`, st, null, { fontSize: '8.5px', padding: '0 4px', flexShrink: '0' });
    btn.append(lbl, bdg);
    if (id && openNodeHarness) btn.addEventListener('click', () => { void openNodeHarness(id); });
    wrap.append(btn);
    if (id) {
      const isRun = st === 'RUNNING';
      const actionBtn = mk('button', isRun ? 'btn btn-xs btn-danger' : 'rail-item-act', isRun ? 'Cancel' : '×', { type: 'button', title: isRun ? 'Cancel sub-agent' : 'Dismiss sub-agent' }, isRun ? { padding: '1px 5px', fontSize: '9px' } : undefined);
      actionBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const api = getApi();
        void act(() => (isRun
          ? (typeof api?.subagentCancel === 'function' ? api.subagentCancel(id) : invokeIpc?.('subagent:cancel', { subagentId: id, revert: false }))
          : (typeof api?.subagentDismiss === 'function' ? api.subagentDismiss(id) : invokeIpc?.('subagent:dismiss', { subagentId: id }))), isRun ? 'Sub-agent cancelled' : undefined);
      });
      wrap.append(actionBtn);
    }
    return wrap;
  };

  async function refresh() {
    if (!listEl.isConnected || busy) return;
    busy = true;
    try {
      const [tasks, subagents] = await Promise.all([safeFetchTasks(invokeIpc), safeFetchSubagents(invokeIpc)]);
      if (!listEl.isConnected) return;
      if (!tasks.length && !subagents.length) {
        listEl.replaceChildren(mk('div', 'muted mono', 'No background tasks', null, { fontSize: '10.5px' }));
        return;
      }
      listEl.replaceChildren(...tasks.map(renderTaskRow), ...subagents.map(renderSubagentRow));
    } finally { busy = false; }
  }

  clearBtn?.addEventListener('click', () => {
    const api = getApi();
    void act(async () => {
      if (typeof api?.tasksClear === 'function') await api.tasksClear();
      else await invokeIpc?.('tasks:clear').catch(() => {});
    });
  });

  void refresh();
  timer = setInterval(() => { if (!listEl.isConnected) { clearInterval(timer); return; } void refresh(); }, 3500);
  return { refresh, destroy: () => { if (timer) clearInterval(timer); } };
}
