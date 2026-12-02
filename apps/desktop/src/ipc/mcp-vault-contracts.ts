/**
 * @fileoverview Typed IPC contracts for named Vault secrets, workspace trust,
 * per-workspace Vault allowlists, and legacy plaintext `mcp.json` secret migration.
 */
import type { VaultSecretMetadata, WorkspaceTrustState } from '../server/registry/global-vault-secrets.ts';
import type { McpOAuthDisconnectResult, McpOAuthStartResult } from '../server/customizations/mcp-oauth-service.ts';
import type { McpOAuthStatus } from '../server/customizations/mcp-oauth-store.ts';

export type { McpOAuthDisconnectResult, McpOAuthStartResult, McpOAuthStatus, VaultSecretMetadata, WorkspaceTrustState };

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
  'mcp:startOAuth': { req: { serverId: string; redirectBaseUrl?: string; workspaceId?: string }; res: McpOAuthStartResult };
  'mcp:getOAuthStatus': { req: { serverId: string; workspaceId?: string }; res: McpOAuthStatus };
  'mcp:disconnectOAuth': { req: { serverId: string; workspaceId?: string }; res: McpOAuthDisconnectResult };
}
