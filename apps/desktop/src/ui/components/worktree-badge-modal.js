/**
 * @fileoverview Modal dialog for inspecting per-chat Git worktree diffs, merging
 * changes back into the workspace root, or removing the worktree.
 */
import { mountModal } from './workspace-modals.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Opens the Worktree Diff / Merge / Remove inspector modal for a chat node. */
export async function openWorktreeInspectorModal({ ctx, workspaceId, nodeId, branch, worktreePath, onChanged }) {
  const diff = await ctx.invokeIpc('worktree:diff', { nodeId, worktreePath }, workspaceId).catch((err) => ({
    files: [], diffText: err instanceof Error ? err.message : String(err), worktreePath: worktreePath || '',
  }));

  mountModal(`Chat Worktree · ${branch || nodeId}`, false, (body, close) => {
    const meta = mk('div', 'card');
    meta.append(
      mk('div', 'mono', `Branch: ${branch || `chat-${nodeId}`}`),
      mk('div', 'mono secondary', `Path: ${diff.worktreePath || worktreePath || 'unknown'}`),
      mk('div', 'mono secondary', `Changed files: ${Array.isArray(diff.files) ? diff.files.length : 0}`),
    );

    const pre = mk('pre', 'diff-pre mono', diff.diffText || '(No uncommitted or branch diff)');
    const actions = mk('div', 'modal-actions');
    const mergeBtn = mk('button', 'btn btn-primary', 'Merge into Root', { type: 'button' });
    const removeBtn = mk('button', 'btn btn-danger', 'Remove Worktree', { type: 'button' });
    const closeBtn = mk('button', 'btn btn-ghost', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);

    mergeBtn.addEventListener('click', async () => {
      mergeBtn.disabled = true;
      try {
        const res = await ctx.invokeIpc('worktree:merge', { nodeId, worktreePath, branch }, workspaceId);
        if (res?.merged) {
          ctx?.showToast?.(res.summary || 'Worktree merged into root');
          await onChanged?.({ merged: true });
          close();
        } else {
          ctx?.showToast?.(`Merge conflict (${(res?.conflictFiles || []).join(', ')})`, 'error');
          mergeBtn.disabled = false;
        }
      } catch (err) {
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        mergeBtn.disabled = false;
      }
    });

    removeBtn.addEventListener('click', async () => {
      removeBtn.disabled = true;
      try {
        await ctx.invokeIpc('worktree:remove', { nodeId, worktreePath, branch }, workspaceId);
        ctx?.showToast?.('Chat worktree removed');
        await onChanged?.({ removed: true });
        close();
      } catch (err) {
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        removeBtn.disabled = false;
      }
    });

    actions.append(closeBtn, removeBtn, mergeBtn);
    body.append(meta, pre, actions);
  });
}
