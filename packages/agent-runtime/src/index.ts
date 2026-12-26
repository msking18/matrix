/**
 * @fileoverview Shared headless Matrix runtime exports for CLI, SDK, and automation surfaces.
 */

export {
  createHeadlessMatrixRuntime,
  type HeadlessMatrixRuntime,
  type HeadlessRuntimeOptions,
} from './headless-runtime.ts';

export {
  parsePromptMentions,
  type ParsedPromptMentions,
} from './prompt-mentions.helper.ts';

export {
  GlobalRegistryService,
  type GlobalRegistryOptions,
} from '../../../apps/desktop/src/server/registry/global-registry-service.ts';

export {
  WorkspaceRuntime,
  type WorkspaceRuntimeOptions,
} from '../../../apps/desktop/src/server/workspace/workspace-runtime.ts';

export {
  AgentTurnRunner,
  type ActiveWorkspaceRunnerView,
  type AgentTurnRunnerDeps,
  type RunEventListener,
} from '../../../apps/desktop/src/server/turns/agent-turn-runner.ts';

export {
  ToolApprovalBroker,
  type PendingToolApproval,
  type ToolApprovalDecision,
  type ToolCapability,
} from '../../../apps/desktop/src/server/turns/guards/tool-approval-broker.ts';

export {
  McpRegistryService,
  type McpServerCatalogItem,
  type McpServerConfigRecord,
} from '../../../apps/desktop/src/server/customizations/mcp-registry-service.ts';

export {
  CustomizationsScanner,
  type CustomizationsCatalogPayload,
  type CustomizationsScannerOptions,
} from '../../../apps/desktop/src/server/customizations/customizations-scanner.ts';

export { SkillsManagerService } from '../../../apps/desktop/src/server/customizations/skills-manager-service.ts';
export { RulesManagerService } from '../../../apps/desktop/src/server/customizations/rules-manager-service.ts';
export { ProjectGraphService } from '../../../apps/desktop/src/server/project/project-graph-service.ts';

export {
  listExternalConversations,
  importExternalConversation,
} from '../../../apps/desktop/src/server/importers/conversation-import.service.ts';

export { revertConversationToTurn } from '../../../apps/desktop/src/server/turns/turn-revert-service.ts';
export { reconcileWorkspaceDiskProvenance } from '../../../apps/desktop/src/server/turns/runtime/shell-provenance.helper.ts';
export { discoverModelsForStoredKey } from '../../../apps/desktop/src/server/registry/model-discovery.helper.ts';

export {
  LocalGatewayProxy,
  buildTerminalProxyEnv,
  type LocalGatewayProxyOptions,
  type PassthroughUsageEvent,
  type ProxyHttpRequest,
  type ProxyHttpResponse,
} from '../../llm-gateway/src/index.ts';
