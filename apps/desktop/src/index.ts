/**
 * @fileoverview Public barrel exports for `@matrix/desktop` (F-11, F-12, ADR D1, D4, D10 Layer 6).
 */

export type {
  DagFilterOptions,
  DesktopIpcChannelMap,
  FinOpsDashboardPayload,
  FinOpsKeyCardView,
  FlowEdgeView,
  FlowNodeView,
  HardwareDashboardPayload,
  MaskedApiKeyView,
  MatrixFlowNodeType,
  ReactFlowGraphPayload,
  StoreApiKeyInput,
} from './ipc/ipc-contracts.ts';

export {
  buildContentSecurityPolicy,
  buildHardenedBrowserWindowOptions,
} from './main/security-options.ts';
export type {
  HardenedBrowserWindowOptions,
  HardenedWebPreferences,
} from './main/security-options.ts';

export { DesktopIpcRouter, toMaskedApiKeyView } from './main/ipc-router.ts';
export type { DesktopIpcDependencies } from './main/ipc-router.ts';

export { createMatrixPreloadApi } from './preload/preload-bridge.ts';
export type { MatrixPreloadApi } from './preload/preload-bridge.ts';

export {
  buildReactFlowGraph,
  PROVIDER_THEME_MAP,
} from './features/dag/dag-node-builders.ts';
export type { BuildGraphInput } from './features/dag/dag-node-builders.ts';

export { DagActionsController } from './features/dag/dag-actions.controller.ts';
export type {
  DagNodeUpdateFields,
  DagPersistencePort,
} from './features/dag/dag-actions.controller.ts';

export { buildFinOpsDashboardViewModel } from './features/dashboard/finops-dashboard.vm.ts';
export type { BuildFinOpsDashboardInput } from './features/dashboard/finops-dashboard.vm.ts';

export { buildHardwareDashboardViewModel } from './features/dashboard/hardware-dashboard.vm.ts';

export { buildRepositoryProvenanceTreemap } from './features/provenance/provenance-treemap.vm.ts';
export type {
  RepositoryProvenanceTreemap,
  TreemapDirectoryNode,
  TreemapLeafNode,
} from './features/provenance/provenance-treemap.vm.ts';

export { buildMonacoBlameGutter } from './features/provenance/monaco-blame-gutter.vm.ts';
export type {
  MonacoBlameGutterModel,
  MonacoGutterDecoration,
  ProvenanceInspectorPopover,
} from './features/provenance/monaco-blame-gutter.vm.ts';

export {
  buildElectronPackagingConfig,
  validatePackagingSecurity,
} from './packaging/electron-builder.config.ts';
export type {
  ElectronBuilderConfig,
  ElectronFusesConfig,
  LinuxPackagingTarget,
  MacPackagingTarget,
  WindowsPackagingTarget,
} from './packaging/electron-builder.config.ts';

export { bootstrapWorkspaceControlPlane } from './server/workspace/workspace-bootstrap.ts';
export type {
  BootstrapWorkspaceOptions,
  BootstrappedControlPlane,
  ProvenanceBlamePayload,
} from './server/workspace/workspace-bootstrap.ts';

export { ControlPlaneServer } from './server/http/control-plane-server.ts';
export type {
  ControlPlaneAddress,
  ControlPlaneServerOptions,
} from './server/http/control-plane-server.ts';
