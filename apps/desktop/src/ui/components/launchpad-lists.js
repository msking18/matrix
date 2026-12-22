/** @fileoverview Impromptu Conversations & Recent Projects list cards for Home (Launchpad). */
import { h } from './dom.js';
import { mxButton, mxEmptyState, mxOverflowMenu, mxProviderChip, mxStatus } from './mx-primitives.js';
import { openPromoteProjectModal } from './promote-project-modal.js';
import { openConfirmModal } from './confirm-modal.js';

const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');
const normPath = (dir) => { const s = String(dir || '').trim().replace(/[\\/]+$/, ''); return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s; };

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

/** Builds the Quick Chats (Impromptu Conversations) card with inline Quick Chat creator. */
export function createImpromptuCard(ctx, impData, onRefresh) {
  const activeList = Array.isArray(impData?.active) ? impData.active : [];
  const archivedList = Array.isArray(impData?.archived) ? impData.archived : [];
  const countBadge = h('span', { className: 'mx-tag' }, `${activeList.length} chats`);
  const topicIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Quick chat title (optional)...' });
  const quickBtn = mxButton({
    label: 'Quick chat',
    iconName: 'add',
    variant: 'primary',
    size: 'sm',
    onClick: () => startQuickChat(),
  });

  const startQuickChat = () => void runBtn(ctx, quickBtn, async () => {
    const res = await ctx.invokeIpc('impromptu:create', {
      title: topicIn.value.trim() || undefined,
      provider: ctx?.state?.activeProvider || 'gemini',
      modelId: ctx?.state?.activeModelId || 'gemini-2.5-pro',
      apiKeyId: ctx?.state?.activeApiKeyId ?? null,
    });
    topicIn.value = '';
    await ctx?.refreshQuickChats?.();
    if (res?.conversation?.id && ctx?.openImpromptuHarness) await ctx.openImpromptuHarness(res.conversation.id);
    else await onRefresh();
  });
  topicIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); startQuickChat(); } });

  const tbody = h('tbody');
  const tableWrap = h('div', { className: 'mx-table-scroll' },
    h('table', { className: 'mx-table' },
      h('thead', null, h('tr', null, h('th', null, 'Conversation'), h('th', null, 'Model'), h('th', null, 'Usage'), h('th', { className: 'mx-num' }, 'Actions'))),
      tbody,
    ),
  );
  const emptyHost = h('div');

  const card = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('h2', { className: 'mx-sec-title' }, 'Quick Chats'), countBadge),
      h('div', { className: 'mx-tool-actions' }, topicIn, quickBtn),
    ),
    tableWrap,
    emptyHost,
  );

  const render = (mode, query) => {
    const src = mode === 'archived' ? archivedList : activeList;
    const q = String(query || '').trim().toLowerCase();
    const rows = q ? src.filter((c) => {
      const o = c.orchestrateEnabled ? (c.orchestrationOverride?.orchestrator || ctx?.state?.settings?.orchestration?.orchestrator) : null;
      return `${c.title} ${c.provider} ${c.modelId} ${o?.provider || ''} ${o?.modelId || ''} ${c.promotedWorkspaceDir || ''}`.toLowerCase().includes(q);
    }) : src;
    countBadge.textContent = `${rows.length} / ${src.length} ${mode}`;
    if (!rows.length) {
      tableWrap.hidden = true;
      emptyHost.replaceChildren(mxEmptyState({
        title: `No ${mode} quick chats`,
        description: mode === 'active' ? 'Start a quick chat without opening a project workspace.' : 'Archived quick chats appear here.',
      }));
      return;
    }
    tableWrap.hidden = false;
    emptyHost.replaceChildren();
    tbody.replaceChildren(...rows.map((conv) => {
      const isArch = Boolean(conv.archivedAt);
      const usageText = conv.totalInputTokens || conv.totalOutputTokens
        ? `In ${Number(conv.totalInputTokens || 0).toLocaleString()} / Out ${Number(conv.totalOutputTokens || 0).toLocaleString()} · $${Number(conv.totalCostUsd ?? 0).toFixed(4)}`
        : `${Number(conv.totalTokens ?? 0).toLocaleString()} tok · $${Number(conv.totalCostUsd ?? 0).toFixed(4)}`;

      const orch = conv.orchestrateEnabled ? (conv.orchestrationOverride?.orchestrator || ctx?.state?.settings?.orchestration?.orchestrator) : null;
      const hasDistinctOrch = Boolean(orch?.provider && orch?.modelId && (orch.provider !== conv.provider || orch.modelId !== conv.modelId));
      const modelCell = hasDistinctOrch
        ? h('div', { className: 'mx-tool-meta' },
            mxProviderChip(orch.provider, { showGateway: false, modelLabel: orch.modelId }),
            h('span', { className: 'mx-tag', title: `Orchestrator · Executor: ${conv.provider || 'gemini'}/${conv.modelId || '-'}` }, 'Orchestrated'),
          )
        : mxProviderChip(conv.provider || 'gemini', { showGateway: false, modelLabel: conv.modelId });

      return h('tr', null,
        h('td', null,
          h('div', { className: 'mx-tool-meta' },
            h('strong', null, conv.title || 'Untitled Quick Chat'),
            conv.promotedWorkspaceDir ? h('span', { className: 'mx-tag', dataset: { tone: 'ok' }, title: conv.promotedWorkspaceDir }, 'Promoted') : null,
          ),
        ),
        h('td', null, modelCell),
        h('td', { className: 'mx-mono mx-tabular' }, usageText),
        h('td', { className: 'mx-num' },
          h('div', { className: 'mx-key-actions' },
            mxButton({ label: 'Open', variant: isArch ? 'secondary' : 'primary', size: 'sm', onClick: () => { void ctx?.openImpromptuHarness?.(conv.id); } }),
            mxOverflowMenu({
              triggerLabel: `More actions for ${conv.title || 'Quick Chat'}`,
              items: [
                { label: 'Promote to project', icon: 'branch', onSelect: () => openPromoteProjectModal(ctx, conv, onRefresh) },
                {
                  label: isArch ? 'Restore' : 'Archive',
                  icon: 'clock',
                  onSelect: () => void runBtn(ctx, null, async () => {
                    await ctx.invokeIpc('impromptu:setArchived', { conversationId: conv.id, archived: !isArch });
                    ctx?.showToast?.(`${isArch ? 'Restored' : 'Archived'} "${conv.title}"`);
                    await ctx?.refreshQuickChats?.();
                    await onRefresh();
                  }),
                },
                {
                  label: 'Delete',
                  icon: 'trash',
                  danger: true,
                  onSelect: () => openConfirmModal({
                    title: 'Delete Quick Chat',
                    message: `Permanently delete "${conv.title || 'Untitled Quick Chat'}" and all its transcript turns?`,
                    confirmLabel: 'Delete Permanently',
                    danger: true,
                    onConfirm: async () => {
                      await ctx.invokeIpc('impromptu:delete', { conversationId: conv.id });
                      ctx?.showToast?.(`Deleted "${conv.title}"`);
                      await ctx?.refreshQuickChats?.();
                      await onRefresh();
                    },
                  }),
                },
              ],
            }),
          ),
        ),
      );
    }));
  };
  return { card, render };
}

/** Builds the Recent Projects card backed by `workspace:listRegistry` and `ctx.state`. */
export function createWorkspacesCard(ctx, buckets, onRefresh, onOpenProject) {
  const activeDir = String(ctx?.state?.workspaceDir || '').trim();
  const countBadge = h('span', { className: 'mx-tag' }, `${buckets.active.length} projects`);
  const tbody = h('tbody');
  const tableWrap = h('div', { className: 'mx-table-scroll' },
    h('table', { className: 'mx-table' },
      h('thead', null, h('tr', null, h('th', null, 'Project'), h('th', null, 'Path'), h('th', null, 'Status'), h('th', { className: 'mx-num' }, 'Actions'))),
      tbody,
    ),
  );
  const emptyHost = h('div');

  const card = h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('h2', { className: 'mx-sec-title' }, 'Recent Projects'), countBadge),
    ),
    tableWrap,
    emptyHost,
  );

  const render = (mode, query) => {
    const src = mode === 'archived' ? buckets.archived : buckets.active;
    const q = String(query || '').trim().toLowerCase();
    const list = q ? src.filter((w) => `${w.workspaceName || ''} ${w.workspaceDir}`.toLowerCase().includes(q)) : src;
    countBadge.textContent = `${list.length} / ${src.length} projects`;
    if (!list.length) {
      tableWrap.hidden = true;
      emptyHost.replaceChildren(mxEmptyState({
        title: `No ${mode} projects`,
        description: mode === 'active' ? 'Use Add project to create, open, or clone a workspace.' : 'Archived projects appear here.',
      }));
      return;
    }
    tableWrap.hidden = false;
    emptyHost.replaceChildren();
    tbody.replaceChildren(...list.map((item, idx) => {
      const dir = item.workspaceDir;
      const isAct = Boolean(activeDir) && normPath(dir) === normPath(activeDir);
      const isArch = Boolean(item.archivedAt);
      const isPrimaryResume = !isArch && (isAct || idx === 0);

      const overflowItems = [];
      if (!(!isArch && isAct)) {
        overflowItems.push({
          label: isArch ? 'Restore' : 'Archive',
          icon: 'clock',
          onSelect: () => void runBtn(ctx, null, async () => {
            await ctx.invokeIpc('workspace:setArchived', { workspaceDir: dir, archived: !isArch });
            ctx?.showToast?.(`${isArch ? 'Restored' : 'Archived'} workspace "${item.workspaceName || baseName(dir)}"`);
            await onRefresh();
          }),
        });
      }
      if (!isAct) {
        overflowItems.push({
          label: 'Remove',
          icon: 'trash',
          danger: true,
          onSelect: () => openConfirmModal({
            title: 'Remove Project from Matrix',
            message: `Unlink "${item.workspaceName || baseName(dir)}" from Matrix? Your source directory (${dir}) will NOT be deleted.`,
            confirmLabel: 'Remove Project',
            danger: true,
            checkboxLabel: 'Also delete Matrix-managed git worktrees (.matrix/worktrees)',
            checkboxDefault: Boolean(ctx?.state?.settings?.worktreeAutoCleanup),
            onConfirm: async ({ checked }) => {
              const res = await ctx.invokeIpc('workspace:remove', { workspaceDir: dir, deleteWorktrees: checked });
              ctx?.showToast?.(`Removed "${item.workspaceName || baseName(dir)}"${res?.removedWorktrees ? ` (${res.removedWorktrees} worktree(s) cleaned)` : ''}`);
              await ctx?.loadWorkspaceContext?.();
              await onRefresh();
            },
          }),
        });
      }

      return h('tr', null,
        h('td', null, h('strong', null, item.workspaceName || baseName(dir))),
        h('td', { className: 'mx-meta-line' }, dir),
        h('td', null, mxStatus(isArch ? 'paused' : isAct ? 'active' : 'idle', { text: isArch ? 'ARCHIVED' : isAct ? 'ACTIVE' : 'SAVED' })),
        h('td', { className: 'mx-num' },
          h('div', { className: 'mx-key-actions' },
            !isArch ? mxButton({
              label: isPrimaryResume ? 'Resume' : 'Open',
              variant: isPrimaryResume ? 'primary' : 'secondary',
              size: 'sm',
              onClick: (ev) => (isAct ? void ctx?.switchView?.('dag') : void onOpenProject(ctx, ev.currentTarget, { mode: 'LOCAL', path: dir }, `Switched to ${baseName(dir)}`)),
            }) : null,
            overflowItems.length ? mxOverflowMenu({ triggerLabel: `More actions for ${item.workspaceName || baseName(dir)}`, items: overflowItems }) : null,
          ),
        ),
      );
    }));
  };
  return { card, render };
}
