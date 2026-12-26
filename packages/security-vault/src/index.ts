/**
 * @fileoverview Public barrel exports for `@matrix/security-vault`, implementing
 * Matrix ADR D10's 6-Layer Zero-Trust Secret Isolation Architecture.
 */

export { VaultEnclave, extractKeyHint } from './vault-enclave.ts';
export {
  resolveOrCreateOsKeychainSecret,
  resolveKeyDirForDbPath,
  type OsKeychainBackend,
  type OsKeychainOptions,
  type OsKeychainResult,
  type KeychainExecResult,
  type KeychainExecRunner,
} from './os-keychain.ts';
export { DlpSecretFirewall, DLP_REDACTION_PLACEHOLDER } from './dlp-firewall.ts';
export { createCleanProcessEnv, maskDotEnvContent } from './clean-env.ts';
export {
  PROVIDER_ALLOWED_HOSTNAMES,
  VaultHttpSigner,
  EphemeralTokenManager,
  isProtectedPathOrCommand,
} from './domain-guard.ts';
export {
  isManagedWorktreeRoot,
  isProtectedWorkspacePath,
} from './worktree-path-guard.helper.ts';
