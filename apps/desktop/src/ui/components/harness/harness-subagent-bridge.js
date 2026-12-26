/** @fileoverview Live polling, follow-up messaging, cancel, and revert bridge for Sub-Agent Node Harness views. */
import { buildSubAgentTranscript } from './harness-composer-helpers.js';

/** Creates a lifecycle bridge connecting a SubAgentRunView to the Node Harness trail, header, drawer, and composer. */
export function createSubAgentHarnessBridge({ ctx, initialRun, trail, header, drawer, composer, isDisposed }) {
  let curRun = initialRun;
  let pollTimer = null;
  let busy = false;

  const dispose = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  let lastRunKey = '';
  const syncRun = (nextRun) => {
    if (!nextRun || isDisposed?.()) return;
    curRun = nextRun;
    const lastStep = curRun.steps?.at?.(-1);
    const nextKey = JSON.stringify([curRun.status, curRun.costUsd, curRun.totalTokens, curRun.messages?.length ?? 0, curRun.steps?.length ?? 0, lastStep?.text?.length ?? lastStep?.output?.length ?? 0, curRun.editedFiles?.length ?? 0]);
    if (nextKey === lastRunKey) return;
    lastRunKey = nextKey;
    trail.renderTranscript(buildSubAgentTranscript(curRun), undefined, {
      isExternalActive: curRun.status === 'RUNNING' || curRun.status === 'QUEUED',
      preserveViewState: true,
    });
    header.syncSubAgent?.(curRun);
    for (const fp of curRun.editedFiles || []) drawer?.recordModifiedFile?.(fp, '', 'edit_file');
    header.syncStats(curRun.costUsd, curRun.totalTokens);
  };

  const startPolling = () => {
    dispose();
    if (isDisposed?.() || curRun?.status !== 'RUNNING') return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (isDisposed?.()) return;
      const isHidden = typeof document !== 'undefined' && document.hidden;
      const isDetached = typeof header?.el?.isConnected === 'boolean' && !header.el.isConnected;
      if (!isHidden && !isDetached) {
        try {
          const res = await ctx.invokeIpc('subagent:get', { subagentId: curRun.subagentId });
          if (!isDisposed?.() && res?.run) syncRun(res.run);
        } catch { /* ignore transient poll errors */ }
      }
      if (!isDisposed?.() && curRun?.status === 'RUNNING') startPolling();
    }, 1000);
  };

  const submitMessage = async (prompt) => {
    if (!prompt || busy || isDisposed?.()) return;
    busy = true;
    try {
      const res = await ctx.invokeIpc('subagent:sendMessage', { subagentId: curRun.subagentId, prompt });
      if (isDisposed?.()) return;
      composer?.resetInputs?.();
      if (res?.run) syncRun(res.run);
      ctx?.showToast?.(res?.mode === 'injected' ? 'Guidance sent to running sub-agent' : 'Sub-agent replied');
      if (curRun?.status === 'RUNNING') startPolling();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
    }
  };

  const cancel = async (revert) => {
    if (busy || isDisposed?.()) return;
    busy = true;
    dispose();
    try {
      const r = await ctx.invokeIpc('subagent:cancel', { subagentId: curRun.subagentId, revert: Boolean(revert) });
      if (isDisposed?.()) return;
      ctx?.showToast?.(revert ? `Cancelled & reverted ${r?.restoredFiles?.length ?? 0} file(s)` : 'Sub-agent cancelled');
      if (curRun.parentNodeId) await ctx?.openNodeHarness?.(curRun.parentNodeId);
      else await ctx?.switchView?.('dag');
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
    }
  };

  const revert = async () => {
    if (busy || isDisposed?.()) return;
    busy = true;
    try {
      const r = await ctx.invokeIpc('subagent:revert', { subagentId: curRun.subagentId });
      if (isDisposed?.()) return;
      ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`);
      const res = await ctx.invokeIpc('subagent:get', { subagentId: curRun.subagentId });
      if (!isDisposed?.() && res?.run) syncRun(res.run);
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
    }
  };

  return { syncRun, startPolling, submitMessage, cancel, revert, dispose };
}
