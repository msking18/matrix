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
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { readVaultMeta } from '../registry/vault-migration.helper.ts';
import { ReleaseNotifierService } from '../registry/release-notifier.service.ts';

/** Dependencies injected into {@link createReleaseDiagnosticsHandlers}. */
export interface ReleaseDiagnosticsHandlerDeps {
  globalRegistry: GlobalRegistryService;
  releaseNotifier?: ReleaseNotifierService;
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
      let enabledModelCount = 0;
      try {
        const row = globalRegistry.rawDb
          .prepare('SELECT COUNT(*) AS c FROM key_models WHERE is_visible = 1')
          .get() as { c?: number } | undefined;
        enabledModelCount = Number(row?.c ?? 0);
      } catch {
        enabledModelCount = 0;
      }
      const vaultBackend = readVaultMeta(globalRegistry.rawDb, 'vault_key_backend') ?? undefined;
      return buildBugReportBundle(
        {
          dlpFirewall: globalRegistry.vault.dlpFirewall,
          settings: globalRegistry.settings.getGlobalSettings(),
          vaultBackend,
          providers,
          enabledModelCount,
          sandboxTier: readSandboxTierLabel(),
        },
        req,
      );
    },
  };
}
