/**
 * @fileoverview Barrel exports for `@matrix/matrix-core` governance gates,
 * progressive skill loader, anti-rug-pull MCP host, and turn orchestrator.
 */

export {
  HierarchicalRuleEngine,
  PlanRigidityGuard,
  ThreeStrikeAntiLoopTracker,
  evaluateConfidenceGate,
  type ConfidenceGateParams,
  type ConfidenceGateResult,
  type RuleLayer,
  type RuleScope,
  type StrikeDecision,
} from './rule-gates.ts';

export {
  SkillRegistry,
  parseSkillFrontmatter,
  type HydratedSkill,
  type SkillCatalogEntry,
} from './skill-loader.ts';

export {
  SecurityError,
  UniversalMcpHost,
  computeToolSchemaHash,
  type ExposedMcpToolEntry,
  type McpExposureMode,
  type McpTransportKind,
  type RegisteredMcpServer,
} from './mcp-host.ts';

export {
  MatrixTurnOrchestrator,
  type DeadEndRecordInput,
  type HandoffCompileParams,
  type HotSwapModelParams,
  type MatrixTurnOrchestratorDeps,
  type MemoryBridgePort,
  type OrchestratorTurnInput,
  type OrchestratorTurnResult,
  type TurnGatewayPort,
  type TurnTarget,
} from './orchestrator.ts';
