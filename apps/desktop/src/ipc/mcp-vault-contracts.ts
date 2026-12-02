/**
 * @fileoverview Typed IPC contracts for named Vault secrets, workspace trust,
 * per-workspace Vault allowlists, and legacy plaintext `mcp.json` secret migration.
 */
import type { VaultSecretMetadata, WorkspaceTrustState } from '../server/registry/global-vault-secrets.ts';

export type { VaultSecretMetadata, WorkspaceTrustState };

/** IPC channel definitions for Vault named secrets, workspace trust/allowlist, and MCP secret migration. */
export interface McpVaultIpcChannelMap {
  'vault:setSecret': { req: { keyName: string; plaintext: string }; res: VaultSecretMetadata };
  'vault:listSecrets': { req: undefined; res: { secrets: VaultSecretMetadata[] } };
  'vault:deleteSecret': { req: { keyName: string }; res: { deleted: boolean; keyName: string } };
  'workspace:getTrust': { req: { workspaceDir?: string } | undefined; res: WorkspaceTrustState };
  'workspace:setTrust': { req: { workspaceDir?: string; trusted: boolean }; res: WorkspaceTrustState };
  'workspace:setVaultAllowlist': { req: { workspaceDir?: string; keyNames: string[] }; res: WorkspaceTrustState };
  'mcp:migratePlaintextSecrets': {
    req: undefined;
    res: { migratedCount: number; migratedServers: string[]; migratedKeys: string[]; hasPlaintext: boolean };
  };
}
