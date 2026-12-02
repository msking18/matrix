/**
 * @fileoverview Typed IPC handlers for named Vault secrets, workspace trust,
 * per-workspace Vault allowlists, and migrating legacy plaintext `mcp.json` secrets.
 */
import type { McpVaultIpcChannelMap } from '../../ipc/mcp-vault-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import { hasPlaintextSecrets, migratePlaintextSecretsToVault } from '../customizations/mcp-vault-secrets.helper.ts';

/** Dependencies injected into {@link createMcpVaultIpcHandlers}. */
export interface McpVaultIpcHandlerDeps {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  globalRegistry: GlobalRegistryService;
}

type McpVaultTypedHandlers = {
  [K in keyof McpVaultIpcChannelMap]: (req: McpVaultIpcChannelMap[K]['req']) => Promise<McpVaultIpcChannelMap[K]['res']>;
};

const resolveTargetWs = (getRuntime: () => WorkspaceRuntime, explicit?: string): string =>
  explicit?.trim() || getRuntime().workspaceDir || '';

/** Builds typed IPC handlers for `vault:*Secret`, `workspace:*Trust/*Allowlist`, and `mcp:migratePlaintextSecrets`. */
export function createMcpVaultIpcHandlers(deps: McpVaultIpcHandlerDeps): McpVaultTypedHandlers {
  const { getRuntime, globalRegistry } = deps;
  const secrets = globalRegistry.vault.secrets;
  return {
    'vault:setSecret': async (req) => secrets.setSecret(req.keyName, req.plaintext),
    'vault:listSecrets': async () => ({ secrets: secrets.listSecrets() }),
    'vault:deleteSecret': async (req) => ({ deleted: secrets.deleteSecret(req.keyName), keyName: req.keyName.trim() }),
    'workspace:getTrust': async (req) => secrets.getWorkspaceTrustState(resolveTargetWs(getRuntime, req?.workspaceDir)),
    'workspace:setTrust': async (req) => secrets.setWorkspaceTrusted(resolveTargetWs(getRuntime, req?.workspaceDir), Boolean(req.trusted)),
    'workspace:setVaultAllowlist': async (req) => {
      const ws = resolveTargetWs(getRuntime, req?.workspaceDir);
      secrets.setWorkspaceVaultAllowlist(ws, req.keyNames);
      return secrets.getWorkspaceTrustState(ws);
    },
    'mcp:migratePlaintextSecrets': async () => {
      const rt = getRuntime();
      const res = await migratePlaintextSecretsToVault({
        registry: rt.mcpRegistry, vaultSecrets: secrets, dlpFirewall: globalRegistry.vault.dlpFirewall,
      });
      return { ...res, hasPlaintext: hasPlaintextSecrets(rt.mcpRegistry) };
    },
    'mcp:startOAuth': async (req) => getRuntime(req?.workspaceId).mcpRegistry.startOAuth(req.serverId, { redirectBaseUrl: req.redirectBaseUrl }),
    'mcp:getOAuthStatus': async (req) => getRuntime(req?.workspaceId).mcpRegistry.getOAuthStatus(req.serverId),
    'mcp:disconnectOAuth': async (req) => getRuntime(req?.workspaceId).mcpRegistry.disconnectOAuth(req.serverId),
  };
}
