/** @fileoverview Pending queue/steer card wiring extracted from node-harness.view.js. */

/** Infers fallback context window size when model discovery metadata lacks it. */
export function inferFallbackContextWindow(modelId) {
  const id = String(modelId || '');
  if (/^gemini-/i.test(id)) return 1_000_000;
  if (/^gpt-4\.1/i.test(id)) return 1_047_576;
  if (/^gpt-5/i.test(id)) return 400_000;
  if (/^(?:claude-|o[134](?:-|$))/i.test(id)) return 200_000;
  return 128_000;
}

/** Infers pricing-cliff token threshold for long-context surcharge tiers. */
export function inferPricingCliffTokens(modelId) {
  const id = String(modelId || '');
  if (/claude-haiku-5-5/i.test(id)) return 100_000;
  if (/gemini-(?:2\.5-pro|3(?:\.1)?-pro|4)|claude-sonnet-4-[56]/i.test(id)) return 200_000;
  return null;
}

/** Appends an interactive queued or steered message card wired to IPC edit/delete calls. */
export function renderPendingTurnCard({ ctx, trail, mode, node, conv, res, prompt }) {
  const isSteer = res.status === 'STEERED';
  const scopeBase = {
    mode,
    ...(mode === 'project' ? { nodeId: node.id, workspaceId: ctx?.state?.workspaceId } : { conversationId: conv.id }),
    kind: isSteer ? 'steered' : 'queued',
    itemId: res.queueItemId,
    ...(res.runId ? { runId: res.runId } : {}),
  };
  trail.appendPendingMessageCard({
    kind: isSteer ? 'steered' : 'queued',
    itemId: res.queueItemId,
    prompt,
    queuePosition: res.queuePosition || 1,
    onEdit: async (nextPrompt) => {
      if (!res.queueItemId) return false;
      try {
        const r = await ctx.invokeIpc('orchestrator:updatePendingMessage', { ...scopeBase, prompt: nextPrompt });
        if (r?.updated) { ctx?.showToast?.('Pending message updated'); return true; }
        ctx?.showToast?.('Message was already read by the agent', 'error');
        return false;
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); return false; }
    },
    onDelete: async () => {
      if (!res.queueItemId) return false;
      try {
        const r = await ctx.invokeIpc('orchestrator:deletePendingMessage', scopeBase);
        if (r?.deleted) { ctx?.showToast?.('Pending message removed'); return true; }
        ctx?.showToast?.('Message was already read by the agent', 'error');
        return false;
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); return false; }
    },
  });
  ctx?.showToast?.(isSteer ? 'Steer queued for active run' : `Turn queued (#${res.queuePosition || 1})`);
}

/** Handles slash-prefixed `/auto:<id>` workflow invocations in project mode. */
export async function tryInvokeAutomationSlash({ ctx, mode, node, prompt, composer, reloadTx }) {
  if (mode !== 'project' || !/^\/auto:([^\s]+)/i.test(prompt)) return false;
  const autoId = prompt.match(/^\/auto:([^\s]+)/i)[1];
  try {
    const res = await ctx.invokeIpc('automation:invoke', { automationId: autoId, parentNodeId: node.id });
    composer.resetInputs();
    ctx?.showToast?.(`Automation "${res?.automation?.title || autoId}" ${res?.status === 'BLOCKED' ? 'blocked' : 'completed'}`, res?.status === 'BLOCKED' ? 'error' : 'info');
    await reloadTx(); ctx?.refreshTopTelemetry?.();
  } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  return true;
}
