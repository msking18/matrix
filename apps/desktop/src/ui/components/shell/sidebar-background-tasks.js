/** @fileoverview Left Conversations panel renderers (Conversations & Quick Chats). */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { providerToken } from '../core/provider.js';
import { getStateMeta } from '../core/state-registry.js';
import { promptArchiveOrDeleteItem } from '../modals/confirm-modal.js';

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
export function renderSidebarQuickChats(box, { state, ctx, openQuickChatHarness, refreshQuickChats, switchView }) {
  if (!box) return;
  const curImp = state.activeView === 'harness' && state.harnessTarget?.mode === 'quick_chat' ? state.harnessTarget.conversationId : null;
  if (!state.quickChatConversations.length) { box.replaceChildren(h('div', { className: 'mx-conv-empty' }, 'No quick chats')); return; }
  box.replaceChildren(...state.quickChatConversations.map((c) => {
    const prov = providerToken({ provider: c.provider, modelId: c.modelId });
    return buildConvRow({
      title: `${c.title || c.id} (${c.modelId || prov.label})`,
      label: c.title || c.id,
      spineVar: prov.cssVar,
      stateIcon: 'chat',
      active: c.id === curImp,
      costUsd: c.totalCostUsd,
      onClick: () => void openQuickChatHarness(c.id),
      onArchive: () => promptArchiveOrDeleteItem(ctx, 'quick_chat', c, async () => {
        await refreshQuickChats();
        if (curImp === c.id) await switchView('launchpad');
      }),
    });
  }));
}
