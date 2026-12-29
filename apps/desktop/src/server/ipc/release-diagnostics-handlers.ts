/**
 * @fileoverview IPC handlers for release update checks, `global.db` pre-upgrade
 * backups/staged rollback, and DLP-scrubbed diagnostic bug report bundles.
 */
import { getCachedSandboxCapabilities } from '../../../../../packages/sandbox/src/index.ts';
import { MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
import type { ReleaseDiagnosticsIpcChannelMap } from '../../ipc/release-diagnostics-contracts.ts';
import { buildBugReportBundle } from '../registry/bug-report-bundle.helper.ts';
import {
  cancelPendingGlobalDbRestore,
  createGlobalDbBackup,
  listGlobalDbBackups,
  stageGlobalDbRestore,
} from '../registry/db-migration-backup.helper.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { readVaultMeta } from '../registry/vault-migration.helper.ts';
import { ReleaseNotifierService } from '../registry/release-notifier.service.ts';

/** Dependencies injected into {@link createReleaseDiagnosticsHandlers}. */
export interface ReleaseDiagnosticsHandlerDeps {
  globalRegistry: GlobalRegistryService;
  releaseNotifier?: ReleaseNotifierService;
  eventBus?: DaemonEventBus;
}

type TypedHandlers = {
  [K in keyof ReleaseDiagnosticsIpcChannelMap]: (req: ReleaseDiagnosticsIpcChannelMap[K]['req']) => Promise<ReleaseDiagnosticsIpcChannelMap[K]['res']>;
};

function readSandboxTierLabel(): string {
  const caps = getCachedSandboxCapabilities({ triggerBackgroundRefresh: false });
  if (!caps) return 'unknown';
  if (caps.platform === 'linux' && caps.hasBwrap && caps.bwrapUserNsOk) return 'TIER1_KERNEL (bwrap)';
  if (caps.platform === 'darwin' && caps.hasSandboxExec) return 'TIER1_KERNEL (sandbox-exec)';
  if (caps.platform === 'win32' && caps.hasWslBwrap) return 'TIER1_WSL2_BWRAP (WSL2 bwrap)';
  if (caps.hasDocker) return 'TIER2_CONTAINER (Docker)';
  if (caps.hasPodman) return 'TIER2_CONTAINER (Podman)';
  return 'HOST_DEGRADED (Approval gates enforced)';
}

/** Builds typed IPC handlers for update checks, DB backups/rollback, and bug report bundles. */
export function createReleaseDiagnosticsHandlers(deps: ReleaseDiagnosticsHandlerDeps): TypedHandlers {
  const { globalRegistry } = deps;
  const recentErrors: string[] = [];
  deps.eventBus?.subscribe(['turn.failed', 'subagent.failed', 'automation.run.failed'], (evt) => {
    const p = (evt.payload && typeof evt.payload === 'object' ? evt.payload : {}) as Record<string, unknown>;
    const rawMsg = typeof p.error === 'string' && p.error.trim()
      ? p.error.trim()
      : (typeof p.message === 'string' && p.message.trim() ? p.message.trim() : 'failed');
    const scrubbed = globalRegistry.vault.dlpFirewall.scrub(rawMsg).sanitizedText.slice(0, 220);
    recentErrors.push(`[${new Date().toISOString()}] ${evt.topic}: ${scrubbed}`);
    if (recentErrors.length > 10) recentErrors.shift();
  });
  const notifier = deps.releaseNotifier ?? new ReleaseNotifierService({
    rawDb: globalRegistry.rawDb,
    getSettings: () => globalRegistry.settings.getGlobalSettings(),
  });

  return {
    'release:checkUpdates': async (req) => notifier.checkForUpdates({ force: Boolean(req?.force) }),
    'release:dismissUpdate': async (req) => notifier.dismissUpdate(req?.version ?? ''),
    'release:listBackups': async () => listGlobalDbBackups(globalRegistry.dbPath),
    'release:createBackup': async (req) => createGlobalDbBackup(
      globalRegistry.rawDb,
      globalRegistry.dbPath,
      req?.label?.trim() || MATRIX_VERSION,
    ),
    'release:stageRestore': async (req) => stageGlobalDbRestore(globalRegistry.dbPath, req?.fileName ?? ''),
    'release:cancelPendingRestore': async () => cancelPendingGlobalDbRestore(globalRegistry.dbPath),
    'diagnostics:buildBugReport': async (req) => {
      const keys = globalRegistry.vault.keysRepo.listKeys();
      const providers = keys.map((k) => k.provider);
      const enabledModelCount = globalRegistry.vault.keysRepo
        .listDiscoveredModels()
        .filter((m) => m.isVisible !== false).length;
      const errors = recentErrors.length > 0
        ? [...recentErrors]
        : (globalRegistry.notifications?.list?.({ limit: 10 })?.notifications ?? [])
          .filter((n) => n.severity === 'error')
          .slice(0, 5)
          .map((n) => `[${n.createdAt}] ${n.topic}: ${globalRegistry.vault.dlpFirewall.scrub(n.body || n.title).sanitizedText.slice(0, 220)}`);
      const vaultBackend = readVaultMeta(globalRegistry.rawDb, 'vault_key_backend') ?? undefined;
      return buildBugReportBundle(
        {
          dlpFirewall: globalRegistry.vault.dlpFirewall,
          settings: globalRegistry.settings.getGlobalSettings(),
          vaultBackend,
          providers,
          enabledModelCount,
          sandboxTier: readSandboxTierLabel(),
          recentErrors: errors,
        },
        req,
      );
    },
  };
}
