/** @fileoverview Live MCP health badges, Decision Card trust/plaintext banners, and diagnostics/restart/OAuth row actions. */
import { h } from '../core/dom.js';
import { mxButton, mxStatus } from '../core/mx-primitives.js';
import { createDecisionCard } from '../core/mx-decision-card.js';
import { openMcpDiagnosticsModal } from './mcp-diagnostics-modal.js';
import { openMcpVaultSecretsModal } from './mcp-vault-secrets-modal.js';

export const HEALTH_BADGE = {
  connected: 'badge-openai',
  auth_required: 'badge-gold',
  error: 'badge-danger',
  stopped: '',
};

const VALID_HEALTH = new Set(['connected', 'auth_required', 'error', 'stopped']);
const HEALTH_STATE = {
  connected: 'done',
  auth_required: 'needs-you',
  error: 'failed',
  stopped: 'paused',
};

/** Resolves normalized health status (`connected | auth_required | error | stopped`) for `server`. */
export function resolveServerHealth(server, diagMap) {
  const d = diagMap?.get?.(server?.serverId) || server?.diagnostic || null;
  const cand = d?.status || server?.healthStatus || server?.status;
  const status = VALID_HEALTH.has(cand) ? cand : (server?.lastProbeError ? 'error' : 'stopped');
  return { status, lastError: d?.lastError || server?.lastProbeError || '' };
}

/** Renders plaintext-secret migration and workspace-trust Decision Cards into `bannerHost`. */
export function renderRegistryBanners(bannerHost, { servers, hasWs, trustState, hasPlaintext, ctx, onTrustChanged, onMigrated, refresh }) {
  const banners = [];
  if (hasPlaintext) {
    const card = createDecisionCard({
      title: 'Plaintext secrets in mcp.json',
      detail: 'Legacy plaintext secrets found in mcp.json. Migrate them to encrypted Vault (${vault:KEY_NAME}).',
      tone: 'warn',
      actions: [{
        label: 'Migrate Plaintext Secrets',
        primary: true,
        resolveText: false,
        onClick: async () => {
          try {
            const res = await ctx.invokeIpc('mcp:migratePlaintextSecrets');
            onMigrated?.(Boolean(res?.hasPlaintext));
            ctx.showToast?.(`Migrated ${res?.migratedCount ?? 0} MCP server secret(s) into Vault`);
            await refresh();
          } catch (err) {
            ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
          }
        },
      }],
    });
    banners.push(card.element);
  }

  const hasUntrustedWs = servers.some((s) => s.scope === 'workspace' && (s.untrusted === true || s.trusted === false || s.requiresTrust === true));
  if (hasWs && (trustState?.trusted === false || hasUntrustedWs)) {
    const card = createDecisionCard({
      title: 'Untrusted workspace',
      detail: 'Global MCP servers remain available. Project-local .matrix/mcp.json servers and workspace Vault secrets are blocked until you trust this workspace.',
      tone: 'danger',
      actions: [
        {
          label: 'Trust Workspace',
          primary: true,
          resolveText: false,
          onClick: async () => {
            try {
              const next = await ctx.invokeIpc('workspace:setTrust', { trusted: true });
              onTrustChanged?.(next || { trusted: true, allowlist: [] });
              ctx.showToast?.('Workspace trusted for MCP execution');
              await refresh();
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            }
          },
        },
        {
          label: 'Vault & Allowlist',
          resolveText: false,
          onClick: () => openMcpVaultSecretsModal(ctx, refresh),
        },
      ],
    });
    banners.push(card.element);
  }

  bannerHost.hidden = banners.length === 0;
  bannerHost.replaceChildren(...banners);
}

/** Appends live health status indicator and Restart / Logs / OAuth controls to a server row. */
export function attachServerDiagnosticsControls({ s, sLeft, sRight, diagMap, ctx, safeAct, onDiagUpdated, refresh }) {
  const { status, lastError } = resolveServerHealth(s, diagMap);
  const statusEl = mxStatus(HEALTH_STATE[status] || 'paused', { text: status });
  if (lastError) statusEl.title = lastError;
  sLeft.append(statusEl);

  const restartBtn = mxButton({
    label: 'Restart',
    size: 'sm',
    onClick: () => safeAct(restartBtn, ctx, async () => {
      const res = await ctx.invokeIpc('mcp:restartServer', { serverId: s.serverId });
      onDiagUpdated?.(s.serverId, { serverId: s.serverId, status: res?.status || 'stopped', poolKey: res?.poolKey || 'global', logCount: 0 });
      ctx.showToast?.(`Restarted MCP server ${s.serverId}`);
      if (restartBtn.isConnected !== false) restartBtn.disabled = false;
    }),
  });
  sRight.append(restartBtn);
  sRight.append(mxButton({
    label: 'Logs',
    size: 'sm',
    onClick: () => openMcpDiagnosticsModal(ctx, s, refresh),
  }));
  if (s.transport !== 'stdio' || Boolean(s.oauth) || status === 'auth_required') {
    sRight.append(mxButton({
      label: 'OAuth',
      size: 'sm',
      variant: status === 'auth_required' ? 'primary' : 'secondary',
      onClick: () => openMcpDiagnosticsModal(ctx, s, refresh),
    }));
  }
}
