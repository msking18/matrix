/**
 * @fileoverview Typed IPC channel contracts for release update notifications,
 * `global.db` backup/rollback management, and DLP-scrubbed bug report bundles.
 */
import type { BugReportBundleInput, BugReportBundleResult } from '../server/registry/bug-report-bundle.helper.ts';
import type { GlobalDbBackupInfo } from '../server/registry/db-migration-backup.helper.ts';
import type { ReleaseAsset, ReleaseCheckResult, ReleaseEntry } from '../server/registry/release-notifier.service.ts';

export type {
  BugReportBundleInput,
  BugReportBundleResult,
  GlobalDbBackupInfo,
  ReleaseAsset,
  ReleaseCheckResult,
  ReleaseEntry,
};

/** IPC channels exposed for update checks, database rollback, and diagnostics. */
export interface ReleaseDiagnosticsIpcChannelMap {
  'release:checkUpdates': { req: { force?: boolean } | undefined; res: ReleaseCheckResult };
  'release:dismissUpdate': { req: { version: string }; res: { dismissedVersion: string } };
  'release:listBackups': { req: undefined; res: { backups: GlobalDbBackupInfo[]; pendingRestore: string | null } };
  'release:createBackup': { req: { label?: string } | undefined; res: GlobalDbBackupInfo };
  'release:stageRestore': { req: { fileName: string }; res: { staged: boolean; fileName: string; requiresRestart: boolean } };
  'release:cancelPendingRestore': { req: undefined; res: { cancelled: boolean } };
  'diagnostics:buildBugReport': { req: BugReportBundleInput | undefined; res: BugReportBundleResult };
}
