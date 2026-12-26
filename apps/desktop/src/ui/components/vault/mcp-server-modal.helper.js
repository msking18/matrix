/** @fileoverview Add/Edit MCP Server modal with approvalPolicy, perWorkspace, OAuth 2.1, and Vault ref hints. */
import { field, mkIn, modalActions, mountModal, runSubmit } from '../modals/workspace-modals.js';

const SERVER_ID_RE = /^[a-zA-Z0-9._/-]{2,80}$/;

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkSel = (opts, val) => {
  const s = el('select', 'select');
  for (const [v, l] of opts) s.appendChild(el('option', null, l, { value: v }));
  if (val !== undefined) s.value = val;
  return s;
};
const splitTokens = (raw) => String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

function parseEnvInput(raw) {
  const tokens = String(raw || '').split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
  const envKeys = [], env = {};
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq > 0) {
      const k = tok.slice(0, eq).trim(), v = tok.slice(eq + 1).trim();
      if (k) { envKeys.push(k); env[k] = v; }
    } else {
      for (const k of splitTokens(tok)) envKeys.push(k);
    }
  }
  return { envKeys, ...(Object.keys(env).length ? { env } : {}) };
}

function parseHeadersJson(raw) {
  const t = raw.trim();
  if (!t) return undefined;
  let obj;
  try { obj = JSON.parse(t); } catch { throw new Error('Headers must be a valid JSON object.'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Headers must be a JSON object.');
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, String(v ?? '')]));
}

function parseManualTools(raw) {
  const t = raw.trim();
  if (!t) return undefined;
  if (!t.startsWith('[')) return t.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean).map((name) => ({ name, description: name }));
  let arr; try { arr = JSON.parse(t); } catch { throw new Error('Manual tools must be a valid JSON array.'); }
  if (!Array.isArray(arr)) throw new Error('Manual tools JSON must be an array.');
  return arr.filter((x) => x && String(x.name || '').trim()).map((x) => {
    const schema = (x.inputSchema && typeof x.inputSchema === 'object') ? x.inputSchema : (x.parametersSchema && typeof x.parametersSchema === 'object' ? x.parametersSchema : null);
    return { name: String(x.name).trim(), description: String(x.description || x.name).trim(), ...(schema ? { parametersSchema: schema } : {}) };
  });
}

/** Opens the Add / Edit MCP Server modal inside `#modal-root`. */
export function openMcpServerModal(ctx, existingServer, onSaved) {
  const isEdit = Boolean(existingServer);
  mountModal(isEdit ? `Edit MCP Server: ${existingServer.serverId}` : 'Add MCP Server', false, (body, close) => {
    const form = el('form', 'view-stack');
    const scopeSel = mkSel([['workspace', 'Workspace (.matrix/mcp.json)'], ['global', 'Global (~/.matrix/mcp.json)']], existingServer?.scope === 'global' ? 'global' : 'workspace');
    if (!ctx?.state?.workspaceDir) { scopeSel.value = 'global'; const o = scopeSel.querySelector('option[value="workspace"]'); if (o) o.disabled = true; }
    const idIn = mkIn('text', 'input mono', { value: existingServer?.serverId || '', disabled: isEdit, required: true, placeholder: 'e.g. StitchMCP or github/custom', pattern: '^[a-zA-Z0-9._/-]{2,80}$' });
    const transportSel = mkSel([['stdio', 'stdio (Local Command)'], ['sse', 'sse (HTTP SSE)'], ['streamable-http', 'streamable-http (HTTP)']], existingServer?.transport || 'stdio');
    const modeSel = mkSel([['lazy', 'lazy (On-Demand)'], ['eager', 'eager (Always Loaded)']], existingServer?.mode || 'lazy');
    const approvalSel = mkSel([['ask-all', 'ask-all (Ask Every Call · Default)'], ['auto-read-only', 'auto-read-only (Auto-Approve Read-Only)'], ['allow-all', 'allow-all (Allow Non-Drifted)']], existingServer?.approvalPolicy || 'ask-all');

    const [enabledRow, enabledCb] = [el('label', 'toggle-row'), mkIn('checkbox', null, { checked: existingServer?.enabled !== false })];
    enabledRow.append(el('span', null, 'Server Enabled'), enabledCb);
    const [perWsRow, perWsCb] = [el('label', 'toggle-row'), mkIn('checkbox', null, { checked: Boolean(existingServer?.perWorkspace) })];
    perWsRow.append(el('span', null, 'Isolate Pool Per Workspace (perWorkspace, global servers)'), perWsCb);
    const syncScope = () => { const isGlob = scopeSel.value === 'global'; perWsCb.disabled = !isGlob; perWsRow.style.display = isGlob ? '' : 'none'; };
    scopeSel.addEventListener('change', syncScope); syncScope();

    const [cmdIn, argsIn, envIn] = [
      mkIn('text', 'input mono', { value: existingServer?.command || '', placeholder: 'e.g. npx or node' }),
      mkIn('text', 'input mono', { value: (existingServer?.args || []).join(' '), placeholder: '-y @modelcontextprotocol/server-filesystem' }),
      mkIn('text', 'input mono', { value: (existingServer?.envKeys || []).join(', '), placeholder: 'GITHUB_TOKEN=${vault:GITHUB_TOKEN}' }),
    ];
    const [urlIn, headersIn] = [mkIn('url', 'input mono', { value: existingServer?.url || '', placeholder: 'https://mcp.example.com/mcp' }), el('textarea', 'textarea mono', null, { rows: 2, placeholder: '{"Authorization": "Bearer ${vault:API_TOKEN}"}' })];
    const [authUrlIn, tokenUrlIn, clientIdIn, scopesIn] = [
      mkIn('url', 'input mono', { value: existingServer?.oauth?.authorizationUrl || '', placeholder: 'https://auth.example.com/authorize' }),
      mkIn('url', 'input mono', { value: existingServer?.oauth?.tokenUrl || '', placeholder: 'https://auth.example.com/token' }),
      mkIn('text', 'input mono', { value: existingServer?.oauth?.clientId || '', placeholder: 'matrix-desktop' }),
      mkIn('text', 'input mono', { value: (existingServer?.oauth?.scopes || []).join(' '), placeholder: 'read write' }),
    ];
    const vaultHint = el('div', 'mono muted', 'Tip: Reference Vault secrets as ${vault:KEY_NAME} in env/headers; plaintext secrets are blocked.', null, { fontSize: '11px' });
    const oauthGrid = el('div', 'form-grid');
    oauthGrid.append(field('OAuth Authorization URL', authUrlIn), field('OAuth Token URL', tokenUrlIn), field('OAuth Client ID', clientIdIn), field('OAuth Scopes', scopesIn));

    const [stdioBox, httpBox] = [el('div', 'view-stack', null, null, { minHeight: '0' }), el('div', 'view-stack', null, null, { minHeight: '0' })];
    stdioBox.append(field('Command', cmdIn), field('Args (comma/space separated)', argsIn), field('Env Keys or KEY=${vault:KEY_NAME}', envIn));
    httpBox.append(field('Endpoint URL', urlIn), field('Headers JSON (optional)', headersIn), oauthGrid);
    const syncTransport = () => { const stdio = transportSel.value === 'stdio'; stdioBox.style.display = stdio ? '' : 'none'; httpBox.style.display = stdio ? 'none' : ''; };
    transportSel.addEventListener('change', syncTransport); syncTransport();

    const prefillSrc = existingServer?.manualTools?.length ? existingServer.manualTools : (existingServer?.tools?.length ? existingServer.tools : existingServer?.pinnedTools);
    const [toolsIn, topGrid] = [el('textarea', 'textarea mono', null, { rows: 3, placeholder: '[{"name":"read_doc","description":"Read document"}] or tool_a, tool_b' }), el('div', 'form-grid')];
    if (isEdit && prefillSrc?.length) toolsIn.value = JSON.stringify(prefillSrc.map((t) => ({ name: t.name, description: t.description || t.name, ...(t.inputSchema || t.parametersSchema ? { parametersSchema: t.inputSchema || t.parametersSchema } : {}) })), null, 2);
    topGrid.append(field('Scope', scopeSel), field('Server ID', idIn), field('Transport', transportSel), field('Pinning Mode', modeSel), field('Approval Policy', approvalSel));

    const { actions, submitBtn } = modalActions('Save Server', close);
    const probeBtn = el('button', 'btn', 'Save & Test Probe', { type: 'button' });
    actions.insertBefore(probeBtn, submitBtn);

    const submitMcp = (withProbe) => {
      if (withProbe) probeBtn.disabled = true;
      void runSubmit(ctx, submitBtn, async () => {
        try {
          const serverId = isEdit ? existingServer.serverId : idIn.value.trim();
          if (!isEdit && !SERVER_ID_RE.test(serverId)) throw new Error('Server ID must match ^[a-zA-Z0-9._/-]{2,80}$.');
          const transport = transportSel.value;
          const payload = {
            scope: scopeSel.value, serverId, transport, mode: modeSel.value,
            enabled: enabledCb.checked, approvalPolicy: approvalSel.value,
            ...(scopeSel.value === 'global' ? { perWorkspace: Boolean(perWsCb.checked) } : {}),
          };
          if (transport === 'stdio') {
            Object.assign(payload, { command: cmdIn.value.trim(), args: splitTokens(argsIn.value), ...parseEnvInput(envIn.value) });
          } else {
            payload.url = urlIn.value.trim();
            const h = parseHeadersJson(headersIn.value); if (h) payload.headers = h;
            const oauth = {
              ...(authUrlIn.value.trim() ? { authorizationUrl: authUrlIn.value.trim() } : {}),
              ...(tokenUrlIn.value.trim() ? { tokenUrl: tokenUrlIn.value.trim() } : {}),
              ...(clientIdIn.value.trim() ? { clientId: clientIdIn.value.trim() } : {}),
              ...(splitTokens(scopesIn.value).length ? { scopes: splitTokens(scopesIn.value) } : {}),
            };
            if (Object.keys(oauth).length) payload.oauth = oauth;
          }
          const manualTools = parseManualTools(toolsIn.value);
          if (manualTools !== undefined) payload.manualTools = manualTools;
          await ctx.invokeIpc('mcp:upsertServer', payload);
          if (withProbe) {
            const p = await ctx.invokeIpc('mcp:probeTools', { serverId, scope: payload.scope });
            ctx.showToast?.(`Saved ${serverId} (${p.source}): ${p.pinnedTools?.length || 0} tools pinned${p.error ? ` · ${p.error}` : ''}`, p.ok || p.pinnedTools?.length ? 'info' : 'error');
          } else ctx.showToast?.(`Saved MCP server ${serverId} (${payload.scope})`);
          await onSaved?.(); close();
        } finally { if (probeBtn.isConnected) probeBtn.disabled = false; }
      });
    };
    probeBtn.addEventListener('click', () => submitMcp(true));
    form.addEventListener('submit', (ev) => { ev.preventDefault(); submitMcp(false); });
    form.append(topGrid, enabledRow, perWsRow, stdioBox, httpBox, vaultHint, field('Manual Tool Definitions (optional)', toolsIn), actions);
    body.append(form);
  });
}
