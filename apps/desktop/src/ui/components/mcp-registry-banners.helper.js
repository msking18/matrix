/** @fileoverview Live MCP health badges, plaintext/trust banners, and diagnostics/restart/OAuth row actions. */
import { openMcpDiagnosticsModal } from './mcp-diagnostics-modal.js';
import { openMcpVaultSecretsModal } from './mcp-vault-secrets-modal.js';

export const HEALTH_BADGE = {
  connected: 'badge-openai',
  auth_required: 'badge-gold',
  error: 'badge-danger',
  stopped: '',
};

const VALID_HEALTH = new Set(['connected', 'auth_required', 'error', 'stopped']);

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkBtn = (label, cls, onClick) => {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), label, { type: 'button' });
  b.addEventListener('click', () => { void onClick(b); });
  return b;
};

/** Resolves normalized health status (`connected | auth_required | error | stopped`) for `server`. */
export function resolveServerHealth(server, diagMap) {
  const d = diagMap?.get?.(server?.serverId) || server?.diagnostic || null;
  const cand = d?.status || server?.healthStatus || server?.status;
  const status = VALID_HEALTH.has(cand) ? cand : (server?.lastProbeError ? 'error' : 'stopped');
  return { status, lastError: d?.lastError || server?.lastProbeError || '' };
}

/** Renders plaintext-secret migration and workspace-trust warning banners into `bannerHost`. */
export function renderRegistryBanners(bannerHost, { servers, hasWs, trustState, hasPlaintext, ctx, onTrustChanged, onMigrated, refresh }) {
  const banners = [];
  if (hasPlaintext) {
    const card = el('div', 'posture-card card-header', null, null, {
      marginBottom: '0', padding: '8px 10px', minHeight: '0', flexWrap: 'wrap', gap: '8px',
      borderColor: 'rgba(251, 191, 36, 0.5)', background: 'rgba(251, 191, 36, 0.08)',
    });
    const left = el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' });
    left.append(el('span', 'badge badge-gold mono', 'PLAINTEXT SECRETS'), el('span', 'secondary', 'Legacy plaintext secrets found in mcp.json. Migrate them to encrypted Vault (${vault:KEY_NAME}).'));
    const migBtn = mkBtn('Migrate Plaintext Secrets', 'btn-primary', async (b) => {
      b.disabled = true;
      try {
        const res = await ctx.invokeIpc('mcp:migratePlaintextSecrets');
        onMigrated?.(Boolean(res?.hasPlaintext));
        ctx.showToast?.(`Migrated ${res?.migratedCount ?? 0} MCP server secret(s) into Vault`);
        await refresh();
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        if (b.isConnected !== false) b.disabled = false;
      }
    });
    card.append(left, migBtn);
    banners.push(card);
  }

  const hasUntrustedWs = servers.some((s) => s.scope === 'workspace' && (s.untrusted === true || s.trusted === false || s.requiresTrust === true));
  if (hasWs && (trustState?.trusted === false || hasUntrustedWs)) {
    const card = el('div', 'posture-card card-header', null, null, {
      marginBottom: '0', padding: '8px 10px', minHeight: '0', flexWrap: 'wrap', gap: '8px',
      borderColor: 'rgba(248, 113, 113, 0.48)', background: 'rgba(248, 113, 113, 0.08)',
    });
    const left = el('div', 'topbar-left', null, null, { flexWrap: 'wrap', gap: '6px' });
    left.append(el('span', 'badge badge-danger mono', 'UNTRUSTED WORKSPACE'), el('span', 'secondary', 'Workspace .matrix/mcp.json servers and Vault secrets are blocked until you trust this workspace.'));
    const right = el('div', 'topbar-right', null, null, { gap: '6px' });
    const trustBtn = mkBtn('Trust Workspace', 'btn-primary', async (b) => {
      b.disabled = true;
      try {
        const next = await ctx.invokeIpc('workspace:setTrust', { trusted: true });
        onTrustChanged?.(next || { trusted: true, allowlist: [] });
        ctx.showToast?.('Workspace trusted for MCP execution');
        await refresh();
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        if (b.isConnected !== false) b.disabled = false;
      }
    });
    right.append(trustBtn, mkBtn('Vault & Allowlist', null, () => openMcpVaultSecretsModal(ctx, refresh)));
    card.append(left, right);
    banners.push(card);
  }

  bannerHost.style.display = banners.length ? '' : 'none';
  bannerHost.replaceChildren(...banners);
}

/** Appends live health status pill and Restart / Logs / OAuth controls to a server row. */
export function attachServerDiagnosticsControls({ s, sLeft, sRight, diagMap, ctx, safeAct, onDiagUpdated, refresh }) {
  const { status, lastError } = resolveServerHealth(s, diagMap);
  const pill = el('span', `badge ${HEALTH_BADGE[status] || ''} mono`, status, lastError ? { title: lastError } : undefined);
  sLeft.append(pill);

  sRight.append(mkBtn('Restart', null, (b) => safeAct(b, ctx, async () => {
    const res = await ctx.invokeIpc('mcp:restartServer', { serverId: s.serverId });
    onDiagUpdated?.(s.serverId, { serverId: s.serverId, status: res?.status || 'stopped', poolKey: res?.poolKey || 'global', logCount: 0 });
    ctx.showToast?.(`Restarted MCP server ${s.serverId}`);
    if (b.isConnected !== false) b.disabled = false;
  })));
  sRight.append(mkBtn('Logs', null, () => openMcpDiagnosticsModal(ctx, s, refresh)));
  if (s.transport !== 'stdio' || Boolean(s.oauth) || status === 'auth_required') {
    sRight.append(mkBtn('OAuth', status === 'auth_required' ? 'btn-primary' : null, () => openMcpDiagnosticsModal(ctx, s, refresh)));
  }
}
