/** @fileoverview Pure helper utilities for `node-harness.view.js` (stats aggregation, entry mapping, slash commands). */

export const sumTx = (list) => (list || []).reduce((a, t) => ({
  cost: a.cost + Number(t.costUsd || 0),
  tokens: a.tokens + Number(t.tokens ?? t.totalTokens ?? 0),
  inTok: a.inTok + Number(t.inputTokens || 0),
  outTok: a.outTok + Number(t.outputTokens || 0),
  inCost: a.inCost + Number(t.inputCostUsd || 0),
  outCost: a.outCost + Number(t.outputCostUsd || 0),
}), { cost: 0, tokens: 0, inTok: 0, outTok: 0, inCost: 0, outCost: 0 });

export const userEntry = (input, provider, modelId, id, turnIndex) => ({
  id, turnIndex, content: input.prompt, provider, modelId,
  skills: input.skillNames, files: input.filePaths, folders: input.folderPaths,
  mcpTools: input.mcpServerIds, attachments: input.attachments,
});

/** Dispatches slash commands (`/archive`, `/model`, `/compact`, `/branch`) in the Harness composer. */
export async function handleHarnessSlashCommand({ command, args, mode, node, curProvider, curModelId, ctx, handleArchive, reloadTx }) {
  try {
    if (command === 'archive') { await handleArchive(); return; }
    if (command === 'model') { document.getElementById('llm-switcher-trigger')?.click(); return; }
    if (command === 'compact' && mode === 'project') {
      const res = await ctx.invokeIpc('conversation:compactNode', { nodeId: node.id });
      ctx?.showToast?.(`Compacted ${res.compactedTurns} turn(s) into handoff packet`);
      await reloadTx();
      return;
    }
    if (command === 'branch' && mode === 'project') {
      const title = args || `${node.data?.label || node.id} · Branch`;
      const res = await ctx.invokeIpc('conversation:createNode', {
        title, phase: node.data?.phase || 'EXECUTE', groupId: node.data?.groupId || null,
        parentNodeId: node.id, provider: curProvider, modelId: curModelId,
      });
      ctx?.showToast?.(`Branched "${title}"`);
      if (res?.node?.id) await ctx?.openNodeHarness?.(res.node.id);
    }
  } catch (err) {
    ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
  }
}
