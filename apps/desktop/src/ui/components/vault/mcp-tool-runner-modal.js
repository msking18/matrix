/** @fileoverview Interactive MCP Test Tool Runner modal with schema preview, safety confirmation, DLP output, and hash-drift re-approval. */
import { field, mkIn, mountModal } from '../modals/workspace-modals.js';

const DRIFT_RE = /rug-pull|hash[\s_-]*drift|schema.*(hash|mismatch|changed|drift)|pinned\s+hash/i;
const PRE_CSS = { margin: '0', padding: '10px', maxHeight: '190px', overflow: 'auto', fontSize: '11px', whiteSpace: 'pre-wrap', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' };

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};

function defaultForProp(def) {
  if (!def || typeof def !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(def, 'default')) return def.default;
  if (Array.isArray(def.enum) && def.enum.length) return def.enum[0];
  const t = Array.isArray(def.type) ? def.type[0] : def.type;
  return t === 'number' || t === 'integer' ? 0 : t === 'boolean' ? false : t === 'array' ? [] : t === 'object' ? {} : '';
}

/** Generates a prefilled JSON arguments skeleton from an MCP tool's JSON Schema. */
export function buildArgsSkeleton(schema) {
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const req = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const keys = Object.keys(props).sort((a, b) => Number(req.has(b)) - Number(req.has(a)));
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, defaultForProp(props[k])])), null, 2);
}

function formatToolOutput(res) {
  if (res == null) return '(no output)';
  if (typeof res === 'string') return res;
  if (typeof res.text === 'string' && res.text) return res.text;
  if (Array.isArray(res.content)) {
    const parts = res.content.map((b) => typeof b?.text === 'string' ? b.text : (b?.type === 'resource' && b.resource ? (b.resource.text || JSON.stringify(b.resource, null, 2)) : JSON.stringify(b, null, 2))).filter(Boolean);
    if (parts.length) return parts.join('\n\n');
  }
  return typeof res.output === 'string' ? res.output : JSON.stringify(res, null, 2);
}

function parseJsonArgs(raw) {
  let parsed;
  try { parsed = JSON.parse(String(raw || '').trim() || '{}'); } catch { throw new Error('Arguments must be valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Arguments must be a JSON object.');
  return parsed;
}

/** Opens the MCP Test Tool Runner modal for `server` and `tool`. */
export function openMcpToolRunnerModal(ctx, server, tool, onReapproved) {
  const schema = tool?.inputSchema || tool?.parametersSchema || { type: 'object', properties: {} };
  const ann = tool?.annotations || {};
  const needsConfirm = ann.destructiveHint === true || ann.readOnlyHint !== true;
  const serverId = server?.serverId || '', toolName = tool?.name || '';

  mountModal(`Test MCP Tool: ${serverId} / ${toolName}`, false, (body, close) => {
    const stack = el('div', 'view-stack', null, null, { gap: '10px' });
    const badges = el('div', 'wb-chip-row');
    badges.append(el('span', 'badge mono', serverId), el('strong', 'mono', toolName));
    if (ann.readOnlyHint === true) badges.append(el('span', 'badge badge-openai mono', 'read-only'));
    if (ann.destructiveHint === true) badges.append(el('span', 'badge badge-danger mono', 'destructive'));
    if (ann.idempotentHint === true) badges.append(el('span', 'badge badge-gemini mono', 'idempotent'));
    if (tool?.pinnedHash) badges.append(el('span', 'badge mono muted', `sha256:${String(tool.pinnedHash).slice(0, 10)}`));

    const desc = el('div', 'secondary', tool?.description || 'No tool description provided.');
    const schemaPre = el('pre', 'mono', JSON.stringify(schema, null, 2), null, PRE_CSS);
    const argsIn = el('textarea', 'textarea mono', null, { rows: 5, placeholder: '{}' });
    argsIn.value = buildArgsSkeleton(schema);

    const driftHost = el('div'), outHost = el('div');
    const runBtn = el('button', 'btn btn-primary', 'Run Tool ▶', { type: 'button', disabled: needsConfirm });
    const closeBtn = el('button', 'btn btn-ghost', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);

    let confirmCb = null;
    const cautionNodes = [];
    if (needsConfirm) {
      const msg = ann.destructiveHint === true
        ? 'Caution: This tool is marked destructive and may irreversibly mutate or delete state.'
        : 'Caution: This tool is not marked read-only and may modify external or workspace state.';
      const banner = el('div', 'posture-card', msg, null, { borderColor: 'var(--mx-danger)', background: 'var(--mx-tint-danger)', fontSize: '12px' });
      const row = el('label', 'toggle-row');
      confirmCb = mkIn('checkbox', null, { checked: false });
      confirmCb.addEventListener('change', () => { runBtn.disabled = !confirmCb.checked; });
      row.append(el('span', null, 'Confirm execution'), confirmCb);
      cautionNodes.push(banner, row);
    }

    const renderDrift = (message) => {
      const box = el('div', 'posture-card view-stack', null, null, { gap: '8px', borderColor: 'var(--mx-line-strong)', background: 'var(--mx-sel)' });
      const reBtn = el('button', 'btn btn-sm btn-primary', 'Re-Inspect & Re-Approve', { type: 'button' });
      reBtn.addEventListener('click', async () => {
        reBtn.disabled = true;
        try {
          await ctx.invokeIpc('mcp:inspectServer', { serverId, trustWorkspaceServer: true });
          if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; }
          driftHost.replaceChildren();
          ctx.showToast?.(`Re-inspected and re-approved ${serverId}`);
          await onReapproved?.();
        } catch (err) {
          ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
          if (reBtn.isConnected !== false) reBtn.disabled = false;
        }
      });
      box.append(el('strong', 'mono', 'Schema Hash Drift Detected'), el('div', 'secondary', message), reBtn);
      driftHost.replaceChildren(box);
    };

    const renderResult = (res, isErr) => {
      const box = el('div', 'view-stack', null, null, { gap: '6px' }), head = el('div', 'wb-chip-row');
      head.append(el('span', `badge ${isErr ? 'badge-danger' : 'badge-openai'} mono`, isErr ? 'Execution Error' : 'DLP-Scrubbed Output'));
      if (res?.dlpRedacted || res?.redactedCount) head.append(el('span', 'badge badge-gold mono', 'DLP Redacted'));
      box.append(head, el('pre', 'mono', formatToolOutput(res), null, PRE_CSS));
      outHost.replaceChildren(box);
    };

    runBtn.addEventListener('click', async () => {
      if (needsConfirm && !confirmCb?.checked) return;
      driftHost.replaceChildren();
      let parsedArgs;
      try { parsedArgs = parseJsonArgs(argsIn.value); } catch (err) { ctx.showToast?.(err.message, 'error'); return; }
      runBtn.disabled = true;
      try {
        const res = await ctx.invokeIpc('mcp:callTool', { serverId, toolName, arguments: parsedArgs });
        if (res && (res.hashDrift === true || res.code === 'HASH_DRIFT' || (res.ok === false && DRIFT_RE.test(String(res.error || ''))))) {
          renderDrift(String(res.error || 'Tool schema hash changed since pinning.'));
        } else renderResult(res, Boolean(res?.isError || res?.ok === false));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (DRIFT_RE.test(msg)) renderDrift(msg); else renderResult(msg, true);
      } finally {
        if (runBtn.isConnected !== false) runBtn.disabled = needsConfirm ? !confirmCb?.checked : false;
      }
    });

    const actions = el('div', 'modal-actions');
    actions.append(closeBtn, runBtn);
    stack.append(badges, desc, field('Input Schema (JSON)', schemaPre), field('Arguments (JSON)', argsIn), ...cautionNodes, driftHost, outHost, actions);
    body.append(stack);
  });
}
