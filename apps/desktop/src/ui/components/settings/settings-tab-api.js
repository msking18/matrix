/** @fileoverview Settings tab for Scoped API Tokens, Webhooks, and Daemon Proxy / MCP endpoints. */
import { h } from '../core/dom.js';
import { mxButton, mxSwitch } from '../core/mx-primitives.js';

const SCOPES = [
  'workspaces:read', 'turns:read', 'turns:write', 'tasks:read', 'tasks:write',
  'swarms:read', 'swarms:write', 'mcp:invoke', 'provenance:read', 'finops:read',
  'automations:trigger', 'approvals:resolve', 'proxy:invoke',
];

/** Renders the API, Tokens & Webhooks settings tab into `pane`. */
export async function renderApiTab(pane, draft, setField, ctx, uiState = {}) {
  pane.replaceChildren(h('div', { className: 'mx-small' }, 'Loading Platform API settings...'));
  const [tokRes, whRes, epRes] = await Promise.allSettled([
    ctx.invokeIpc('apiTokens:list'),
    ctx.invokeIpc('webhooks:list'),
    ctx.invokeIpc('api:getEndpoints'),
  ]);
  const tokens = tokRes.status === 'fulfilled' ? tokRes.value?.tokens || [] : [];
  const activeTokens = tokens.filter((t) => !t.revokedAt);
  const revokedTokens = tokens.filter((t) => Boolean(t.revokedAt));
  const visibleTokens = uiState.showRevoked ? tokens : activeTokens;
  const webhooks = whRes.status === 'fulfilled' ? whRes.value?.webhooks || [] : [];
  const ep = epRes.status === 'fulfilled' ? epRes.value : { baseUrl: 'http://127.0.0.1:4173', mcpUrl: 'http://127.0.0.1:4173/api/v1/mcp', proxyOpenAiUrl: 'http://127.0.0.1:4173/proxy/v1' };

  const epCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Platform API, MCP Server & Daemon Proxy'),
    mxSwitch({
      label: 'Enable Daemon-Hosted Metered LLM Proxy (/proxy/...)',
      checked: Boolean(draft?.daemonProxyEnabled),
      onChange: (v) => setField(['daemonProxyEnabled'], v),
    }),
    h('div', { className: 'mx-meta-line' }, `REST & OpenAPI: ${ep.openApiUrl || `${ep.baseUrl}/api/v1/openapi.json`}`),
    h('div', { className: 'mx-meta-line' }, `Matrix MCP Server: ${ep.mcpUrl} (or: matrix mcp-serve)`),
    h('div', { className: 'mx-meta-line' }, `Proxy Base URLs: OpenAI=${ep.proxyOpenAiUrl} | Anthropic=${ep.proxyAnthropicUrl || `${ep.baseUrl}/proxy`}`),
  );

  const tokName = h('input', { className: 'mx-input', type: 'text', placeholder: 'Token name (e.g. cursor-proxy, ci-bot)' });
  const selectedScopes = new Set(['workspaces:read']);
  const scopeBox = h('div', { className: 'mx-scope-chips' },
    SCOPES.map((s) => {
      const chk = h('input', {
        type: 'checkbox',
        checked: selectedScopes.has(s),
        onChange: () => (chk.checked ? selectedScopes.add(s) : selectedScopes.delete(s)),
      });
      return h('label', { className: 'mx-scope-chip' }, chk, s);
    }),
  );

  const tokCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Scoped API Tokens (SHA-256)'),
    uiState.tokBanner ? h('div', { className: 'mx-token-banner' }, uiState.tokBanner) : null,
    tokName,
    scopeBox,
    h('div', { className: 'mx-inline-actions' },
      mxButton({
        label: 'Mint Scoped Token',
        variant: 'primary',
        size: 'sm',
        onClick: async () => {
          try {
            const res = await ctx.invokeIpc('apiTokens:create', { name: tokName.value.trim(), scopes: [...selectedScopes] });
            ctx?.showToast?.('Scoped API token created');
            await renderApiTab(pane, draft, setField, ctx, { ...uiState, tokBanner: `Copy token now (shown once): ${res.plaintextToken}` });
          } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
        },
      }),
      revokedTokens.length > 0 ? mxButton({
        label: uiState.showRevoked ? 'Hide revoked tokens' : `Show revoked (${revokedTokens.length})`,
        size: 'sm',
        variant: 'ghost',
        onClick: () => { void renderApiTab(pane, draft, setField, ctx, { ...uiState, showRevoked: !uiState.showRevoked }); },
      }) : null,
    ),
    visibleTokens.map((t) => h('div', { className: 'mx-list-row' },
      h('span', { className: 'mx-meta-line' }, `${t.name} (${t.tokenPrefix}...) [${t.scopes.join(', ')}]${t.revokedAt ? ' · REVOKED' : ''}`),
      !t.revokedAt ? mxButton({
        label: 'Revoke',
        size: 'sm',
        onClick: async () => {
          await ctx.invokeIpc('apiTokens:revoke', { tokenId: t.id });
          ctx?.showToast?.('Token revoked');
          await renderApiTab(pane, draft, setField, ctx, { ...uiState, tokBanner: '' });
        },
      }) : null,
    )),
  );

  const whName = h('input', { className: 'mx-input', type: 'text', placeholder: 'Webhook name' });
  const whUrl = h('input', { className: 'mx-input', type: 'text', placeholder: 'Outbound target URL (https://...)' });
  const whTopics = h('input', { className: 'mx-input mx-mono', type: 'text', value: 'task.*,swarm.*,approval.*', placeholder: 'Topics (comma-sep)' });
  const whCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'HMAC Webhooks'),
    uiState.whBanner ? h('div', { className: 'mx-token-banner' }, uiState.whBanner) : null,
    h('div', { className: 'mx-form-grid' }, whName, whUrl, whTopics),
    h('div', { className: 'mx-inline-actions' },
      mxButton({
        label: 'Add Outbound Webhook',
        variant: 'primary',
        size: 'sm',
        onClick: async () => {
          try {
            const res = await ctx.invokeIpc('webhooks:create', { name: whName.value.trim(), direction: 'outbound', targetUrl: whUrl.value.trim(), topics: whTopics.value.split(',').map((s) => s.trim()).filter(Boolean) });
            ctx?.showToast?.('Webhook created');
            await renderApiTab(pane, draft, setField, ctx, { ...uiState, whBanner: `HMAC Secret (shown once): ${res.plaintextSecret}` });
          } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
        },
      }),
    ),
    webhooks.map((wh) => h('div', { className: 'mx-list-row' },
      h('span', { className: 'mx-meta-line' }, `${wh.name} (${wh.direction}) -> ${wh.targetUrl || wh.automationId} [${wh.topics.join(', ')}]`),
      mxButton({
        label: 'Delete',
        size: 'sm',
        variant: 'danger',
        onClick: async () => { await ctx.invokeIpc('webhooks:delete', { hookId: wh.id }); await renderApiTab(pane, draft, setField, ctx, uiState); },
      }),
    )),
  );

  pane.replaceChildren(epCard, tokCard, whCard);
}
