/**
 * @fileoverview Headless Matrix agent runtime factory sharing `~/.matrix/global.db` and
 * `<workspaceDir>/.matrix/matrix.db` 1:1 with Matrix Desktop for CLI, SDK, and automation hosts.
 */
import { join, resolve } from 'node:path';
import type { FetchLike } from '../../llm-gateway/src/index.ts';
import { CustomizationsScanner } from '../../../apps/desktop/src/server/customizations/customizations-scanner.ts';
import { McpRegistryService } from '../../../apps/desktop/src/server/customizations/mcp-registry-service.ts';
import { SkillsManagerService } from '../../../apps/desktop/src/server/customizations/skills-manager-service.ts';
import { GlobalRegistryService } from '../../../apps/desktop/src/server/registry/global-registry-service.ts';
import { AgentTurnRunner, type ActiveWorkspaceRunnerView } from '../../../apps/desktop/src/server/turns/agent-turn-runner.ts';
import {
  ToolApprovalBroker,
  type PendingToolApproval,
  type ToolApprovalDecision,
} from '../../../apps/desktop/src/server/turns/guards/tool-approval-broker.ts';
import { WorkspaceRuntime } from '../../../apps/desktop/src/server/workspace/workspace-runtime.ts';
import {
  WORKSPACE_PERMISSION_PRESETS,
  type WorkspaceSettings,
} from '../../../apps/desktop/src/server/workspace/workspace-settings-store.ts';

/** Configuration options for {@link createHeadlessMatrixRuntime}. */
export interface HeadlessRuntimeOptions {
  workspaceDir?: string;
  globalDir?: string;
  quickChat?: boolean;
  // DEV_COMPAT(MX-141): remove legacy impromptu option before v1.0.0 release
  impromptu?: boolean;
  permissionMode?: 'read-only' | 'supervised' | 'autonomous';
  allowedTools?: string[];
  maxSteps?: number;
  disableNativeWebSearch?: boolean;
  fetchFn?: FetchLike;
  ollamaBaseUrl?: string;
}

/** Live headless Matrix runtime handle owning SQLite, vault, MCP/skills scanners, and turn runner. */
export interface HeadlessMatrixRuntime {
  workspaceDir?: string;
  globalRegistry: GlobalRegistryService;
  workspaceRuntime?: WorkspaceRuntime;
  runner: AgentTurnRunner;
  approvalBroker: ToolApprovalBroker;
  mcpRegistry: McpRegistryService;
  scanner: CustomizationsScanner;
  close(): void;
}

class HeadlessToolApprovalBroker extends ToolApprovalBroker {
  private readonly allowedSet: Set<string>;
  constructor(allowedTools: string[]) {
    super();
    this.allowedSet = new Set(allowedTools.map((t) => t.trim()).filter(Boolean));
  }

  override requestApproval(
    params: Parameters<ToolApprovalBroker['requestApproval']>[0],
  ): { approval: PendingToolApproval; decision: Promise<ToolApprovalDecision> } {
    if (!this.allowedSet.has(params.toolName) && !this.allowedSet.has(params.capability)) {
      return super.requestApproval(params);
    }
    const { signal: _sig, ...rest } = params;
    const approval: PendingToolApproval = {
      ...rest,
      approvalId: `appr-auto-${Date.now().toString(36)}`,
      targetPreview: params.targetPreview.slice(0, 220),
      createdAt: new Date().toISOString(),
    };
    return { approval, decision: Promise.resolve({ approved: true }) };
  }
}

function applyPermissionOverride(
  base: WorkspaceSettings,
  permissionMode?: 'read-only' | 'supervised' | 'autonomous',
): WorkspaceSettings {
  if (!permissionMode || !WORKSPACE_PERMISSION_PRESETS[permissionMode]) return base;
  return { ...base, preset: permissionMode, permissions: { ...WORKSPACE_PERMISSION_PRESETS[permissionMode] } };
}

function applyRuntimeSettingsOverrides<T extends { maxAgentSteps?: number; nativeWebSearchEnabled?: boolean }>(
  base: T,
  opts: Pick<HeadlessRuntimeOptions, 'maxSteps' | 'disableNativeWebSearch'>,
): T {
  let out = base;
  if (typeof opts.maxSteps === 'number' && Number.isFinite(opts.maxSteps) && opts.maxSteps > 0) {
    out = { ...out, maxAgentSteps: Math.max(1, Math.min(100, Math.floor(opts.maxSteps))) };
  }
  if (opts.disableNativeWebSearch) {
    out = { ...out, nativeWebSearchEnabled: false };
  }
  return out;
}

/**
 * Boots a headless Matrix agent runtime wired to `~/.matrix/global.db` and (when not in
 * quick chat mode) `<workspaceDir>/.matrix/matrix.db`, without mutating user settings on disk.
 */
export function createHeadlessMatrixRuntime(opts: HeadlessRuntimeOptions = {}): HeadlessMatrixRuntime {
  const globalDir = opts.globalDir?.trim() ? resolve(opts.globalDir.trim()) : undefined;
  const globalRegistry = new GlobalRegistryService({
    ...(globalDir ? { globalDbPath: join(globalDir, 'global.db') } : {}),
  });
  const customPaths = globalDir
    ? { mcpGlobalPath: join(globalDir, 'mcp.json'), skillsGlobalDir: join(globalDir, 'skills'), rulesGlobalDir: join(globalDir, 'rules') }
    : {};

  let workspaceRuntime: WorkspaceRuntime | undefined;
  try {
    const isQuickChat = Boolean(opts.quickChat ?? opts.impromptu);
    const resolvedWorkspaceDir = !isQuickChat && opts.workspaceDir?.trim() ? resolve(opts.workspaceDir.trim()) : undefined;
    if (resolvedWorkspaceDir) {
      workspaceRuntime = new WorkspaceRuntime({
        workspaceDir: resolvedWorkspaceDir,
        seedDemo: false,
        globalVault: globalRegistry.vault,
        getGlobalSettings: () => globalRegistry.settings.getGlobalSettings(),
        ...customPaths,
      });
    }

    const mcpRegistry = workspaceRuntime?.mcpRegistry ?? new McpRegistryService('', { ...customPaths, globalVault: globalRegistry.vault });
    const skillsManager = workspaceRuntime?.skillsManager ?? new SkillsManagerService('', customPaths);
    const scanner = workspaceRuntime?.scanner ?? new CustomizationsScanner('', { mcpRegistry, ...customPaths, seedDemo: false });
    const approvalBroker = opts.allowedTools?.length ? new HeadlessToolApprovalBroker(opts.allowedTools) : new ToolApprovalBroker();

    let closed = false;
    const activeWorkspaceView: ActiveWorkspaceRunnerView | null = workspaceRuntime
      ? {
          workspaceDir: workspaceRuntime.workspaceDir,
          projectId: workspaceRuntime.projectId,
          dagRepo: workspaceRuntime.dagRepo,
          dagLifecycle: workspaceRuntime.dagLifecycle,
          turnsRepo: workspaceRuntime.turnsRepo,
          tasksRepo: workspaceRuntime.tasksRepo,
          usageRepo: workspaceRuntime.usageRepo,
          provRepo: workspaceRuntime.provRepo,
          keysRepo: workspaceRuntime.keysRepo,
          enclave: workspaceRuntime.enclave,
          dlpFirewall: workspaceRuntime.dlpFirewall,
          turnService: workspaceRuntime.turnService,
          scanner: workspaceRuntime.scanner,
          skillsManager: workspaceRuntime.skillsManager,
          mcpRegistry: workspaceRuntime.mcpRegistry,
          subagentManager: workspaceRuntime.subagentManager,
          backgroundTaskManager: workspaceRuntime.backgroundTaskManager,
          getWorkspaceSettings: () => applyPermissionOverride(workspaceRuntime!.workspaceSettingsStore.getSettings(), opts.permissionMode),
          getSettings: () => applyRuntimeSettingsOverrides(workspaceRuntime!.workspaceService.getSettings(), opts),
          isTemporaryNode: (id: string) => workspaceRuntime!.projectGraph.isTemporaryNode(id),
        }
      : null;

    const runner = new AgentTurnRunner({
      globalRegistry,
      getActiveWorkspace: () => (closed ? null : activeWorkspaceView),
      approvalBroker,
      mcpRegistry,
      scanner,
      skillsManager,
      dlpFirewall: workspaceRuntime?.dlpFirewall ?? globalRegistry.vault.dlpFirewall,
      fetchFn: opts.fetchFn,
      ollamaBaseUrl: opts.ollamaBaseUrl,
    });

    const close = (): void => {
      if (closed) return;
      closed = true;
      try { runner.abortAll(); } finally {
        try { mcpRegistry.dispose(); } catch { /* ignore */ }
        try { workspaceRuntime?.close(); } finally { globalRegistry.close(); }
      }
    };

    return {
      ...(resolvedWorkspaceDir ? { workspaceDir: resolvedWorkspaceDir } : {}),
      globalRegistry,
      ...(workspaceRuntime ? { workspaceRuntime } : {}),
      runner,
      approvalBroker,
      mcpRegistry,
      scanner,
      close,
    };
  } catch (err) {
    try { workspaceRuntime?.close(); } finally { globalRegistry.close(); }
    throw err;
  }
}
