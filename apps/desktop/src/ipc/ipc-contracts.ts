/**
 * @fileoverview Strictly typed IPC channel contracts, masked API key views,
 * `@xyflow/react` DAG graph schemas, and FinOps/Hardware dashboard payloads (`apps/desktop`).
 */

import type {
  ApiKeyStatus, CodeSurvivalRoiReport, HardwareSnapshot, LocalModelRuntimeStatus, ProviderId, QuotaStatusReport,
} from '../../../../packages/shared-types/src/index.ts';
import type { ModelPricing } from '../../../../packages/metering/src/index.ts';
import type { FinOpsTimeframe } from './harness-contracts.ts';
import type { FinOpsCacheSummary, FinOpsModelBreakdownRow, FinOpsModelTrendSeries, FinOpsProjectBreakdownRow, FinOpsProviderBreakdownRow, FinOpsQuickChatBreakdownRow, FinOpsTokenStackBucket } from './finops-contracts.ts';
import type { WorkbenchIpcChannelMap } from './workbench-contracts.ts';
import type { SwarmIpcChannelMap } from './swarm-contracts.ts';

export type * from './finops-contracts.ts';
export type * from './workbench-contracts.ts';
export type * from './swarm-contracts.ts';

/** Sanitized API key metadata safe for Electron Renderer state (zero raw or encrypted bytes). */
export interface MaskedApiKeyView {
  id: string;
  provider: ProviderId;
  label: string;
  keyHint: string;
  status: ApiKeyStatus;
  dailyBudgetUsd?: number | null;
  monthlyBudgetUsd?: number | null;
  remoteCreditLimitUsd?: number | null;
  remoteCreditRemainingUsd?: number | null;
  remoteUsageUsd?: number | null;
  alertThresholdPct: number;
  hardStopOnLimit: boolean;
  isFreeTier?: boolean;
  createdAt: string;
}

/** Write-only payload accepted by `vault:storeKey` from the Electron Renderer. */
export interface StoreApiKeyInput {
  id: string;
  provider: ProviderId;
  label: string;
  plaintextKey: string;
  dailyBudgetUsd?: number | null;
  monthlyBudgetUsd?: number | null;
  dailyTokenLimit?: number | null;
  monthlyTokenLimit?: number | null;
  alertThresholdPct?: number;
  hardStopOnLimit?: boolean;
  isFreeTier?: boolean;
}

/** `@xyflow/react` node types rendered on the Matrix orchestration canvas (`docs/05`). */
export type MatrixFlowNodeType =
  | 'FeatureEpicNode'
  | 'ConversationBranchNode'
  | 'WorktreeArenaNode'
  | 'MemoryADRNode'
  | 'DeadEndNode'
  | 'CommitProvenanceNode';

/** `@xyflow/react` compatible graph node view model. */
export interface FlowNodeView {
  id: string;
  type: MatrixFlowNodeType;
  position: { x: number; y: number };
  data: {
    label: string;
    subtitle?: string;
    provider?: ProviderId;
    themeColor?: 'emerald' | 'violet' | 'cyan' | 'indigo' | 'amber' | 'gold' | 'crimson' | 'slate';
    modelId?: string;
    role?: string;
    status?: string;
    costUsd?: number;
    tokens?: number;
    isolatedWorkspacePath?: string | null;
    memoryNodeIds?: string[];
    isHighlighted?: boolean;
    [key: string]: unknown;
  };
}

/** `@xyflow/react` compatible graph edge view model. */
export interface FlowEdgeView {
  id: string;
  source: string;
  target: string;
  edgeKind: 'SEQUENTIAL' | 'HOT_SWAP_HANDOFF' | 'ARENA_FORK' | 'SWARM_MERGE' | 'MEMORY_ANCHOR';
  animated: boolean;
  dashed: boolean;
  label?: string;
  metadata?: Record<string, unknown>;
}

/** Complete graph payload delivered to the React Flow orchestration canvas. */
export interface ReactFlowGraphPayload {
  projectId: string;
  nodes: FlowNodeView[];
  edges: FlowEdgeView[];
}

/** Semantic zoom and filter parameters for 60 FPS viewport rendering. */
export interface DagFilterOptions {
  zoomMode: 'MACRO' | 'MICRO';
  searchQuery?: string;
  modelIdFilter?: string;
}

/** Combined API key card combining sanitized metadata with live quota evaluation. */
export interface FinOpsKeyCardView {
  key: MaskedApiKeyView;
  quota: QuotaStatusReport;
  dailySpendUsd: number;
  monthlySpendUsd: number;
  dailyTokens: number;
  monthlyTokens: number;
  dailyInputTokens?: number; dailyOutputTokens?: number; monthlyInputTokens?: number; monthlyOutputTokens?: number;
  dailyInputCostUsd?: number; dailyOutputCostUsd?: number; monthlyInputCostUsd?: number; monthlyOutputCostUsd?: number;
  isHistoricalOnly?: boolean;
}

/** Aggregated FinOps, Token/Cost Ledger, and Code Survival ROI dashboard payload. */
export interface FinOpsDashboardPayload {
  dateDay: string;
  dateMonth: string;
  timeframe?: FinOpsTimeframe;
  scope?: 'workspace' | 'all';
  keyCards: FinOpsKeyCardView[];
  totals: {
    dailySpendUsd: number;
    monthlySpendUsd: number;
    dailyTokens: number;
    monthlyTokens: number;
    deadEndWasteUsd: number;
    cacheHitEfficiency: number;
    inputCostUsd?: number;
    outputCostUsd?: number;
    quickChatSpendUsd?: number;
    quickChatTokens?: number;
    // DEV_COMPAT(MX-141): remove legacy impromptu* mirrors before v1.0.0 release
    impromptuSpendUsd?: number;
    impromptuTokens?: number;
  };
  tokenBreakdown: {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens?: number;
    reasoningTokens: number;
  };
  cacheSummary?: FinOpsCacheSummary;
  tokenStackSeries?: FinOpsTokenStackBucket[];
  modelTrendSeries?: FinOpsModelTrendSeries;
  spendByConversation: Array<{ conversationNodeId: string; title: string; spendUsd: number; totalTokens: number; deadEndUsd: number; inputTokens?: number; outputTokens?: number; inputCostUsd?: number; outputCostUsd?: number }>;
  spendSeries?: Array<{ label: string; spendUsd: number; tokens: number }>;
  efficiencyScatter: CodeSurvivalRoiReport[];
  providerBreakdown?: FinOpsProviderBreakdownRow[]; modelBreakdown?: FinOpsModelBreakdownRow[];
  modelPricingByKey?: Record<string, ModelPricing>;
  projectBreakdown?: FinOpsProjectBreakdownRow[];
  quickChatBreakdown?: FinOpsQuickChatBreakdownRow[];
  // DEV_COMPAT(MX-141): remove legacy impromptuBreakdown mirror before v1.0.0 release
  impromptuBreakdown?: FinOpsQuickChatBreakdownRow[];
}

/** Aggregated CPU, RAM, GPU VRAM, and local Ollama residency telemetry payload. */
export interface HardwareDashboardPayload {
  sampledAt: string;
  topBarPillText: string;
  cpuUtilizationPct: number;
  ramUsedMb: number;
  ramTotalMb: number;
  ramUtilizationPct: number;
  swapUtilizationPct: number;
  gpus: Array<{
    index: number;
    name: string;
    utilizationPct: number;
    vramUsedMb: number;
    vramTotalMb: number;
    vramUtilizationPct: number;
    vramAlertTriggered: boolean;
    temperatureCelsius?: number;
  }>;
  activeLocalModels: Array<
    LocalModelRuntimeStatus & {
      cpuSpillDetected: boolean;
      canUnload: boolean;
    }
  >;
  rawSnapshot: HardwareSnapshot;
}

/** Strictly typed request/response map for every Electron IPC channel. */
export interface DesktopIpcChannelMap extends WorkbenchIpcChannelMap, SwarmIpcChannelMap {
  'vault:storeKey': { req: StoreApiKeyInput; res: MaskedApiKeyView };
  'vault:listMaskedKeys': { req: undefined; res: MaskedApiKeyView[] };
  'dag:getWorkspaceGraph': { req: { filter?: DagFilterOptions; workspaceId?: string } | undefined; res: ReactFlowGraphPayload };
  'dag:hotSwapNodeModel': {
    req: { workspaceId?: string; sourceNodeId: string; nextProvider: ProviderId; nextModelId: string; nextApiKeyId?: string | null; reason: string; nextMicroTask: string };
    res: { newNodeId: string; handoffMarkdown: string };
  };
  'dag:forkArena': {
    req: { workspaceId?: string; parentNodeId: string; prompt?: string; contenders: Array<{ provider: ProviderId; modelId: string; apiKeyId?: string | null }> };
    res: { forkedNodeIds: string[]; runIds?: string[] };
  };
  'dag:promoteArenaWinner': {
    req: { workspaceId?: string; winnerNodeId: string; loserNodeIds?: string[] };
    res: { winnerNodeId: string; deadEndNodeIds: string[]; merged: boolean; conflictFiles: string[]; summary: string };
  };
  'dashboard:getFinOpsSummary': { req: { workspaceId?: string; dateDay: string; dateMonth: string; timeframe?: FinOpsTimeframe; scope?: 'workspace' | 'all' }; res: FinOpsDashboardPayload };
  'dashboard:getHardwareTelemetry': { req: undefined; res: HardwareDashboardPayload };
  'hardware:unloadLocalModel': { req: { modelId: string; workspaceId?: string }; res: { unloaded: boolean; modelId: string } };
}
