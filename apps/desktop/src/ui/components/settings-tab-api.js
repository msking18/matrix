/** @fileoverview Settings tab for Scoped API Tokens, Webhooks, and Daemon Proxy / MCP endpoints. */
const SCOPES = [
  'workspaces:read', 'turns:read', 'turns:write', 'tasks:read', 'tasks:write',
  'swarms:read', 'swarms:write', 'mcp:invoke', 'provenance:read', 'finops:read',
  'automations:trigger', 'approvals:resolve', 'proxy:invoke',
];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

/** Renders the API, Tokens & Webhooks settings tab into `pane`. */
export async function renderApiTab(pane, draft, setField, ctx, uiState = {}) {
  pane.replaceChildren(el('div', 'muted', 'Loading Platform API settings...'));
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

  const root = el('div', 'view-stack', null, null, { gap: '14px' });

  // 1. Daemon Proxy & Endpoints Card
  const epCard = el('div', 'card', null, null, { padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' });
  epCard.append(el('h3', 'section-title', 'Platform API, MCP Server & Daemon Proxy'));
  const proxyRow = el('label', 'row-between', null, null, { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' });
  const proxyChk = el('input', '', null, { type: 'checkbox', checked: Boolean(draft?.daemonProxyEnabled) });
  proxyChk.addEventListener('change', () => setField(['daemonProxyEnabled'], proxyChk.checked));
  proxyRow.append(proxyChk, el('span', '', 'Enable Daemon-Hosted Metered LLM Proxy (/proxy/...)'));
  epCard.append(
    proxyRow,
    el('div', 'mono muted', `REST & OpenAPI: ${ep.openApiUrl || `${ep.baseUrl}/api/v1/openapi.json`}`, null, { fontSize: '11.5px' }),
    el('div', 'mono muted', `Matrix MCP Server: ${ep.mcpUrl} (or: matrix mcp-serve)`, null, { fontSize: '11.5px' }),
    el('div', 'mono muted', `Proxy Base URLs: OpenAI=${ep.proxyOpenAiUrl} | Anthropic=${ep.proxyAnthropicUrl || `${ep.baseUrl}/proxy`}`, null, { fontSize: '11.5px' }),
  );

  // 2. Scoped API Tokens Card
  const tokCard = el('div', 'card', null, null, { padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' });
  tokCard.append(el('h3', 'section-title', 'Scoped API Tokens (SHA-256)'));
  const tokBanner = el('div', 'badge badge-gold mono', uiState.tokBanner || '', null, { display: uiState.tokBanner ? 'block' : 'none', padding: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'text' });
  const tokForm = el('div', '', null, null, { display: 'flex', flexDirection: 'column', gap: '8px' });
  const tokName = el('input', 'input', null, { type: 'text', placeholder: 'Token name (e.g. cursor-proxy, ci-bot)' });
  const scopeBox = el('div', '', null, null, { display: 'flex', flexWrap: 'wrap', gap: '6px' });
  const selectedScopes = new Set(['workspaces:read']);
  for (const s of SCOPES) {
    const lbl = el('label', 'badge', null, null, { cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' });
    const chk = el('input', '', null, { type: 'checkbox', checked: selectedScopes.has(s) });
    chk.addEventListener('change', () => (chk.checked ? selectedScopes.add(s) : selectedScopes.delete(s)));
    lbl.append(chk, el('span', 'mono', s, null, { fontSize: '11px' }));
    scopeBox.append(lbl);
  }
  const mintBtn = el('button', 'btn btn-sm btn-primary', 'Mint Scoped Token', { type: 'button' }, { alignSelf: 'flex-start' });
  mintBtn.addEventListener('click', async () => {
    try {
      const res = await ctx.invokeIpc('apiTokens:create', { name: tokName.value.trim(), scopes: [...selectedScopes] });
      ctx?.showToast?.('Scoped API token created');
      await renderApiTab(pane, draft, setField, ctx, { ...uiState, tokBanner: `Copy token now (shown once): ${res.plaintextToken}` });
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  });
  tokForm.append(tokName, scopeBox, mintBtn);
  const tokList = el('div', '', null, null, { display: 'flex', flexDirection: 'column', gap: '6px' });
  for (const t of visibleTokens) {
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--border-subtle)', borderRadius: '6px' });
    row.append(el('span', 'mono', `${t.name} (${t.tokenPrefix}...) [${t.scopes.join(', ')}]${t.revokedAt ? ' · REVOKED' : ''}`, null, { fontSize: '11.5px', opacity: t.revokedAt ? '0.55' : '1' }));
    if (!t.revokedAt) {
      const revBtn = el('button', 'btn btn-sm', 'Revoke', { type: 'button' });
      revBtn.addEventListener('click', async () => {
        await ctx.invokeIpc('apiTokens:revoke', { tokenId: t.id });
        ctx?.showToast?.('Token revoked');
        await renderApiTab(pane, draft, setField, ctx, { ...uiState, tokBanner: '' });
      });
      row.append(revBtn);
    }
    tokList.append(row);
  }
  if (revokedTokens.length > 0) {
    const toggleRevBtn = el('button', 'btn btn-sm', uiState.showRevoked ? 'Hide revoked tokens' : `Show revoked (${revokedTokens.length})`, { type: 'button' }, { alignSelf: 'flex-start', opacity: '0.75' });
    toggleRevBtn.addEventListener('click', () => void renderApiTab(pane, draft, setField, ctx, { ...uiState, showRevoked: !uiState.showRevoked }));
    tokList.append(toggleRevBtn);
  }
  tokCard.append(tokBanner, tokForm, tokList);

  // 3. Webhooks Card
  const whCard = el('div', 'card', null, null, { padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' });
  whCard.append(el('h3', 'section-title', 'HMAC Webhooks'));
  const whBanner = el('div', 'badge badge-gold mono', uiState.whBanner || '', null, { display: uiState.whBanner ? 'block' : 'none', padding: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'text' });
  const whRow = el('div', '', null, null, { display: 'flex', gap: '8px', flexWrap: 'wrap' });
  const whName = el('input', 'input', null, { type: 'text', placeholder: 'Webhook name' });
  const whUrl = el('input', 'input', null, { type: 'text', placeholder: 'Outbound target URL (https://...)' });
  const whTopics = el('input', 'input', null, { type: 'text', value: 'task.*,swarm.*,approval.*', placeholder: 'Topics (comma-sep)' });
  const whBtn = el('button', 'btn btn-sm btn-primary', 'Add Outbound Webhook', { type: 'button' });
  whBtn.addEventListener('click', async () => {
    try {
      const res = await ctx.invokeIpc('webhooks:create', { name: whName.value.trim(), direction: 'outbound', targetUrl: whUrl.value.trim(), topics: whTopics.value.split(',').map((s) => s.trim()).filter(Boolean) });
      ctx?.showToast?.('Webhook created');
      await renderApiTab(pane, draft, setField, ctx, { ...uiState, whBanner: `HMAC Secret (shown once): ${res.plaintextSecret}` });
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  });
  whRow.append(whName, whUrl, whTopics, whBtn);
  const whList = el('div', '', null, null, { display: 'flex', flexDirection: 'column', gap: '6px' });
  for (const h of webhooks) {
    const row = el('div', '', null, null, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--border-subtle)', borderRadius: '6px' });
    row.append(el('span', 'mono', `${h.name} (${h.direction}) -> ${h.targetUrl || h.automationId} [${h.topics.join(', ')}]`, null, { fontSize: '11.5px' }));
    const delBtn = el('button', 'btn btn-sm', 'Delete', { type: 'button' });
    delBtn.addEventListener('click', async () => { await ctx.invokeIpc('webhooks:delete', { hookId: h.id }); await renderApiTab(pane, draft, setField, ctx); });
    row.append(delBtn);
    whList.append(row);
  }
  whCard.append(whBanner, whRow, whList);

  root.append(epCard, tokCard, whCard);
  pane.replaceChildren(root);
}
