/** @fileoverview Impromptu Conversations & Global Workspace Registry list cards for Launchpad (ADR D14). */
import { openPromoteProjectModal } from './promote-project-modal.js';
import { openConfirmModal } from './confirm-modal.js';

const el = (tag, cls, text, props, style) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (style) Object.assign(n.style, style);
  return n;
};
const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');
const normPath = (dir) => { const s = String(dir || '').trim().replace(/[\\/]+$/, ''); return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s; };
const PROV_BADGE = { gemini: 'badge-gemini', anthropic: 'badge-anthropic', openai: 'badge-openai', openrouter: 'badge-openrouter', groq: 'badge-groq', deepseek: 'badge-deepseek', xai: 'badge-xai', mistral: 'badge-mistral', together: 'badge-together', cerebras: 'badge-cerebras', ollama: 'badge-local', 'lm-studio': 'badge-local', 'llama-cpp': 'badge-local', vllm: 'badge-local' };
const mkTable = (cols) => {
  const tbody = el('tbody'), table = el('table', 'data-table'), thead = el('thead'), hr = el('tr');
  for (const col of cols) hr.append(el('th', null, col));
  thead.append(hr); table.append(thead, tbody);
  return { table, tbody };
};

async function runBtn(ctx, btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) {
    ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    if (btn?.isConnected) btn.disabled = false;
  }
}

/** Merges active workspace, recent workspaces, and SQLite registry rows into active/archived buckets. */
export function buildWorkspaceBuckets(ctx, regData) {
  const activeDir = String(ctx?.state?.workspaceDir || '').trim();
  const archived = (Array.isArray(regData?.archived) ? regData.archived : []).map((w) => ({ ...w }));
  const archivedKeys = new Set(archived.map((w) => normPath(w.workspaceDir)));
  const activeMap = new Map();
  const put = (item) => { const key = normPath(item?.workspaceDir); if (key && !activeMap.has(key)) activeMap.set(key, item); };
  if (activeDir) put({ workspaceDir: activeDir, workspaceName: ctx?.state?.workspaceName || baseName(activeDir), vcsKind: ctx?.state?.vcsKind || 'git', archivedAt: null });
  for (const w of Array.isArray(regData?.active) ? regData.active : []) put(w);
  for (const raw of Array.isArray(ctx?.state?.recentWorkspaces) ? ctx.state.recentWorkspaces : []) {
    const dir = String(raw || '').trim();
    if (dir && !archivedKeys.has(normPath(dir))) put({ workspaceDir: dir, workspaceName: baseName(dir), vcsKind: 'git', archivedAt: null });
  }
  return { active: Array.from(activeMap.values()), archived };
}

/** Builds the Impromptu Conversations card (`Isolated · No Graph`) with Quick Chat & Promote actions. */
export function createImpromptuCard(ctx, impData, onRefresh) {
  const activeList = Array.isArray(impData?.active) ? impData.active : [], archivedList = Array.isArray(impData?.archived) ? impData.archived : [];
  const card = el('section', 'card view-stack', null, null, { minHeight: '0' });
  const head = el('div', 'card-header', null, null, { flexWrap: 'wrap', gap: '8px' });
  const titleWrap = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
  const countBadge = el('span', 'badge mono', `${activeList.length} chats`);
  titleWrap.append(el('h3', 'card-title', 'Impromptu Conversations'), el('span', 'badge badge-openrouter mono', 'Isolated · No Graph'), countBadge);

  const actWrap = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px' });
  const topicIn = el('input', 'input mono', null, { type: 'text', placeholder: 'Quick chat title (optional)...' }, { width: '210px', fontSize: '11.5px', padding: '4px 8px' });
  const quickBtn = el('button', 'btn btn-sm btn-primary', '+ Quick Chat', { type: 'button' });
  const startQuickChat = () => void runBtn(ctx, quickBtn, async () => {
    const res = await ctx.invokeIpc('impromptu:create', {
      title: topicIn.value.trim() || undefined,
      provider: ctx?.state?.activeProvider || 'gemini',
      modelId: ctx?.state?.activeModelId || 'gemini-2.5-pro',
    });
    topicIn.value = '';
    await ctx?.refreshQuickChats?.();
    if (res?.conversation?.id && ctx?.openImpromptuHarness) await ctx.openImpromptuHarness(res.conversation.id);
    else await onRefresh();
  });
  quickBtn.addEventListener('click', startQuickChat);
  topicIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); startQuickChat(); } });
  actWrap.append(topicIn, quickBtn); head.append(titleWrap, actWrap);

  const { table, tbody } = mkTable(['Conversation', 'Model', 'Usage', 'Actions']);
  const render = (mode, query) => {
    const src = mode === 'archived' ? archivedList : activeList, q = String(query || '').trim().toLowerCase();
    const rows = q ? src.filter((c) => `${c.title} ${c.provider} ${c.modelId} ${c.promotedWorkspaceDir || ''}`.toLowerCase().includes(q)) : src;
    countBadge.textContent = `${rows.length} / ${src.length} ${mode}`;
    tbody.replaceChildren();
    if (!rows.length) {
      const tr = el('tr'); tr.append(el('td', 'muted', `No ${mode} impromptu conversations.`, { colSpan: 4 }, { textAlign: 'center', padding: '16px' }));
      tbody.append(tr); return;
    }
    for (const conv of rows) {
      const isArch = Boolean(conv.archivedAt), tr = el('tr');
      const titleCell = el('td', null, null, null, { fontWeight: '600' });
      const titleRow = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
      titleRow.append(el('span', null, conv.title || 'Untitled Impromptu Chat'));
      if (conv.promotedWorkspaceDir) titleRow.append(el('span', 'badge badge-openai mono', 'Promoted', { title: conv.promotedWorkspaceDir }));
      titleCell.append(titleRow);
      const modelCell = el('td'); modelCell.append(el('span', `badge ${PROV_BADGE[conv.provider] || ''} mono`, `${conv.provider} / ${conv.modelId}`));
      const usageText = conv.totalInputTokens || conv.totalOutputTokens
        ? `In ${Number(conv.totalInputTokens || 0).toLocaleString()} / Out ${Number(conv.totalOutputTokens || 0).toLocaleString()} · ${Number(conv.totalTokens ?? 0).toLocaleString()} tok · $${Number(conv.totalCostUsd ?? 0).toFixed(4)}`
        : `${Number(conv.totalTokens ?? 0).toLocaleString()} tok · $${Number(conv.totalCostUsd ?? 0).toFixed(4)}`;
      const usageCell = el('td', 'mono secondary', usageText, null, { fontSize: '11.5px' });

      const tdAct = el('td', null, null, null, { textAlign: 'right' });
      const btnRow = el('div', null, null, null, { display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'flex-end' });
      const openBtn = el('button', isArch ? 'btn btn-sm' : 'btn btn-sm btn-primary', 'Open Chat →', { type: 'button' });
      openBtn.addEventListener('click', () => { void ctx?.openImpromptuHarness?.(conv.id); });
      const promBtn = el('button', 'btn btn-sm', 'Promote →', { type: 'button' });
      promBtn.addEventListener('click', () => openPromoteProjectModal(ctx, conv, onRefresh));
      const archBtn = el('button', 'btn btn-sm btn-ghost', isArch ? 'Restore' : 'Archive', { type: 'button' });
      archBtn.addEventListener('click', () => void runBtn(ctx, archBtn, async () => {
        await ctx.invokeIpc('impromptu:setArchived', { conversationId: conv.id, archived: !isArch });
        ctx?.showToast?.(`${isArch ? 'Restored' : 'Archived'} "${conv.title}"`);
        await ctx?.refreshQuickChats?.();
        await onRefresh();
      }));
      const delBtn = el('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' });
      delBtn.addEventListener('click', () => openConfirmModal({
        title: 'Delete Impromptu Chat',
        message: `Permanently delete "${conv.title || 'Untitled Impromptu Chat'}" and all its transcript turns?`,
        confirmLabel: 'Delete Permanently', danger: true,
        onConfirm: async () => {
          await ctx.invokeIpc('impromptu:delete', { conversationId: conv.id });
          ctx?.showToast?.(`Deleted "${conv.title}"`);
          await ctx?.refreshQuickChats?.();
          await onRefresh();
        },
      }));
      btnRow.append(openBtn, promBtn, archBtn, delBtn); tdAct.append(btnRow);
      tr.append(titleCell, modelCell, usageCell, tdAct); tbody.append(tr);
    }
  };
  card.append(head, table);
  return { card, render };
}

/** Builds the Recent & Saved Workspaces card backed by `workspace:listRegistry` and `ctx.state`. */
export function createWorkspacesCard(ctx, buckets, onRefresh, onOpenProject) {
  const activeDir = String(ctx?.state?.workspaceDir || '').trim();
  const card = el('section', 'card view-stack', null, null, { minHeight: '0' });
  const head = el('div', 'card-header'), countBadge = el('span', 'badge mono', `${buckets.active.length} workspaces`);
  head.append(el('h3', 'card-title', 'Recent & Saved Workspaces'), countBadge);
  const { table, tbody } = mkTable(['Workspace', 'Filesystem Path', 'Status', 'Actions']);

  const render = (mode, query) => {
    const src = mode === 'archived' ? buckets.archived : buckets.active, q = String(query || '').trim().toLowerCase();
    const list = q ? src.filter((w) => `${w.workspaceName || ''} ${w.workspaceDir}`.toLowerCase().includes(q)) : src;
    countBadge.textContent = `${list.length} / ${src.length} workspaces`;
    tbody.replaceChildren();
    if (!list.length) {
      const tr = el('tr'); tr.append(el('td', 'muted', `No ${mode} workspaces found.`, { colSpan: 4 }, { textAlign: 'center', padding: '16px' }));
      tbody.append(tr); return;
    }
    for (const item of list) {
      const dir = item.workspaceDir, isAct = Boolean(activeDir) && normPath(dir) === normPath(activeDir), isArch = Boolean(item.archivedAt), tr = el('tr');
      const tdStat = el('td'); tdStat.append(el('span', isArch ? 'badge mono' : isAct ? 'badge badge-openai mono' : 'badge mono', isArch ? 'ARCHIVED' : isAct ? 'ACTIVE' : 'SAVED'));
      const tdAction = el('td', null, null, null, { textAlign: 'right' });
      const btnRow = el('div', null, null, null, { display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'flex-end' });
      if (!isArch) {
        const openBtn = el('button', isAct ? 'btn btn-sm btn-primary' : 'btn btn-sm', 'Open Graph →', { type: 'button' });
        openBtn.addEventListener('click', () => (isAct ? void ctx?.switchView?.('dag') : void onOpenProject(ctx, openBtn, { mode: 'LOCAL', path: dir }, `Switched to ${baseName(dir)}`)));
        btnRow.append(openBtn);
      }
      const archBtn = el('button', 'btn btn-sm btn-ghost', isArch ? 'Restore' : 'Archive', { type: 'button', disabled: !isArch && isAct, title: !isArch && isAct ? 'Active workspace cannot be archived' : '' });
      archBtn.addEventListener('click', () => void runBtn(ctx, archBtn, async () => {
        await ctx.invokeIpc('workspace:setArchived', { workspaceDir: dir, archived: !isArch });
        ctx?.showToast?.(`${isArch ? 'Restored' : 'Archived'} workspace "${item.workspaceName || baseName(dir)}"`);
        await onRefresh();
      }));
      const remBtn = el('button', 'btn btn-sm btn-danger', 'Remove', { type: 'button', disabled: isAct, title: isAct ? 'Switch to another workspace before removing' : 'Remove from Matrix' });
      remBtn.addEventListener('click', () => openConfirmModal({
        title: 'Remove Project from Matrix',
        message: `Unlink "${item.workspaceName || baseName(dir)}" from Matrix? Your source directory (${dir}) will NOT be deleted.`,
        confirmLabel: 'Remove Project', danger: true,
        checkboxLabel: 'Also delete Matrix-managed git worktrees (.matrix/worktrees)',
        checkboxDefault: Boolean(ctx?.state?.settings?.worktreeAutoCleanup),
        onConfirm: async ({ checked }) => {
          const res = await ctx.invokeIpc('workspace:remove', { workspaceDir: dir, deleteWorktrees: checked });
          ctx?.showToast?.(`Removed "${item.workspaceName || baseName(dir)}"${res?.removedWorktrees ? ` (${res.removedWorktrees} worktree(s) cleaned)` : ''}`);
          await ctx?.loadWorkspaceContext?.();
          await onRefresh();
        },
      }));
      btnRow.append(archBtn, remBtn); tdAction.append(btnRow);
      tr.append(el('td', null, item.workspaceName || baseName(dir), null, { fontWeight: '600' }), el('td', 'mono secondary', dir, null, { fontSize: '11.5px', wordBreak: 'break-all' }), tdStat, tdAction);
      tbody.append(tr);
    }
  };
  card.append(head, table);
  return { card, render };
}
