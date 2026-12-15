/** @fileoverview Left Conversations panel renderers (Conversations, Quick Chats, Background Tasks). */
import { h } from './dom.js';
import { icon } from './icon.js';
import { providerToken } from './provider.js';
import { getStateMeta } from './state-registry.js';
import { promptArchiveOrDeleteItem } from './confirm-modal.js';

function buildConvRow({ title, label, spineVar, stateIcon, active, costUsd, onClick, onArchive }) {
  const rowBtn = h('button', { className: 'mx-conv-row-btn', type: 'button', title, onClick },
    h('i', { className: 'mx-spine', vars: spineVar ? { 'mx-spine': `var(${spineVar})` } : null }),
    icon(stateIcon, { size: 16 }),
    h('span', { className: 'mx-conv-title' }, label),
    costUsd != null && Number(costUsd) > 0 ? h('span', { className: 'mx-conv-cost' }, `$${Number(costUsd).toFixed(4)}`) : null,
  );
  const actBtn = onArchive
    ? h('button', {
        className: 'mx-conv-act', type: 'button', title: 'Archive or remove', 'aria-label': `Archive ${label}`,
        onClick: (ev) => { ev.stopPropagation(); onArchive(); },
      }, icon('close', { size: 16 }))
    : null;
  return h('div', { className: 'mx-conv-row-wrap', dataset: { active: String(Boolean(active)) } }, rowBtn, actBtn);
}

/** Renders the Conversations list in the 248px Conversations panel. */
export function renderSidebarConversations(box, { state, ctx, openNodeHarness, loadHealth, switchView }) {
  if (!box) return;
  const list = Array.isArray(state.conversations) ? state.conversations : [];
  if (!list.length) { box.replaceChildren(h('div', { className: 'mx-conv-empty' }, 'No conversations yet')); return; }
  box.replaceChildren(...list.map((n) => {
    const label = n.data?.label || n.id;
    const st = getStateMeta(n.data?.status);
    const prov = providerToken({ provider: n.data?.provider, modelId: n.data?.modelId, upstreamProvider: n.data?.upstreamProvider });
    const row = { id: n.id, title: label };
    return buildConvRow({
      title: `${label} (${n.data?.modelId || prov.label})`,
      label,
      spineVar: prov.cssVar,
      stateIcon: st.icon,
      active: n.id === state.selectedNodeId,
      costUsd: n.data?.costUsd,
      onClick: () => void openNodeHarness(n.id),
      onArchive: () => promptArchiveOrDeleteItem(ctx, 'node', row, async () => {
        await loadHealth();
        if (state.activeView === 'dag') await switchView('dag');
      }),
    });
  }));
}

/** Renders the Quick Chats list in the 248px Conversations panel. */
export function renderSidebarQuickChats(box, { state, ctx, openImpromptuHarness, refreshQuickChats, switchView }) {
  if (!box) return;
  const curImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'impromptu' ? state.harnessTarget.conversationId : null;
  if (!state.impromptuConversations.length) { box.replaceChildren(h('div', { className: 'mx-conv-empty' }, 'No quick chats')); return; }
  box.replaceChildren(...state.impromptuConversations.map((c) => {
    const prov = providerToken({ provider: c.provider, modelId: c.modelId });
    return buildConvRow({
      title: `${c.title || c.id} (${c.modelId || prov.label})`,
      label: c.title || c.id,
      spineVar: prov.cssVar,
      stateIcon: 'chat',
      active: c.id === curImp,
      costUsd: c.totalCostUsd,
      onClick: () => void openImpromptuHarness(c.id),
      onArchive: () => promptArchiveOrDeleteItem(ctx, 'impromptu', c, async () => {
        await refreshQuickChats();
        if (curImp === c.id) await switchView('launchpad');
      }),
    });
  }));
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

/** Mounts the persistent Background Tasks section combining shell tasks and sub-agents. */
export function mountSidebarBackgroundTasks({ listEl, clearBtn, invokeIpc, showToast, openNodeHarness }) {
  if (!listEl) return { refresh: async () => {}, destroy: () => {} };
  let timer = null;
  let busy = false;
  let lastSig = '';

  const act = async (fn, msg) => {
    try { await fn(); if (msg) showToast?.(msg); } catch (err) { showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    await refresh();
  };

  const renderTaskRow = (t) => {
    const st = getStateMeta(t?.status);
    const title = String(t?.title || t?.command || t?.id || 'Shell task');
    const isRun = st.key === 'running';
    return buildConvRow({
      title: `${title} (${st.label})`,
      label: title,
      spineVar: null,
      stateIcon: st.icon,
      active: false,
      onClick: () => {},
      onArchive: isRun && t?.id
        ? () => {
            const api = getApi();
            void act(() => (typeof api?.tasksKill === 'function' ? api.tasksKill(t.id) : invokeIpc?.('tasks:kill', { taskId: t.id })), 'Task killed');
          }
        : null,
    });
  };

  const renderSubagentRow = (s) => {
    const st = getStateMeta(s?.status);
    const id = s?.subagentId || s?.childNodeId || s?.runId;
    const prov = providerToken({ provider: s?.provider, modelId: s?.modelId });
    const label = `${s?.role || 'Sub-agent'} · ${s?.modelId || prov.label}`;
    const isRun = st.key === 'running';
    return buildConvRow({
      title: `${label} (${st.label})`,
      label,
      spineVar: prov.cssVar,
      stateIcon: st.icon,
      active: false,
      onClick: () => { if (id && openNodeHarness) void openNodeHarness(id); },
      onArchive: id
        ? () => {
            const api = getApi();
            void act(() => (isRun
              ? (typeof api?.subagentCancel === 'function' ? api.subagentCancel(id) : invokeIpc?.('subagent:cancel', { subagentId: id, revert: false }))
              : (typeof api?.subagentDismiss === 'function' ? api.subagentDismiss(id) : invokeIpc?.('subagent:dismiss', { subagentId: id }))),
            isRun ? 'Sub-agent cancelled' : undefined);
          }
        : null,
    });
  };

  async function refresh() {
    if (!listEl.isConnected || busy) return;
    busy = true;
    try {
      const [tasks, subagents] = await Promise.all([safeFetchTasks(invokeIpc), safeFetchSubagents(invokeIpc)]);
      if (!listEl.isConnected) return;
      const sig = !tasks.length && !subagents.length
        ? 'empty'
        : JSON.stringify([
            tasks.map((t) => [t?.id || t?.taskId || '', t?.status || '', t?.command || '', t?.exitCode ?? '']),
            subagents.map((s) => [s?.subagentId || s?.childNodeId || s?.id || '', s?.status || '', s?.role || '', s?.provider || '', s?.modelId || '']),
          ]);
      if (sig === lastSig) return;
      lastSig = sig;
      if (!tasks.length && !subagents.length) {
        listEl.replaceChildren(h('div', { className: 'mx-conv-empty' }, 'No background tasks'));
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
