/**
 * @fileoverview Extended IPC handler factory for Global+Project Settings, Archive/Delete
 * lifecycle (Conversations, Features, Quick Chat, Workspaces), File Search, Stack Detection,
 * and Context Compaction.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getModelPricing, type ModelPricing } from '../../../../../packages/metering/src/index.ts';
import { getCachedSandboxCapabilities, pruneWorkspaceCheckpoints } from '../../../../../packages/sandbox/src/index.ts';
import { MatrixDatabase } from '../../../../../packages/storage/src/index.ts';
import { isQuickChatMode } from '../../ipc/harness-contracts.ts';
import type { SettingsArchiveIpcChannelMap } from '../../ipc/settings-archive-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { recomputeQuickChatUsageCosts, recomputeWorkspaceUsageCosts } from '../registry/pricing-recompute.helper.ts';
import { cleanupRegisteredProjectCheckpoints } from '../workspace/checkpoint-cleanup.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { detectDirectoryStack } from '../workspace/workspace-service.ts';
import { listWorkspaceTree } from '../workspace/workspace-tree.helper.ts';
import { exportConversationEvalSnapshot, formatConversationJson, formatConversationMarkdown } from '../project/conversation-export.helper.ts';
import { buildCompactedHistoryBlock } from '../turns/context/context-window.helper.ts';
import { selectEligibleHistory } from '../turns/context/prompt-budget.ts';

/** Dependencies injected into {@link createSettingsArchiveHandlers}. */
export interface SettingsArchiveHandlerDeps {
  getRuntime: () => WorkspaceRuntime;
  getOpenRuntime?: (workspaceDir: string) => WorkspaceRuntime | null;
  globalRegistry: GlobalRegistryService;
}

type TypedHandlers = {
  [K in keyof SettingsArchiveIpcChannelMap]: (req: SettingsArchiveIpcChannelMap[K]['req']) => Promise<SettingsArchiveIpcChannelMap[K]['res']>;
};

/** Builds the typed settings, archive/delete, search, stack-detection, and compaction IPC handlers. */
export function createSettingsArchiveHandlers(deps: SettingsArchiveHandlerDeps): TypedHandlers {
  const { getRuntime, globalRegistry } = deps;
  const readSandboxStatus = () => {
    const caps = getCachedSandboxCapabilities({ triggerBackgroundRefresh: true });
    if (!caps) {
      return {
        platform: process.platform,
        effectiveTier: 'Detecting…',
        hasDocker: false,
        hasPodman: false,
        hasBwrap: false,
        bwrapUserNsOk: false,
        hasSandboxExec: false,
        hasWslBwrap: false,
      };
    }
    const effectiveTier =
      caps.platform === 'linux' && caps.hasBwrap && caps.bwrapUserNsOk ? 'TIER1_KERNEL (bwrap)'
        : caps.platform === 'darwin' && caps.hasSandboxExec ? 'TIER1_KERNEL (sandbox-exec)'
          : caps.platform === 'win32' && caps.hasWslBwrap ? 'TIER1_WSL2_BWRAP (WSL2 bwrap)'
            : caps.hasDocker ? 'TIER2_CONTAINER (Docker)'
              : caps.hasPodman ? 'TIER2_CONTAINER (Podman)'
                : 'HOST_DEGRADED (Approval gates enforced)';
    return {
      platform: caps.platform,
      effectiveTier,
      hasDocker: caps.hasDocker,
      hasPodman: caps.hasPodman,
      hasBwrap: caps.hasBwrap,
      bwrapUserNsOk: caps.bwrapUserNsOk,
      hasSandboxExec: caps.hasSandboxExec,
      hasWslBwrap: caps.hasWslBwrap,
    };
  };
  const readEffective = () => {
    const rt = getRuntime();
    const global = globalRegistry.settings.getGlobalSettings();
    return { global, projectOverrides: rt.workspaceService.getProjectOverrides(), effective: rt.workspaceService.getSettings(), sandboxStatus: readSandboxStatus() };
  };

  return {
    'settings:getEffective': async () => readEffective(),
    'settings:updateGlobal': async (req) => {
      globalRegistry.settings.updateGlobalSettings(req);
      return readEffective();
    },
    'settings:updateProjectOverrides': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      rt.workspaceService.updateSettings(req);
      return readEffective();
    },
    'settings:resetProjectOverrides': async () => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      rt.workspaceService.resetProjectOverrides();
      return readEffective();
    },
    'quickChat:delete': async (req) => globalRegistry.quickChats.delete(req.conversationId),
    // DEV_COMPAT(MX-141): remove legacy impromptu:delete alias before v1.0.0 release
    'impromptu:delete': async (req) => globalRegistry.quickChats.delete(req.conversationId),
    'workspace:remove': async (req) => {
      const rt = getRuntime();
      const res = globalRegistry.removeWorkspace(req.workspaceDir, { deleteWorktrees: req.deleteWorktrees });
      if (rt.hasWorkspace) rt.workspaceService.removeRecentWorkspace(req.workspaceDir);
      return res;
    },
    'conversation:setArchived': async (req) => getRuntime().dagLifecycle.setNodeArchived(req.nodeId, req.archived, Boolean(req.cascade)),
    'conversation:deleteNode': async (req) => {
      const rt = getRuntime();
      const res = rt.dagLifecycle.deleteNode(req.nodeId, Boolean(req.cascade));
      if (res.deletedNodeIds.length > 0) rt.projectGraph.cleanupRemovedNodes(res.deletedNodeIds);
      return res;
    },
    'conversation:listArchived': async () => getRuntime().dagLifecycle.listArchived(getRuntime().projectId),
    'conversation:compactNode': async (req) => {
      const rt = getRuntime();
      const node = rt.dagRepo.getNode(req.nodeId);
      if (!node) throw new Error(`Conversation node "${req.nodeId}" not found.`);
      const turns = rt.turnsRepo.listNodeTranscript(node.id);
      const eligible = selectEligibleHistory(turns);
      const focus = typeof req.focus === 'string' && req.focus.trim() ? req.focus.trim() : undefined;
      const compactedBlock = buildCompactedHistoryBlock({ turns: eligible, focus });
      const recent = turns.filter((t) => t.content.trim()).slice(-10);
      const summaryLines = recent.map((t) => `- [${t.role}] ${t.content.replace(/\s+/g, ' ').trim().slice(0, 180)}`);
      const handoffMarkdown = [
        '<MATRIX_COGNITIVE_HANDOFF>',
        `node: ${node.id} (${node.title})`,
        `model: ${node.activeProvider}/${node.activeModelId}`,
        `compacted_turns: ${turns.length}`,
        ...(focus ? [`focus: ${focus}`] : []),
        'summary:',
        ...(summaryLines.length ? summaryLines : ['- (No prior turns recorded)']),
        '</MATRIX_COGNITIVE_HANDOFF>',
      ].join('\n');
      rt.dagRepo.updateNodeStatus(node.id, node.status, { cognitiveHandoffMd: handoffMarkdown });
      rt.turnsRepo.createTurn({
        projectId: rt.projectId, conversationNodeId: node.id,
        role: 'system', status: 'COMPLETED', provider: node.activeProvider, modelId: node.activeModelId,
        content: `Compacted ${turns.length} turn(s)${focus ? ` (focus: ${focus})` : ''}.\n\n${compactedBlock}\n\n${handoffMarkdown}`,
      });
      return { nodeId: node.id, handoffMarkdown, compactedTurns: turns.length };
    },
    'conversation:export': async (req) => {
      const rt = getRuntime();
      let payload: Parameters<typeof formatConversationMarkdown>[0];
      if (isQuickChatMode(req.mode)) {
        const cid = req.conversationId?.trim() || '';
        const qcRes = globalRegistry.quickChats.getTranscript(cid);
        const conv = qcRes?.conversation ?? globalRegistry.quickChats.get(cid);
        if (!conv) throw new Error(`Quick chat "${cid}" not found.`);
        const turns = Array.isArray(qcRes?.transcript) ? qcRes.transcript : [];
        payload = { mode: 'quick_chat', format: req.format, id: conv.id, title: conv.title, provider: conv.provider, modelId: conv.modelId, workspaceDir: conv.workingDir || undefined, turns, evalOptions: { slug: req.slug, category: req.category, difficulty: req.difficulty, verifyCommand: req.verifyCommand } };
      } else {
        if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
        const nid = req.nodeId?.trim() || '';
        const node = rt.dagRepo.getNode(nid);
        if (!node) throw new Error(`Conversation node "${nid}" not found.`);
        const txRes = rt.turnService.getNodeTranscript(nid);
        const turns = Array.isArray(txRes?.transcript) ? txRes.transcript : [];
        const phase = (txRes?.node as { phase?: string } | undefined)?.phase;
        payload = { mode: 'project', format: req.format, id: node.id, title: node.title || node.id, phase, provider: node.activeProvider, modelId: node.activeModelId, workspaceDir: rt.workspaceDir, turns, evalOptions: { slug: req.slug, category: req.category, difficulty: req.difficulty, verifyCommand: req.verifyCommand } };
      }
      const dlp = rt.hasWorkspace ? rt.dlpFirewall : globalRegistry.vault.dlpFirewall;
      if (req.format === 'markdown') return formatConversationMarkdown(payload, dlp);
      if (req.format === 'json') return formatConversationJson(payload, dlp);
      return exportConversationEvalSnapshot(payload, dlp);
    },
    'workspace:searchFiles': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) return req?.includeFolders ? { files: [], folders: [] } : { files: [] };
      if (req?.includeFolders) return rt.workspaceService.searchFiles(req.query, req.limit ?? 40, true);
      return { files: rt.workspaceService.searchFiles(req?.query, req?.limit ?? 40) };
    },
    'workspace:listTree': async (req) => {
      const rt = getRuntime();
      if (req?.conversationId) {
        const rootDir = globalRegistry.quickChats.get(req.conversationId)?.workingDir ?? '';
        return listWorkspaceTree(rootDir, { dirPath: req.dirPath, showHidden: req.showHidden, compact: req.compact });
      }
      if (!rt.hasWorkspace || !rt.workspaceDir) return { roots: [], path: '', entries: [] };
      const folders = rt.workspaceSettingsStore.getSettings().folders;
      return listWorkspaceTree(rt.workspaceDir, { dirPath: req?.dirPath, showHidden: req?.showHidden, compact: req?.compact }, folders);
    },
    'workspace:detectStack': async (req) => {
      const dirPath = req?.dirPath?.trim() || getRuntime().workspaceDir;
      if (!dirPath) return { dirPath: '', tags: [] };
      return { dirPath, tags: detectDirectoryStack(dirPath) };
    },
    'finops:updateModelPricing': async (req) => {
      const modelKey = req.modelId.trim();
      if (!modelKey) throw new Error('modelId is required.');
      const nextGlobal = globalRegistry.settings.updateGlobalSettings({ customPricingCatalog: { [modelKey]: req.pricing as ModelPricing | null } });
      let updatedCount = 0;
      if (req.recalculateExisting !== false) {
        const rt = getRuntime(), keys = globalRegistry.vault.keysRepo.listKeys(), targetModel = { provider: req.provider, modelId: modelKey };
        const customCatalog = nextGlobal.customPricingCatalog;
        if (rt.hasWorkspace) updatedCount += recomputeWorkspaceUsageCosts({ db: rt.db.raw, customCatalog, keys, targetModel });
        for (const ws of globalRegistry.listWorkspaces(false).active) {
          if (rt.hasWorkspace && ws.workspaceDir === rt.workspaceDir) continue;
          const pooled = deps.getOpenRuntime?.(ws.workspaceDir) ?? null;
          if (pooled && pooled.hasWorkspace) {
            updatedCount += recomputeWorkspaceUsageCosts({ db: pooled.db.raw, customCatalog, keys, targetModel });
            continue;
          }
          const dbPath = join(ws.workspaceDir, '.matrix', 'matrix.db');
          if (!existsSync(dbPath)) continue;
          const wdb = new MatrixDatabase(dbPath);
          try { updatedCount += recomputeWorkspaceUsageCosts({ db: wdb.raw, customCatalog, keys, targetModel }); } finally { wdb.close(); }
        }
        updatedCount += recomputeQuickChatUsageCosts({ db: globalRegistry.rawDb, customCatalog, keys, targetModel });
      }
      return { updatedCount, effectivePricing: getModelPricing(req.provider, modelKey, nextGlobal.customPricingCatalog), settings: readEffective() };
    },
    'checkpoints:cleanup': async (req) => {
      const rt = getRuntime();
      if (req?.scope === 'active') {
        if (!rt.hasWorkspace || !rt.workspaceDir) {
          return { scannedWorkspaces: 0, cleanedWorkspaces: 0, removedCheckpoints: 0, removedObjects: 0, reclaimedBytes: 0, perWorkspace: [] };
        }
        const retentionCount = rt.workspaceService.getSettings().checkpointRetentionCount ?? 50;
        const res = pruneWorkspaceCheckpoints(rt.workspaceDir, retentionCount);
        const cleaned = res.removedCheckpoints > 0 || res.removedObjects > 0;
        return {
          scannedWorkspaces: 1,
          cleanedWorkspaces: cleaned ? 1 : 0,
          removedCheckpoints: res.removedCheckpoints,
          removedObjects: res.removedObjects,
          reclaimedBytes: res.reclaimedBytes,
          perWorkspace: [res],
        };
      }
      return cleanupRegisteredProjectCheckpoints(globalRegistry, {
        workspaceDirs: rt.hasWorkspace && rt.workspaceDir ? [rt.workspaceDir] : [],
      });
    },
  };
}
