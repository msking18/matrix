/**
 * @fileoverview Hardened Electron Main Process IPC router enforcing zero-trust
 * vault isolation, masked Renderer key views, and DLP-scrubbed error propagation
 * (`apps/desktop`, F-11 & ADR D10 Layer 6).
 */

import { extractKeyHint } from '../../../../packages/security-vault/src/index.ts';
import type {
  DlpSecretFirewall,
  VaultEnclave,
} from '../../../../packages/security-vault/src/index.ts';
import type { ApiKeyRecord } from '../../../../packages/shared-types/src/index.ts';
import type {
  DagFilterOptions,
  DesktopIpcChannelMap,
  FinOpsDashboardPayload,
  HardwareDashboardPayload,
  MaskedApiKeyView,
  ReactFlowGraphPayload,
  StoreApiKeyInput,
  WorkbenchIpcChannelMap,
} from '../ipc/ipc-contracts.ts';

/**
 * Converts an internal `ApiKeyRecord` into a Renderer-safe `MaskedApiKeyView`
 * by copying only sanitized metadata and strictly omitting `encryptedKey`.
 *
 * @param record Internal vault record containing ciphertext bytes.
 * @returns Sanitized metadata view safe for Electron Renderer state.
 */
export function toMaskedApiKeyView(record: ApiKeyRecord): MaskedApiKeyView {
  return {
    id: record.id,
    provider: record.provider,
    label: record.label,
    keyHint: record.keyHint,
    status: record.status,
    dailyBudgetUsd: record.dailyBudgetUsd ?? null,
    monthlyBudgetUsd: record.monthlyBudgetUsd ?? null,
    remoteCreditLimitUsd: record.remoteCreditLimitUsd ?? null,
    remoteCreditRemainingUsd: record.remoteCreditRemainingUsd ?? null,
    remoteUsageUsd: record.remoteUsageUsd ?? null,
    alertThresholdPct: record.alertThresholdPct,
    hardStopOnLimit: record.hardStopOnLimit,
    isFreeTier: Boolean(record.isFreeTier),
    createdAt: record.createdAt,
  };
}

/** Dependency container injected into `DesktopIpcRouter` in the Electron Main process. */
export interface DesktopIpcDependencies {
  /** Cryptographic enclave sealing API keys at rest. */
  enclave: VaultEnclave;
  /** Bidirectional DLP firewall scrubbing secrets from outbound errors. */
  dlpFirewall: DlpSecretFirewall;
  /** Persistent API key repository interface. */
  keyStore: {
    upsertKey(r: ApiKeyRecord): void;
    listKeys(): ApiKeyRecord[];
  };
  /** DAG orchestration controller serving React Flow payloads and mutations. */
  dagController: {
    getGraph(filter?: DagFilterOptions, workspaceId?: string): Promise<ReactFlowGraphPayload>;
    hotSwapNodeModel(
      input: DesktopIpcChannelMap['dag:hotSwapNodeModel']['req'],
    ): Promise<DesktopIpcChannelMap['dag:hotSwapNodeModel']['res']>;
    forkArena(
      input: DesktopIpcChannelMap['dag:forkArena']['req'],
    ): Promise<DesktopIpcChannelMap['dag:forkArena']['res']>;
    promoteArenaWinner(
      input: DesktopIpcChannelMap['dag:promoteArenaWinner']['req'],
    ): Promise<DesktopIpcChannelMap['dag:promoteArenaWinner']['res']>;
  };
  /** Queries aggregated FinOps and Code Survival ROI dashboard metrics. */
  getFinOpsSummary(req: DesktopIpcChannelMap['dashboard:getFinOpsSummary']['req']): Promise<FinOpsDashboardPayload>;
  /** Collects current CPU, RAM, GPU VRAM, and local model residency telemetry. */
  getHardwareTelemetry(): Promise<HardwareDashboardPayload>;
  /** Evicts a loaded local model from VRAM via the Ollama runtime guard. */
  unloadLocalModel(modelId: string, workspaceId?: string): Promise<boolean>;
  /** Optional extended workbench, workspace, sandbox, vault lifecycle, and customization handlers. */
  workbench?: Partial<Record<keyof WorkbenchIpcChannelMap, (payload: never) => Promise<unknown>>>;
}

/**
 * Routes typed Electron Renderer IPC invocations to Main-process services while
 * ensuring plaintext keys are sealed immediately and errors are DLP-scrubbed.
 */
export class DesktopIpcRouter {
  private readonly deps: DesktopIpcDependencies;

  /**
   * Creates a new `DesktopIpcRouter` bound to Main-process security and domain services.
   *
   * @param deps Injected Main-process vault, DLP, DAG, FinOps, and hardware services.
   */
  constructor(deps: DesktopIpcDependencies) {
    this.deps = deps;
  }

  /**
   * Dispatches a strongly typed IPC channel request and scrubs any thrown error
   * message through `DlpSecretFirewall` so secrets never leak to the Renderer.
   *
   * @param channel Registered Matrix IPC channel identifier.
   * @param payload Typed request payload for the channel.
   * @returns Typed response payload for the channel.
   */
  async handle<K extends keyof DesktopIpcChannelMap>(
    channel: K,
    payload: DesktopIpcChannelMap[K]['req'],
  ): Promise<DesktopIpcChannelMap[K]['res']> {
    try {
      const result = await this.dispatch(channel, payload);
      return result as DesktopIpcChannelMap[K]['res'];
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const sanitized = this.deps.dlpFirewall.scrub(rawMessage).sanitizedText;
      throw new Error(sanitized);
    }
  }

  private async dispatch(
    channel: keyof DesktopIpcChannelMap,
    payload: unknown,
  ): Promise<unknown> {
    switch (channel) {
      case 'vault:storeKey':
        return this.storeKey(payload as StoreApiKeyInput);
      case 'vault:listMaskedKeys':
        return this.deps.keyStore.listKeys().map(toMaskedApiKeyView);
      case 'dag:getWorkspaceGraph': {
        const req = payload as DesktopIpcChannelMap['dag:getWorkspaceGraph']['req'];
        return this.deps.dagController.getGraph(req?.filter, req?.workspaceId);
      }
      case 'dag:hotSwapNodeModel':
        return this.deps.dagController.hotSwapNodeModel(
          payload as DesktopIpcChannelMap['dag:hotSwapNodeModel']['req'],
        );
      case 'dag:forkArena':
        return this.deps.dagController.forkArena(
          payload as DesktopIpcChannelMap['dag:forkArena']['req'],
        );
      case 'dag:promoteArenaWinner':
        return this.deps.dagController.promoteArenaWinner(
          payload as DesktopIpcChannelMap['dag:promoteArenaWinner']['req'],
        );
      case 'dashboard:getFinOpsSummary':
        return this.deps.getFinOpsSummary(
          payload as DesktopIpcChannelMap['dashboard:getFinOpsSummary']['req'],
        );
      case 'dashboard:getHardwareTelemetry':
        return this.deps.getHardwareTelemetry();
      case 'hardware:unloadLocalModel': {
        const req = payload as DesktopIpcChannelMap['hardware:unloadLocalModel']['req'];
        const unloaded = await this.deps.unloadLocalModel(req.modelId, req.workspaceId);
        return { unloaded, modelId: req.modelId };
      }
      default: {
        const workbenchHandler = this.deps.workbench?.[channel as keyof NonNullable<DesktopIpcDependencies['workbench']>];
        if (workbenchHandler) {
          return workbenchHandler(payload as never);
        }
        throw new Error(`Unsupported IPC channel: ${String(channel)}`);
      }
    }
  }

  private storeKey(input: StoreApiKeyInput): MaskedApiKeyView {
    if (!input || input.id.trim().length === 0) {
      throw new Error('API key id must be non-empty');
    }
    const encryptedKey = this.deps.enclave.encryptSecret(input.plaintextKey);
    const keyHint = extractKeyHint(input.plaintextKey);
    this.deps.dlpFirewall.registerSecret(input.id, input.plaintextKey);

    const record: ApiKeyRecord = {
      id: input.id,
      provider: input.provider,
      label: input.label,
      encryptedKey,
      keyHint,
      dailyBudgetUsd: input.dailyBudgetUsd ?? null,
      monthlyBudgetUsd: input.monthlyBudgetUsd ?? null,
      dailyTokenLimit: input.dailyTokenLimit ?? null,
      monthlyTokenLimit: input.monthlyTokenLimit ?? null,
      alertThresholdPct: input.alertThresholdPct ?? 0.8,
      hardStopOnLimit: input.hardStopOnLimit ?? true,
      isFreeTier: Boolean(input.isFreeTier),
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
    };

    this.deps.keyStore.upsertKey(record);
    return toMaskedApiKeyView(record);
  }
}
