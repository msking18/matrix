/**
 * @fileoverview Mode-scoped agent tool executor (`project` vs permission-gated `quick_chat`),
 * scoped workspace/external containment, permission gating, fail-closed snapshots, and DLP scrubbing.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NormalizedToolCall, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { DagRepository, ProvenanceRepository, TurnsRepository, WorkspaceTasksRepository } from '../../../../../../packages/storage/src/index.ts';
import { DlpSecretFirewall } from '../../../../../../packages/security-vault/src/index.ts';
import { isQuickChatMode, type HarnessAttachmentInput } from '../../../ipc/harness-contracts.ts';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { QuickChatTasksStore } from '../../registry/quick-chat-tasks-store.ts';
import { CustomizationsScanner } from '../../customizations/customizations-scanner.ts';
import { SkillsManagerService } from '../../customizations/skills-manager-service.ts';
import type { TurnExecutionService } from '../turn-execution-service.ts';
import { getModeToolDefinitions, VALID_MEMORY_CATEGORIES } from './agent-tools-defs.ts';
import { buildBoundedMemoryJson, buildCompactCapabilitiesJson, capShellJsonOutput, capSkillBody } from './tool-output-budget.helper.ts';
import type { WorkspaceSettings } from '../../workspace/workspace-settings-store.ts';
import { mapToolToCapability, type ToolCapability } from '../guards/tool-approval-broker.ts';
import { execQuickChatShellCommandAsync } from '../guards/quick-chat-workspace.helper.ts';
import type { BackgroundTaskManager } from '../runtime/background-task-manager.ts';
import { ensureShellCheckpoint, normQuickChatRel, rollbackFileSnapshots, runDeleteFile, runInspectAttachment, runMoveFile, runMultiEdit, runScopedWriteOrEdit, type FileSnapshotEntry } from './tool-snapshot.helper.ts';
import { runListFiles, runReadFile, runSearchFiles } from './agent-tools-fs.helper.ts';
import { executeExtraProjectTool } from './agent-tools-extra.helper.ts';
import { runReadParentContext } from './agent-tools-handoff.helper.ts';
import { runReadTurn, runSearchChatHistory } from '../ledger/recall-tools.ts';
import type { TurnStore } from '../turn-store.ts';
import { runBuiltInWebBrowse, runBuiltInWebSearch } from '../browser/headless-browser.helper.ts';
import type { BrowserSafetySettings } from '../browser/browser-policy.helper.ts';
import { executeTaskTool, isTaskTool } from './agent-tools-tasks.helper.ts';
import { executeSwarmTool, isSwarmTool } from './agent-tools-swarm.helper.ts';
import type { SwarmArtifactStore } from '../../swarm/swarm-artifact-store.ts';
import type { SwarmIpcMailbox } from '../../swarm/swarm-ipc-mailbox.ts';
import type { SwarmOrchestrator } from '../../swarm/swarm-orchestrator.ts';
import { formatCapabilitiesMcpServers, runCallMcpToolWithImages, runGetMcpPrompt, runInspectMcpTool, runReadMcpResource, type McpToolRegistryLike } from './agent-tools-mcp.helper.ts';
import { runInspectImage, type ToolImageAttachment } from './agent-tools-image.helper.ts';
import { applyToolProvEvent, withFileProvenanceLock, type ToolProvEvent } from '../runtime/provenance-live.helper.ts';
import { captureWorkspaceFileIndex, reconcilePostShellChanges } from '../runtime/shell-provenance.helper.ts';
import type { FileLeaseGuard } from '../guards/file-lease-guard.ts';
import { claimToolFileLeases, detectShellLeaseCollisions } from '../guards/file-lease-wiring.helper.ts';
import { authorizeToolWithMcpPolicy, type McpToolAuthMeta } from '../guards/mcp-approval-policy.helper.ts';
import { resolveScopedReadPath, resolveScopedWritePath } from '../../workspace/workspace-scope.helper.ts';
import { FileFreshnessGuard } from '../guards/file-freshness-guard.helper.ts';
import { formatSystemReminder } from '../runtime/step-reminders.helper.ts'; import { appendPostEditDiagnosticReminder, executeHarnessExtraTool } from './harness-extra-tools.helper.ts'; import type { AskUserToolInput, AskUserToolResult } from './ask-user-tool.helper.ts';
import { normalizeToolArguments } from '../guidance/arg-normalizer.ts';
import { executeBudgetTool, type SetDelegationBudgetInput, type SetDelegationBudgetResult, type UsageAndBudgetSnapshot, type UserBudgetCeiling } from '../context/budget-telemetry.helper.ts';

export { getModeToolDefinitions, rollbackFileSnapshots, type FileSnapshotEntry };

type ToolExecRes = { output: string; diffText?: string; editedFile?: string; provEvent?: ToolProvEvent; imageAttachments?: ToolImageAttachment[] };
const runLockedFileOp = async (wsDir: string, rawPaths: string[], ctx: ToolExecContext, fn: () => ToolExecRes): Promise<ToolExecRes> => {
  const paths = [...new Set(rawPaths.map((p) => p.trim()).filter(Boolean))].sort();
  await claimToolFileLeases(ctx, wsDir, paths);
  const exec = () => {
    const res = fn();
    if (ctx.mode === 'project' && ctx.provRepo && ctx.projectId && ctx.nodeId && res.provEvent) {
      applyToolProvEvent({ ...ctx, workspaceDir: wsDir }, res.provEvent);
    }
    return res;
  };
  if (paths.length === 0) return exec();
  if (paths.length === 1) return withFileProvenanceLock(wsDir, paths[0]!, exec);
  return withFileProvenanceLock(wsDir, paths[0]!, () => withFileProvenanceLock(wsDir, paths[1]!, exec));
};

/** Execution context injected into {@link executeAgentTool}. */
export interface ToolExecContext {
  mode: 'project' | 'quick_chat'; workspaceDir?: string; memoryWorkspaceDir?: string; scratchDir?: string; workspaceId?: string; projectId?: string; nodeId?: string; conversationId?: string; runId?: string;
  turnId?: string; checkpointId?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null;
  fileLeaseGuard?: FileLeaseGuard; fileFreshnessGuard?: FileFreshnessGuard; isSharedTree?: boolean;
  memoryNodeIds?: string[]; attachments?: HarnessAttachmentInput[]; dlpFirewall?: DlpSecretFirewall;
  turnService?: Pick<TurnExecutionService, 'execSandboxCommand'>; provRepo?: ProvenanceRepository;
  dagRepo?: DagRepository; turnsRepo?: TurnsRepository; turnStore?: TurnStore; tasksRepo?: WorkspaceTasksRepository; quickChatTasks?: QuickChatTasksStore; eventBus?: DaemonEventBus;
  scanner?: CustomizationsScanner; skillsManager?: SkillsManagerService;
  mcpRegistry?: McpToolRegistryLike; eagerMcpToolMap?: Map<string, { serverId: string; toolName: string }>;
  workspaceSettings?: WorkspaceSettings | null; getWorkspaceSettings?: () => WorkspaceSettings | null;
  backgroundTaskManager?: BackgroundTaskManager;
  emitStatus?: (payload: Record<string, unknown>) => void;
  onBrowserEvent?: (payload: Record<string, unknown>) => void;
  browserSafety?: Partial<BrowserSafetySettings>;
  egressProxyUrl?: string;
  sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  sandboxContainerImage?: string;
  authorizeTool?: (capability: ToolCapability, call: NormalizedToolCall, meta?: McpToolAuthMeta) => Promise<{ allowed: boolean; approvedElevation?: boolean; workingDir?: string; extraExternalFolder?: string; reason?: string }>;
  signal?: AbortSignal; checkpointedShell?: Set<string>;
  spawnSubagent?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  sendAgentMessage?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  swarmOrchestrator?: SwarmOrchestrator; swarmMailbox?: SwarmIpcMailbox; swarmArtifactStore?: SwarmArtifactStore;
  agentId?: string; agentName?: string; swarmId?: string | null; swarmParentNodeId?: string;
  consultPlanner?: never;
  coordinatorEditGuard?: { check(args: Record<string, unknown>): string | null; recordSuccess(): void };
  workerDefaultModel?: { provider: ProviderId; modelId: string; apiKeyId?: string | null };
  subagentOps?: { check(args: Record<string, unknown>): Promise<Record<string, unknown>>; cancel(args: Record<string, unknown>): Promise<Record<string, unknown>>; revert(args: Record<string, unknown>): Promise<Record<string, unknown>>; };
  getUsageAndBudget?: () => UsageAndBudgetSnapshot;
  getBudgetCeiling?: () => UserBudgetCeiling;
  setDelegationBudget?: (input: SetDelegationBudgetInput) => SetDelegationBudgetResult;
  askUser?: (input: AskUserToolInput) => Promise<AskUserToolResult>;
}

const QUICK_CHAT_PROJECT_ONLY = new Set([
  'revert_subagent',
  'spawn_swarm', 'check_swarm', 'cancel_swarm', 'send_agent_message', 'read_artifact', 'read_agent_output', 'resolve_swarm_conflict', 'wait_for_message',
  'save_project_memory', 'get_file_memories', 'check_dead_ends', 'record_dead_end', 'read_parent_context',
]);
const DEFAULT_DLP = new DlpSecretFirewall();

/** Executes a single mode-scoped agent tool call with containment, permissions, snapshots, and DLP scrubbing. */
export async function executeAgentTool(rawCtx: ToolExecContext, rawCall: NormalizedToolCall): Promise<{ output: string; diffText?: string; editedFile?: string; harnessReminder?: string }> {
  const ctx = isQuickChatMode(rawCtx.mode) ? { ...rawCtx, mode: 'quick_chat' as const } : rawCtx; // DEV_COMPAT(MX-141)
  if (rawCall.parseError) throw new Error(rawCall.parseError);
  const call = normalizeToolArguments(rawCall).call;
  const args = call.arguments ?? {}, dlp = ctx.dlpFirewall ?? DEFAULT_DLP;
  const scrub = (res: { output: string; diffText?: string; editedFile?: string; harnessReminder?: string; imageAttachments?: ToolImageAttachment[] }) => ({ output: dlp.scrub(res.output).sanitizedText, ...(res.diffText !== undefined ? { diffText: dlp.scrub(res.diffText).sanitizedText } : {}), ...(res.editedFile !== undefined ? { editedFile: res.editedFile } : {}), ...(res.harnessReminder !== undefined ? { harnessReminder: res.harnessReminder } : {}), ...(res.imageAttachments?.length ? { imageAttachments: res.imageAttachments } : {}) });
  if (ctx.signal?.aborted) return scrub({ output: JSON.stringify({ ok: false, error: 'Turn aborted by user' }) });
  if (ctx.mode === 'quick_chat' && QUICK_CHAT_PROJECT_ONLY.has(call.name)) throw new Error(`Tool "${call.name}" denied in Quick Chat mode (requires a project workspace).`);

  const cap = mapToolToCapability(call.name), liveWs = ctx.getWorkspaceSettings?.() ?? ctx.workspaceSettings;
  const { approvedElevation, authWorkingDir, extraExternalFolder: extraExt } = await authorizeToolWithMcpPolicy({
    mode: ctx.mode, call, capability: cap, liveWs, mcpRegistry: ctx.mcpRegistry, eagerMcpToolMap: ctx.eagerMcpToolMap, authorizeTool: ctx.authorizeTool,
  });
  const effectiveWsDir = authWorkingDir ? resolve(authWorkingDir) : (ctx.workspaceDir ? resolve(ctx.workspaceDir) : '');
  if (ctx.mode === 'quick_chat' && effectiveWsDir && cap) mkdirSync(effectiveWsDir, { recursive: true });
  const wsDir = ctx.mode === 'quick_chat' ? effectiveWsDir : (ctx.workspaceDir ? resolve(ctx.workspaceDir) : '');
  const scanner = ctx.scanner ?? new CustomizationsScanner(wsDir || process.cwd()), skillsMgr = ctx.skillsManager ?? new SkillsManagerService(wsDir || process.cwd());
  const baseFolders = ctx.mode === 'quick_chat' ? undefined : liveWs?.folders;
  const extraDirs = [extraExt, ctx.mode === 'project' ? ctx.scratchDir : undefined].filter((d): d is string => Boolean(d));
  const folders = extraDirs.length > 0
    ? { includedSubdirs: baseFolders?.includedSubdirs ?? [], excludedSubdirs: baseFolders?.excludedSubdirs ?? [], externalFolders: [...new Set([...(baseFolders?.externalFolders ?? []), ...extraDirs])] }
    : baseFolders;

  if (call.name === 'inspect_attachment') return scrub({ output: runInspectAttachment(ctx.attachments ?? [], String(args.name ?? '')) });
  if (call.name === 'inspect_image') return scrub(runInspectImage({ args, mode: ctx.mode, workspaceDir: wsDir, scratchDir: ctx.scratchDir }));
  const budgetOut = executeBudgetTool(call.name, args, ctx);
  if (budgetOut !== null) return scrub({ output: budgetOut });
  if (call.name === 'ask_user') return scrub((await executeHarnessExtraTool(ctx, call, { wsDir, folders }))!);
  if (isTaskTool(call.name)) return scrub({ output: executeTaskTool(ctx, call) });
  if (isSwarmTool(call.name)) return scrub({ output: await executeSwarmTool(ctx, call) });
  if (call.name === 'read_parent_context') return scrub({ output: runReadParentContext({ dagRepo: ctx.dagRepo, turnsRepo: ctx.turnsRepo, projectId: ctx.projectId, currentNodeId: ctx.nodeId, sourceNodeId: String(args.sourceNodeId ?? ''), limitTurns: typeof args.limitTurns === 'number' ? args.limitTurns : undefined, turnIndex: typeof args.turnIndex === 'number' ? args.turnIndex : undefined, charOffset: typeof args.charOffset === 'number' ? args.charOffset : undefined }) });
  if (call.name === 'search_chat_history') return scrub({ output: runSearchChatHistory({ turnStore: ctx.turnStore, query: String(args.query ?? ''), limit: typeof args.limit === 'number' ? args.limit : undefined, role: args.role === 'user' || args.role === 'assistant' || args.role === 'system' ? args.role : undefined }) });
  if (call.name === 'read_turn') return scrub({ output: runReadTurn({ turnStore: ctx.turnStore, turnIndex: typeof args.turnIndex === 'number' ? args.turnIndex : undefined, turnId: typeof args.turnId === 'string' ? args.turnId : undefined, charOffset: typeof args.charOffset === 'number' ? args.charOffset : undefined, maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined }) });
  if (call.name === 'load_skill') {
    const q = String(args.name ?? args.slug ?? '').trim().toLowerCase();
    const list = scanner.scanSkills().filter((s) => ctx.mode !== 'quick_chat' || s.source !== 'workspace');
    const match = list.find((s) => s.name.toLowerCase() === q) ?? list.find((s) => s.name.toLowerCase().includes(q));
    if (!match) throw new Error(`Skill "${args.name ?? ''}" not found.`);
    const disabledSkills = new Set(liveWs?.disabledSkills ?? []);
    if (ctx.mode === 'project' && (match.enabled === false || disabledSkills.has(`${match.source}:${match.name}`))) throw new Error(`Skill "${match.name}" is disabled in Workspace Settings.`);
    const loaded = skillsMgr.readSkill({ skillPath: match.skillPath });
    return scrub({ output: capSkillBody(`# Skill: ${loaded.name} (${loaded.source})\n${loaded.description}\n\n${loaded.body}`, undefined, match.skillPath) });
  }
  if (call.name === 'list_capabilities') {
    const disabledSkills = new Set(liveWs?.disabledSkills ?? []);
    const skills = scanner.scanSkills()
      .filter((s) => ctx.mode !== 'quick_chat' || s.source !== 'workspace')
      .filter((s) => ctx.mode !== 'project' || (s.enabled !== false && !disabledSkills.has(`${s.source}:${s.name}`)))
      .map((s) => ({ name: s.name, description: s.description, source: s.source }));
    const mcpServers = formatCapabilitiesMcpServers(ctx.mcpRegistry, ctx.mode, liveWs);
    return scrub({ output: buildCompactCapabilitiesJson({ mode: ctx.mode, tools: getModeToolDefinitions(ctx.mode).map((t) => t.name), skills, mcpServers, query: typeof args.query === 'string' ? args.query : undefined, limit: typeof args.limit === 'number' ? args.limit : undefined }) });
  }
  if (call.name === 'web_search' || call.name === 'web_browse') {
    const showPreview = Boolean(ctx.browserSafety?.showHeadlessPreview);
    const webDeps = { signal: ctx.signal, onBrowserEvent: showPreview ? ctx.onBrowserEvent : undefined, browserSafety: ctx.browserSafety, proxyUrl: ctx.egressProxyUrl };
    if (call.name === 'web_search') {
      const f = args.freshness;
      const freshness = f === 'day' || f === 'week' || f === 'month' ? f : undefined;
      return scrub({ output: await runBuiltInWebSearch({ query: String(args.query ?? ''), limit: typeof args.limit === 'number' ? args.limit : undefined, ...(freshness ? { freshness } : {}) }, webDeps) });
    }
    return scrub({ output: await runBuiltInWebBrowse({ url: String(args.url ?? ''), useHeadless: typeof args.useHeadless === 'boolean' ? args.useHeadless : undefined, maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined, ...(showPreview ? { captureScreenshot: true } : {}) }, webDeps) });
  }
  if (call.name === 'inspect_mcp_tool') return scrub({ output: runInspectMcpTool({ mcpRegistry: ctx.mcpRegistry, args, workspaceSettings: liveWs }) });
  const driftReapprove = ctx.authorizeTool ? async ({ serverId, toolName }: { serverId: string; toolName: string }) => (await ctx.authorizeTool!('codeExec', call, { mcpApprovalRequired: true, targetPreview: `${serverId}::${toolName} [HASH DRIFT - RE-APPROVE]`, serverId, toolName })).allowed : undefined;
  if (call.name === 'call_mcp_tool') return scrub(await runCallMcpToolWithImages({ mcpRegistry: ctx.mcpRegistry, args, workspaceSettings: liveWs, dlp, signal: ctx.signal, onBrowserEvent: ctx.onBrowserEvent, onHashDriftReapprove: driftReapprove }));
  if (call.name === 'read_mcp_resource') return scrub({ output: await runReadMcpResource({ mcpRegistry: ctx.mcpRegistry, args, workspaceSettings: liveWs, dlp, signal: ctx.signal }) });
  if (call.name === 'get_mcp_prompt') return scrub({ output: await runGetMcpPrompt({ mcpRegistry: ctx.mcpRegistry, args, workspaceSettings: liveWs, dlp, signal: ctx.signal }) });
  if (call.name.startsWith('mcp__')) {
    const target = ctx.eagerMcpToolMap?.get(call.name);
    if (!target) throw new Error(`Unknown eager MCP tool "${call.name}".`);
    return scrub(await runCallMcpToolWithImages({ mcpRegistry: ctx.mcpRegistry, args: { serverId: target.serverId, toolName: target.toolName, arguments: args }, workspaceSettings: liveWs, dlp, signal: ctx.signal, onBrowserEvent: ctx.onBrowserEvent, onHashDriftReapprove: driftReapprove }));
  }
  const memDir = ctx.memoryWorkspaceDir ? resolve(ctx.memoryWorkspaceDir) : wsDir;
  const memScanner = ctx.scanner ?? new CustomizationsScanner(memDir || process.cwd());
  if (call.name === 'search_memory') {
    const rawCat = typeof args.category === 'string' ? args.category.trim() : '', validCat = rawCat && VALID_MEMORY_CATEGORIES.has(rawCat) ? rawCat : undefined;
    const baseQuery = typeof args.query === 'string' ? args.query.trim() : '', effectiveQuery = !validCat && rawCat ? (baseQuery ? `${baseQuery} ${rawCat}` : rawCat) : (baseQuery || undefined);
    const res = memScanner.searchAllMemory({ scope: ctx.mode === 'quick_chat' ? 'global' : 'all', query: effectiveQuery, category: validCat, limit: typeof args.limit === 'number' ? args.limit : undefined });
    const summaryNodes = res.projectNodes.length > 0 ? res.projectNodes : (res.projectInitialized ? memScanner.searchAllMemory({ scope: 'project', category: 'architecture', limit: 8 }).projectNodes : []);
    const projectSummary = summaryNodes.slice(0, 8).map((n) => ({ id: n.id, slug: n.slug, title: n.title ?? n.slug, summary: typeof n.summary === 'string' ? n.summary.slice(0, 200) : typeof n.content === 'string' ? n.content.slice(0, 200) : '' }));
    return scrub({ output: buildBoundedMemoryJson({ projectInitialized: res.projectInitialized, globalAvailable: res.globalAvailable, hasQuery: Boolean(effectiveQuery), projectSummary, projectNodes: res.projectNodes, globalNodes: res.globalNodes, deadEnds: res.deadEnds }) });
  }
  if (call.name === 'spawn_subagent') { if (!ctx.spawnSubagent) throw new Error('spawn_subagent unavailable in this context.'); return scrub({ output: JSON.stringify(await ctx.spawnSubagent(args)) }); }
  if (call.name === 'check_subagent' || call.name === 'cancel_subagent' || call.name === 'revert_subagent') {
    if (!ctx.subagentOps) throw new Error(`${call.name} unavailable in this context.`);
    const op = call.name === 'check_subagent' ? 'check' : call.name === 'cancel_subagent' ? 'cancel' : 'revert';
    return scrub({ output: JSON.stringify(await ctx.subagentOps[op](args)) });
  }
  if (call.name === 'check_background_task' || call.name === 'kill_background_task') {
    const bgRes = await executeExtraProjectTool({ toolName: call.name, wsDir, memoryWsDir: memDir, nodeId: ctx.nodeId ?? ctx.conversationId, checkpointId: ctx.checkpointId, checkpointedShell: ctx.checkpointedShell, approvedElevation, dlpFirewall: dlp, dataRoot: memScanner.getAgMemoryDataDir(), backgroundTaskManager: ctx.backgroundTaskManager, sandboxMode: ctx.sandboxMode, sandboxContainerImage: ctx.sandboxContainerImage, args });
    if (bgRes) return scrub(bgRes);
  }
  if (!wsDir) throw new Error(`Workspace directory required for tool "${call.name}".`);
  const fsParams = { mode: ctx.mode, wsDir, checkpointId: ctx.checkpointId, args, folders, provRepo: ctx.provRepo, projectId: ctx.projectId, nodeId: ctx.nodeId, turnId: ctx.turnId, provider: ctx.provider, modelId: ctx.modelId, apiKeyId: ctx.apiKeyId, memoryNodeIds: ctx.memoryNodeIds };
  if (call.name === 'read_file') {
    const out = runReadFile(fsParams);
    if (ctx.fileFreshnessGuard) {
      try {
        const rawRead = String(args.filePath ?? args.path ?? '');
        ctx.fileFreshnessGuard.recordRead(resolveScopedReadPath(wsDir, ctx.mode === 'quick_chat' ? normQuickChatRel(wsDir, rawRead, false) : rawRead, folders).abs);
      } catch { /* ignore */ }
    }
    return scrub(out);
  }
  if (call.name === 'list_files') return scrub(runListFiles(fsParams));
  if (call.name === 'search_files') return scrub(runSearchFiles(fsParams));
  if (call.name === 'write_file' || call.name === 'edit_file' || call.name === 'multi_edit') {
    const rawArg = String(args.filePath ?? args.path ?? '').trim(), rawPath = ctx.mode === 'quick_chat' ? normQuickChatRel(wsDir, rawArg, false) : rawArg;
    let guardWarn = false, targetAbs = '', targetRel = rawPath;
    if (call.name === 'edit_file' && ctx.coordinatorEditGuard) { const guardErr = ctx.coordinatorEditGuard.check(args); if (guardErr) return scrub({ output: JSON.stringify({ ok: false, error: guardErr }) }); }
    if (ctx.fileFreshnessGuard && rawPath) {
      try { const r = resolveScopedWritePath(wsDir, rawPath, folders); targetAbs = r.abs; targetRel = r.rel; } catch { /* let tool validate */ }
      if (targetAbs) guardWarn = ctx.fileFreshnessGuard.checkBeforeWriteOrEdit({ toolName: call.name, absPath: targetAbs, relPath: targetRel }).unreadWarning;
    }
    const res = await runLockedFileOp(wsDir, [rawArg], ctx, () => call.name === 'multi_edit' ? runMultiEdit(fsParams) : runScopedWriteOrEdit({ toolName: call.name, ...fsParams }));
    if (targetAbs) ctx.fileFreshnessGuard?.recordWrite(targetAbs); if (call.name === 'edit_file') ctx.coordinatorEditGuard?.recordSuccess();
    const baseRem = guardWarn ? formatSystemReminder([`Note: You edited "${targetRel}" without reading it in this turn; read surrounding context with read_file if making further changes.`]) : undefined;
    const harnessReminder = appendPostEditDiagnosticReminder(baseRem, targetAbs, targetRel);
    return scrub({ ...res, ...(harnessReminder ? { harnessReminder } : {}) });
  }
  if (call.name === 'move_file') {
    const res = await runLockedFileOp(wsDir, [String(args.sourcePath ?? ''), String(args.destinationPath ?? '')], ctx, () => runMoveFile(fsParams));
    if (ctx.fileFreshnessGuard) {
      try {
        const s = String(args.sourcePath ?? '').trim(), d = String(args.destinationPath ?? '').trim();
        ctx.fileFreshnessGuard.clearPath(resolveScopedWritePath(wsDir, ctx.mode === 'quick_chat' ? normQuickChatRel(wsDir, s, false) : s, folders).abs);
        ctx.fileFreshnessGuard.recordWrite(resolveScopedWritePath(wsDir, ctx.mode === 'quick_chat' ? normQuickChatRel(wsDir, d, false) : d, folders).abs);
      } catch { /* ignore */ }
    }
    return scrub(res);
  }
  if (call.name === 'delete_file') {
    const res = await runLockedFileOp(wsDir, [String(args.filePath ?? '')], ctx, () => runDeleteFile(fsParams));
    if (ctx.fileFreshnessGuard) {
      try {
        const raw = String(args.filePath ?? '').trim();
        ctx.fileFreshnessGuard.clearPath(resolveScopedWritePath(wsDir, ctx.mode === 'quick_chat' ? normQuickChatRel(wsDir, raw, false) : raw, folders).abs);
      } catch { /* ignore */ }
    }
    return scrub(res);
  }
  if (call.name === 'run_shell') {
    const command = String(args.command ?? '');
    const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? Math.floor(args.timeoutMs) : undefined;
    if (ctx.mode === 'quick_chat') {
      const impRes = await execQuickChatShellCommandAsync({ cwd: wsDir, command, timeoutMs, signal: ctx.signal, bypassSandbox: approvedElevation, dlpFirewall: dlp, sandboxMode: ctx.sandboxMode, containerImage: ctx.sandboxContainerImage });
      ctx.backgroundTaskManager?.recordCompletedTask?.({
        kind: 'shell', command, title: command.trim().slice(0, 80) || 'shell', cwd: wsDir,
        status: impRes.executed && impRes.exitCode === 0 ? 'completed' : 'failed',
        startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
        ...(impRes.exitCode !== undefined ? { exitCode: impRes.exitCode } : {}),
        stdoutTail: impRes.output.slice(-4000), stderrTail: '',
        ...(ctx.nodeId ? { nodeId: ctx.nodeId } : {}),
      });
      return scrub({ output: capShellJsonOutput(JSON.stringify(impRes)) });
    }
    ensureShellCheckpoint(wsDir, ctx.checkpointId, ctx.checkpointedShell);
    const trackDiff = Boolean((ctx.provRepo && ctx.projectId && ctx.nodeId) || (ctx.fileLeaseGuard && ctx.isSharedTree !== false));
    const beforeIndex = trackDiff ? captureWorkspaceFileIndex(wsDir, folders) : null;
    const reconcileShell = async () => {
      const leaseCollisions = detectShellLeaseCollisions(ctx, wsDir, beforeIndex, folders);
      if (beforeIndex && ctx.provRepo && ctx.projectId && ctx.nodeId) {
        try {
          await reconcilePostShellChanges({
            provRepo: ctx.provRepo, workspaceDir: wsDir, projectId: ctx.projectId,
            nodeId: ctx.nodeId, turnId: ctx.turnId ?? 'turn-shell', beforeIndex, foldersConfig: folders,
            author: { provider: ctx.provider ?? null, requestedModelId: ctx.modelId ?? null, modelId: ctx.modelId ?? null, apiKeyId: ctx.apiKeyId ?? null, memoryNodeIds: ctx.memoryNodeIds ?? [] },
          });
        } catch { /* best-effort provenance reconciliation */ }
      }
      return leaseCollisions;
    };
    if (ctx.backgroundTaskManager) {
      let shRes, leaseCollisions: ReturnType<typeof detectShellLeaseCollisions> = [];
      try { shRes = await ctx.backgroundTaskManager.runShellCommand({ command, cwd: wsDir, nodeId: ctx.nodeId, ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.sandboxMode ? { sandboxMode: ctx.sandboxMode } : {}), ...(ctx.sandboxContainerImage ? { containerImage: ctx.sandboxContainerImage } : {}), bypassSandbox: approvedElevation, dlpFirewall: dlp } as Parameters<BackgroundTaskManager['runShellCommand']>[0]); }
      finally { leaseCollisions = await reconcileShell(); }
      return scrub({ output: capShellJsonOutput(JSON.stringify({ command, cwd: wsDir, ...shRes, ...(leaseCollisions.length ? { leaseCollisions } : {}) })) });
    }
    if (!ctx.turnService) throw new Error('run_shell unavailable: turnService not configured.');
    let sbRes, leaseCollisions: ReturnType<typeof detectShellLeaseCollisions> = [];
    try { sbRes = ctx.turnService.execSandboxCommand({ command, bypassSandbox: approvedElevation, cwd: wsDir }); }
    finally { leaseCollisions = await reconcileShell(); }
    return scrub({ output: capShellJsonOutput(JSON.stringify({ ...sbRes, ...(leaseCollisions.length ? { leaseCollisions } : {}) })) });
  }
  const harnessExtra = await executeHarnessExtraTool(ctx, call, { wsDir, folders }); if (harnessExtra) return scrub(harnessExtra);
  const extraRes = await executeExtraProjectTool({
    toolName: call.name, wsDir, memoryWsDir: memDir, nodeId: ctx.nodeId ?? ctx.conversationId, checkpointId: ctx.checkpointId, checkpointedShell: ctx.checkpointedShell,
    approvedElevation, dlpFirewall: dlp, dataRoot: memScanner.getAgMemoryDataDir(), backgroundTaskManager: ctx.backgroundTaskManager, sandboxMode: ctx.sandboxMode, sandboxContainerImage: ctx.sandboxContainerImage, args,
  });
  if (extraRes) return scrub(extraRes);
  throw new Error(`Unknown tool "${call.name}".`);
}
