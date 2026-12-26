/** @fileoverview Live MCP Diagnostics, DLP-scrubbed Log Viewer, Restart, and OAuth 2.1 controls modal. */
import { mountModal } from '../modals/workspace-modals.js';
import { HEALTH_BADGE } from './mcp-registry-banners.helper.js';

const PRE_CSS = {
  margin: '0', padding: '10px', maxHeight: '220px', overflow: 'auto', fontSize: '11px', whiteSpace: 'pre-wrap',
  borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)',
};
const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};

/** Opens the MCP Diagnostics, Logs & OAuth modal for `server` inside `#modal-root`. */
export function openMcpDiagnosticsModal(ctx, server, onChanged) {
  const serverId = server?.serverId || '';
  const isRemote = server?.transport !== 'stdio' || Boolean(server?.oauth);
  const poolScope = server?.scope === 'global' && !server?.perWorkspace ? 'global-shared' : 'workspace-isolated';

  mountModal(`MCP Diagnostics: ${serverId}`, false, (body, close) => {
    const stack = el('div', 'view-stack', null, null, { gap: '10px' });
    const badges = el('div', 'wb-chip-row');
    const healthPill = el('span', 'badge mono', 'stopped');
    badges.append(el('span', 'badge mono', serverId), el('span', 'badge badge-gemini mono', server?.transport || 'stdio'), el('span', 'badge badge-gold mono', poolScope), healthPill);

    const metaBox = el('div', 'mono muted', '', null, { fontSize: '11px', wordBreak: 'break-all' });
    const errBox = el('div', 'posture-card', '', null, { display: 'none', borderColor: 'var(--mx-danger)', background: 'var(--mx-tint-danger)', fontSize: '12px' });

    const restartBtn = el('button', 'btn btn-sm btn-primary', 'Restart Server', { type: 'button' });
    const refreshBtn = el('button', 'btn btn-sm', 'Refresh', { type: 'button' });
    const ctrlRow = el('div', 'topbar-left', null, null, { gap: '6px', flexWrap: 'wrap' });
    ctrlRow.append(restartBtn, refreshBtn);

    const oauthHost = el('div', 'posture-card view-stack', null, null, { display: isRemote ? '' : 'none', gap: '6px', minHeight: '0' });
    const logsHost = el('div', 'view-stack', null, null, { gap: '4px' });

    const renderOAuth = (st, authUrl) => {
      if (!isRemote) return;
      const connected = Boolean(st?.connected);
      const row = el('div', 'topbar-left', null, null, { gap: '6px', flexWrap: 'wrap' });
      const pill = el('span', `badge ${connected ? 'badge-openai' : 'badge-gold'} mono`, connected ? 'OAuth Connected' : 'OAuth Not Connected');
      const signBtn = el('button', 'btn btn-sm btn-primary', connected ? 'Reconnect OAuth' : 'Sign In (OAuth)', { type: 'button' });
      signBtn.addEventListener('click', async () => {
        signBtn.disabled = true;
        try {
          const res = await ctx.invokeIpc('mcp:startOAuth', { serverId });
          if (res?.authorizationUrl) {
            try {
              const pop = await ctx.invokeIpc('browser:popOut', { url: res.authorizationUrl });
              if (pop?.ok === false && typeof window !== 'undefined') window?.open?.(res.authorizationUrl, '_blank', 'noopener');
            } catch {
              if (typeof window !== 'undefined') window?.open?.(res.authorizationUrl, '_blank', 'noopener');
            }
          }
          ctx.showToast?.('OAuth authorization URL generated');
          renderOAuth(st, res?.authorizationUrl);
        } catch (err) {
          ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
        } finally { if (signBtn.isConnected !== false) signBtn.disabled = false; }
      });
      row.append(el('strong', null, 'OAuth 2.1'), pill, signBtn);
      if (connected) {
        const discBtn = el('button', 'btn btn-sm btn-danger', 'Disconnect OAuth', { type: 'button' });
        discBtn.addEventListener('click', async () => {
          discBtn.disabled = true;
          try {
            await ctx.invokeIpc('mcp:disconnectOAuth', { serverId });
            ctx.showToast?.(`Disconnected OAuth for ${serverId}`);
            await loadAll();
            await onChanged?.();
          } catch (err) {
            ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            if (discBtn.isConnected !== false) discBtn.disabled = false;
          }
        });
        row.append(discBtn);
      }
      const nodes = [row];
      if (st?.expiresAt || st?.scope) {
        nodes.push(el('div', 'mono muted', `scope=${st.scope || 'default'}${st.expiresAt ? ` · expires=${st.expiresAt}` : ''}`, null, { fontSize: '11px' }));
      }
      if (authUrl) nodes.push(el('div', 'mono secondary', `Authorize URL: ${authUrl}`, null, { fontSize: '11px', wordBreak: 'break-all' }));
      oauthHost.replaceChildren(...nodes);
    };

    const loadAll = async () => {
      try {
        const [diagRes, logRes, oauthRes] = await Promise.all([
          ctx.invokeIpc('mcp:getDiagnostics', { serverId }).catch(() => null),
          ctx.invokeIpc('mcp:getLogs', { serverId, limit: 100 }).catch(() => ({ logs: [] })),
          isRemote ? ctx.invokeIpc('mcp:getOAuthStatus', { serverId }).catch(() => null) : Promise.resolve(null),
        ]);
        const diag = (diagRes?.diagnostics || []).find((d) => d.serverId === serverId) || { status: 'stopped', logCount: 0 };
        const st = diag.status || 'stopped';
        healthPill.className = `badge ${HEALTH_BADGE[st] || ''} mono`;
        healthPill.textContent = st;
        metaBox.textContent = [
          diag.poolKey ? `pool=${diag.poolKey}` : '',
          diag.pid !== undefined ? `pid=${diag.pid}` : '',
          diag.sessionId ? `session=${diag.sessionId}` : '',
          diag.lastCheckedAt ? `checked=${diag.lastCheckedAt}` : '',
        ].filter(Boolean).join(' · ') || 'No active session';
        if (diag.lastError) { errBox.style.display = ''; errBox.textContent = `Last Error: ${diag.lastError}`; }
        else { errBox.style.display = 'none'; errBox.textContent = ''; }

        const logs = Array.isArray(logRes?.logs) ? logRes.logs : [];
        const logText = logs.length
          ? logs.map((l) => `[${l.timestamp || ''}] [${l.stream || 'stderr'}/${l.level || 'info'}] ${l.message || ''}`).join('\n')
          : 'No DLP-scrubbed stderr or protocol logs recorded yet.';
        logsHost.replaceChildren(el('span', 'field-label', `DLP-Scrubbed Logs (${logs.length})`), el('pre', 'mono', logText, null, PRE_CSS));
        if (isRemote) renderOAuth(oauthRes || { connected: false });
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    };

    restartBtn.addEventListener('click', async () => {
      restartBtn.disabled = true;
      try {
        await ctx.invokeIpc('mcp:restartServer', { serverId });
        ctx.showToast?.(`Restarted MCP server ${serverId}`);
        await loadAll();
        await onChanged?.();
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally { if (restartBtn.isConnected !== false) restartBtn.disabled = false; }
    });
    refreshBtn.addEventListener('click', () => { void loadAll(); });

    const closeBtn = el('button', 'btn btn-ghost', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);
    const actions = el('div', 'modal-actions');
    actions.append(closeBtn);
    stack.append(badges, metaBox, errBox, ctrlRow, oauthHost, logsHost, actions);
    body.append(stack);
    void loadAll();
  });
}
