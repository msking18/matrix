/**
 * @fileoverview Matrix turn orchestrator coordinating hierarchical rules, lazy
 * skill/MCP prefix construction, Step 0 Confidence Gate, 3-Strike anti-loop
 * tracking, and seamless cross-model Cognitive Handoff hot-swapping.
 */

import type { AgentRole, ChatMessage, LLMChatRequest, LLMChatResponse, ProviderId } from '../../shared-types/src/index.ts';
import { HierarchicalRuleEngine, ThreeStrikeAntiLoopTracker, evaluateConfidenceGate } from './rule-gates.ts';
import { SkillRegistry } from './skill-loader.ts';
import { UniversalMcpHost } from './mcp-host.ts';

/** Target provider, model, and key reference for a gateway turn. */
export interface TurnTarget {
  provider: ProviderId;
  modelId: string;
  apiKeyId: string | null;
}

/** Decoupled LLM gateway port implemented by `@matrix/llm-gateway`. */
export interface TurnGatewayPort {
  /** Executes a single normalized LLM turn against `target`. */
  executeTurn(target: TurnTarget, request: LLMChatRequest): Promise<LLMChatResponse>;
}

/** Dead-end entry persisted when the 3-Strike tracker halts execution. */
export interface DeadEndRecordInput {
  errorPattern: string;
  attemptedSolution: string;
  rootCause: string;
  files: string[];
}

/** Parameters used to synthesize a cross-model Cognitive Handoff packet. */
export interface HandoffCompileParams {
  previousModelId: string;
  nextModelId: string;
  reason: string;
  nextMicroTask: string;
}

/** Decoupled memory bridge port implemented by `@matrix/memory-bridge`. */
export interface MemoryBridgePort {
  /** Queries prior recorded dead-ends matching `errorPattern`. */
  checkDeadEnds(errorPattern: string): Promise<string[]>;
  /** Persists a newly confirmed dead-end so future turns/models avoid it. */
  recordDeadEnd(entry: DeadEndRecordInput): Promise<void>;
  /** Compiles a `<MATRIX_COGNITIVE_HANDOFF>` packet for a model hot-swap. */
  compileHandoff(params: HandoffCompileParams): Promise<string>;
}

/** Dependencies injected into `MatrixTurnOrchestrator`. */
export interface MatrixTurnOrchestratorDeps {
  initialTarget: TurnTarget;
  gateway: TurnGatewayPort;
  memoryBridge: MemoryBridgePort;
  ruleEngine?: HierarchicalRuleEngine;
  skillRegistry?: SkillRegistry;
  mcpHost?: UniversalMcpHost;
  strikeTracker?: ThreeStrikeAntiLoopTracker;
}

/** Input payload for executing a single orchestrated agent turn. */
export interface OrchestratorTurnInput {
  turnIndex: number;
  stepId: string;
  role: AgentRole;
  userMessage: string;
  history?: ChatMessage[];
  confidencePct?: number;
  hasMultipleValidApproaches?: boolean;
  clarificationQuestions?: string[];
  targetFiles?: string[];
  temperature?: number;
  maxOutputTokens?: number;
  thinkingBudgetTokens?: number;
}

/** Discriminated result returned by `MatrixTurnOrchestrator.runTurn`. */
export type OrchestratorTurnResult =
  | { status: 'CLARIFICATION_REQUIRED'; clarificationPrompt: string }
  | { status: 'SUCCESS'; response: LLMChatResponse; systemPrefix: string }
  | { status: 'RETRY_WITH_MEMORY_CHECK'; strikeCount: 1 | 2; errorMessage: string; matchingDeadEnds: string[] }
  | { status: 'HALTED_DEAD_END'; strikeCount: 3; errorMessage: string; recordedDeadEnd: DeadEndRecordInput };

/** Parameters for `MatrixTurnOrchestrator.hotSwapModel`. */
export interface HotSwapModelParams {
  nextTarget: TurnTarget;
  reason: string;
  nextMicroTask: string;
}

/** Coordinates static prefix construction, governance gates, and cross-model handoffs. */
export class MatrixTurnOrchestrator {
  private activeTarget: TurnTarget;
  private readonly gateway: TurnGatewayPort;
  private readonly memoryBridge: MemoryBridgePort;
  readonly ruleEngine: HierarchicalRuleEngine;
  readonly skillRegistry: SkillRegistry;
  readonly mcpHost: UniversalMcpHost;
  readonly strikeTracker: ThreeStrikeAntiLoopTracker;
  private pendingHandoffPacket: string | null = null;

  /** Creates a new turn orchestrator with decoupled gateway and memory ports. */
  constructor(deps: MatrixTurnOrchestratorDeps) {
    this.activeTarget = { ...deps.initialTarget };
    this.gateway = deps.gateway;
    this.memoryBridge = deps.memoryBridge;
    this.ruleEngine = deps.ruleEngine ?? new HierarchicalRuleEngine();
    this.skillRegistry = deps.skillRegistry ?? new SkillRegistry();
    this.mcpHost = deps.mcpHost ?? new UniversalMcpHost();
    this.strikeTracker = deps.strikeTracker ?? new ThreeStrikeAntiLoopTracker();
  }

  /** Returns the currently pinned provider/model target. */
  getActiveTarget(): TurnTarget { return { ...this.activeTarget }; }

  /** Builds a deterministic byte-stable system prefix from rules, skills, and MCP tools. */
  buildStaticSystemPrefix(): string {
    const sections = [this.ruleEngine.compilePrefix(), this.skillRegistry.buildCompactCatalogPrompt()].filter(Boolean);
    const mcpEntries = this.mcpHost.getExposedToolCatalog();
    if (mcpEntries.length > 0) {
      const mcpLines = mcpEntries.map((e) =>
        e.mode === 'eager'
          ? `- ${e.serverId}:${e.name} [eager] - ${e.definition.description}`
          : `- ${e.serverId}:${e.name} [lazy] (pin:${e.pinnedHash.slice(0, 12)})`,
      );
      sections.push(`### MCP TOOLS\n${mcpLines.join('\n')}`);
    }
    return sections.join('\n\n');
  }

  /** Switches active target model and stages a `<MATRIX_COGNITIVE_HANDOFF>` packet. */
  async hotSwapModel(params: HotSwapModelParams): Promise<string> {
    const raw = await this.memoryBridge.compileHandoff({
      previousModelId: this.activeTarget.modelId,
      nextModelId: params.nextTarget.modelId,
      reason: params.reason,
      nextMicroTask: params.nextMicroTask,
    });
    const packet = raw.includes('<MATRIX_COGNITIVE_HANDOFF>') ? raw : `<MATRIX_COGNITIVE_HANDOFF>\n${raw}\n</MATRIX_COGNITIVE_HANDOFF>`;
    this.activeTarget = { ...params.nextTarget };
    this.pendingHandoffPacket = packet;
    return packet;
  }

  /** Executes a single governed agent turn with Step 0 and 3-Strike protections. */
  async runTurn(input: OrchestratorTurnInput): Promise<OrchestratorTurnResult> {
    const gate = evaluateConfidenceGate({
      turnIndex: input.turnIndex, confidencePct: input.confidencePct ?? 100,
      hasMultipleValidApproaches: input.hasMultipleValidApproaches ?? false, questions: input.clarificationQuestions,
    });
    if (!gate.allowed) return { status: 'CLARIFICATION_REQUIRED', clarificationPrompt: gate.clarificationPrompt! };

    const systemPrefix = this.buildStaticSystemPrefix();
    const messages: ChatMessage[] = [];
    if (systemPrefix) messages.push({ role: 'system', content: systemPrefix, cacheBreakpoint: true });
    if (input.history?.length) messages.push(...input.history);
    if (this.pendingHandoffPacket) messages.push({ role: 'user', content: this.pendingHandoffPacket });
    messages.push({ role: 'user', content: input.userMessage });

    const eagerTools = this.mcpHost.getEagerToolDefinitions();
    const request: LLMChatRequest = {
      modelId: this.activeTarget.modelId,
      role: input.role,
      messages,
      ...(eagerTools.length > 0 ? { tools: eagerTools } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
      ...(input.thinkingBudgetTokens !== undefined ? { thinkingBudgetTokens: input.thinkingBudgetTokens } : {}),
    };

    try {
      const response = await this.gateway.executeTurn(this.activeTarget, request);
      this.strikeTracker.recordSuccess(input.stepId);
      this.pendingHandoffPacket = null;
      return { status: 'SUCCESS', response, systemPrefix };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const decision = this.strikeTracker.recordFailure(input.stepId);
      if (decision.action === 'RETRY_WITH_MEMORY_CHECK') {
        const matchingDeadEnds = await this.memoryBridge.checkDeadEnds(errorMessage);
        return { status: 'RETRY_WITH_MEMORY_CHECK', strikeCount: decision.strikeCount, errorMessage, matchingDeadEnds };
      }
      const recordedDeadEnd: DeadEndRecordInput = {
        errorPattern: errorMessage,
        attemptedSolution: `${this.activeTarget.modelId} on step "${input.stepId}": ${input.userMessage}`,
        rootCause: `Failed 3 consecutive times on step "${input.stepId}": ${errorMessage}`,
        files: input.targetFiles ?? [],
      };
      await this.memoryBridge.recordDeadEnd(recordedDeadEnd);
      return { status: 'HALTED_DEAD_END', strikeCount: 3, errorMessage, recordedDeadEnd };
    }
  }
}
