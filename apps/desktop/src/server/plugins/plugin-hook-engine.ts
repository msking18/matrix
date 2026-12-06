/**
 * @fileoverview Two-pipeline Plugin Hook Engine: sequential fail-closed policy hooks
 * (`beforeToolCall`), parallel fail-open observability hooks, custom tools, and providers.
 */
import type { InstalledPluginRecord, PermissionScope, PluginHookName } from '../../../../../packages/shared-types/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { PluginManagerService } from './plugin-manager-service.ts';
import type { PluginProcessHost } from './plugin-process-host.ts';

export interface BeforeToolCallResult {
  allow: boolean;
  reason?: string;
  mutatedArgs?: Record<string, unknown>;
  blockedByPlugin?: string;
}

/** Coordinates Tier 2 plugin hooks, custom tools, and custom LLM providers. */
export class PluginHookEngine {
  private readonly manager: PluginManagerService;
  private readonly host: PluginProcessHost;
  private readonly dlp: DlpSecretFirewall;
  private unsubBus: (() => void) | null = null;

  constructor(opts: { pluginManager: PluginManagerService; processHost: PluginProcessHost; dlpFirewall: DlpSecretFirewall }) {
    this.manager = opts.pluginManager;
    this.host = opts.processHost;
    this.dlp = opts.dlpFirewall;
  }

  private getActiveTier2(scope: PermissionScope, workspaceDir?: string | null): InstalledPluginRecord[] {
    return this.manager
      .listPlugins(workspaceDir)
      .filter((p) => p.tier === 2 && p.enabled && p.status === 'ACTIVE' && p.approvedPermissions.includes(scope));
  }

  /**
   * Sequential, FAIL-CLOSED `beforeToolCall` policy pipeline.
   * Any plugin rejection, timeout, or crash blocks the tool call.
   */
  async runBeforeToolCall(input: {
    workspaceId?: string;
    workspaceDir?: string | null;
    toolName: string;
    args: Record<string, unknown>;
  }): Promise<BeforeToolCallResult> {
    const plugins = this.getActiveTier2('hooks:policy', input.workspaceDir)
      .filter((p) => p.manifest.contributes.hooks?.includes('beforeToolCall'));

    let currentArgs = { ...input.args };
    for (const p of plugins) {
      try {
        if (!this.host.isRunning(p.key)) await this.host.startPlugin(p);
        const res = (await this.host.callPlugin<{ allow?: boolean; reason?: string; mutatedArgs?: Record<string, unknown> }>(
          p.key,
          'hook',
          { hookName: 'beforeToolCall', payload: { workspaceId: input.workspaceId, toolName: input.toolName, args: currentArgs } },
        )) ?? { allow: true };

        if (res.allow === false) {
          return { allow: false, reason: res.reason || `Blocked by plugin "${p.id}"`, blockedByPlugin: p.id };
        }
        if (res.mutatedArgs && typeof res.mutatedArgs === 'object' && !Array.isArray(res.mutatedArgs)) {
          currentArgs = res.mutatedArgs;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { allow: false, reason: `Plugin policy hook "${p.id}" failed closed: ${msg}`, blockedByPlugin: p.id };
      }
    }
    return { allow: true, mutatedArgs: currentArgs };
  }

  /** Parallel, FAIL-OPEN observability hook pipeline (`afterToolCall`, `beforeTurn`, `afterTurn`, etc.). */
  async emitObservabilityHook(hookName: Exclude<PluginHookName, 'beforeToolCall'>, payload: unknown, workspaceDir?: string | null): Promise<void> {
    const plugins = this.getActiveTier2('hooks:observe', workspaceDir)
      .filter((p) => p.manifest.contributes.hooks?.includes(hookName));
    if (plugins.length === 0) return;

    await Promise.allSettled(
      plugins.map(async (p) => {
        if (!this.host.isRunning(p.key)) await this.host.startPlugin(p);
        await this.host.callPlugin(p.key, 'hook', { hookName, payload });
      }),
    );
  }

  /** Lists custom tools declared by ACTIVE Tier 2 plugins holding `tools:register`. */
  listPluginTools(workspaceDir?: string | null) {
    return this.getActiveTier2('tools:register', workspaceDir).flatMap((p) =>
      (p.manifest.contributes.tools ?? []).map((t) => ({ pluginId: p.id, pluginKey: p.key, ...t })),
    );
  }

  /** Invokes a Tier 2 plugin custom tool and scrubs its output via `DlpSecretFirewall`. */
  async callPluginTool(pluginId: string, toolName: string, args: Record<string, unknown>, workspaceDir?: string | null): Promise<unknown> {
    const p = this.getActiveTier2('tools:register', workspaceDir).find((x) => x.id === pluginId || x.key === pluginId);
    if (!p) throw new Error(`Active plugin "${pluginId}" with tools:register not found`);
    if (!this.host.isRunning(p.key)) await this.host.startPlugin(p);
    const raw = await this.host.callPlugin(p.key, 'tool.call', { toolName, args });
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const scrubbed = this.dlp.scrub(text).sanitizedText;
    try { return typeof raw === 'string' ? scrubbed : JSON.parse(scrubbed); } catch { return scrubbed; }
  }

  /** Lists custom LLM providers declared by ACTIVE Tier 2 plugins holding `providers:register`. */
  listPluginProviders(workspaceDir?: string | null) {
    return this.getActiveTier2('providers:register', workspaceDir).flatMap((p) =>
      (p.manifest.contributes.providers ?? []).map((pr) => ({ pluginId: p.id, pluginKey: p.key, ...pr })),
    );
  }

  /** Routes a chat request through a Tier 2 plugin custom provider. */
  async callPluginProviderChat(pluginId: string, providerId: string, request: unknown, workspaceDir?: string | null): Promise<unknown> {
    const p = this.getActiveTier2('providers:register', workspaceDir).find((x) => x.id === pluginId || x.key === pluginId);
    if (!p) throw new Error(`Active plugin "${pluginId}" with providers:register not found`);
    if (!this.host.isRunning(p.key)) await this.host.startPlugin(p);
    return this.host.callPlugin(p.key, 'provider.chat', { providerId, request });
  }

  /** Subscribes to `DaemonEventBus` to forward task/swarm/workspace events to observability hooks. */
  attachEventBus(eventBus: DaemonEventBus): void {
    this.unsubBus?.();
    this.unsubBus = eventBus.subscribe(['task.*', 'swarm.*', 'workspace.*'], (evt) => {
      if (evt.topic.startsWith('task.')) void this.emitObservabilityHook('onTaskUpdate', evt);
      else if (evt.topic.startsWith('swarm.')) void this.emitObservabilityHook('onSwarmMessage', evt);
      else if (evt.topic.startsWith('workspace.')) void this.emitObservabilityHook('onWorkspaceOpen', evt);
    });
  }

  dispose(): void {
    this.unsubBus?.();
    this.unsubBus = null;
  }
}
