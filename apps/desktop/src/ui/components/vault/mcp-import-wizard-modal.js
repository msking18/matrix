/** @fileoverview Explicit Multi-Host & Raw-JSON MCP Import Wizard modal with Vault secret sealing. */
import { field, mkIn, modalActions, mountModal, runSubmit } from '../modals/workspace-modals.js';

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

/** Opens the MCP Import Wizard modal inside `#modal-root`. */
export function openMcpImportWizardModal(ctx, onImported) {
  mountModal('Import MCP Servers', false, (body, close) => {
    const stack = el('div', 'view-stack', null, null, { gap: '10px' });
    const [tabs, scanTabBtn, jsonTabBtn] = [
      el('div', 'subtab-bar'),
      el('button', 'subtab-btn is-active', 'Scan Local Hosts', { type: 'button' }),
      el('button', 'subtab-btn', 'Paste JSON', { type: 'button' }),
    ];
    tabs.append(scanTabBtn, jsonTabBtn);

    const scanPane = el('div', 'view-stack', null, null, { gap: '8px' });
    const rescanBtn = el('button', 'btn btn-sm', 'Scan Host Configs', { type: 'button' });
    scanPane.append(
      el('div', 'secondary', 'Scans Antigravity, Claude Desktop/Code, Cursor, VS Code, and Codex configs without auto-merging.', null, { fontSize: '12px' }),
      rescanBtn,
    );

    const jsonPane = el('div', 'view-stack', null, null, { display: 'none', gap: '8px' });
    const jsonIn = el('textarea', 'textarea mono', null, { rows: 5, placeholder: '{"mcpServers":{"github":{"command":"npx","args":["-y","@mcp/github"]}}}' });
    const parseBtn = el('button', 'btn btn-sm', 'Parse JSON', { type: 'button' });
    jsonPane.append(field('Paste mcpServers or VS Code servers JSON', jsonIn), parseBtn);

    const scopeSel = mkSel([['global', 'Global (~/.matrix/mcp.json)'], ['workspace', 'Workspace (.matrix/mcp.json)']], 'global');
    if (!ctx?.state?.workspaceDir) {
      const wsOpt = scopeSel.querySelector('option[value="workspace"]');
      if (wsOpt) wsOpt.disabled = true;
    }
    const migrateRow = el('label', 'toggle-row');
    const migrateCb = mkIn('checkbox', null, { checked: true });
    migrateRow.append(el('span', null, 'Migrate inline secrets into Vault (${vault:KEY})'), migrateCb);

    const listHost = el('div', null, null, null, { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '260px', overflowY: 'auto', paddingRight: '2px' });
    const countBadge = el('span', 'badge badge-gold mono', '0 selected');
    const selBar = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', justifyContent: 'space-between' });
    const selBtns = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px' });
    const selAllBtn = el('button', 'btn btn-sm btn-ghost', 'Select All', { type: 'button' });
    const selNoneBtn = el('button', 'btn btn-sm btn-ghost', 'Deselect All', { type: 'button' });
    selBtns.append(selAllBtn, selNoneBtn);
    selBar.append(el('span', 'muted', 'Select servers to import:', null, { fontSize: '12px' }), selBtns);
    let candidates = [];
    const selectedKeys = new Set();
    const keyOf = (c, i) => `${c.source || 'raw'}:${c.serverId}:${i}`;

    const syncCount = () => {
      const count = candidates.filter((c, i) => selectedKeys.has(keyOf(c, i))).length;
      countBadge.textContent = `${count} selected`;
    };

    const renderCandidates = () => {
      if (!candidates.length) {
        listHost.replaceChildren(el('div', 'empty-state', 'No MCP import candidates found yet.'));
        syncCount();
        return;
      }
      const rows = candidates.map((c, i) => {
        const k = keyOf(c, i), card = el('label', 'posture-card', null, null, { display: 'flex', flexDirection: 'column', gap: '4px', padding: '8px 10px', flexShrink: '0', cursor: 'pointer' });
        const top = el('div', null, null, null, { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' });
        const cb = mkIn('checkbox', null, { checked: selectedKeys.has(k) });
        if (cb.style) Object.assign(cb.style, { width: '15px', height: '15px', accentColor: 'var(--mx-ink-1)', flexShrink: '0', cursor: 'pointer' });
        cb.addEventListener('change', () => { if (cb.checked) selectedKeys.add(k); else selectedKeys.delete(k); syncCount(); });
        const srcText = c.alsoFoundIn?.length ? `${c.source} (+${c.alsoFoundIn.join(', ')})` : c.source;
        top.append(cb, el('strong', 'mono', c.serverId), el('span', 'badge badge-gemini mono', srcText), el('span', 'badge mono', c.transport));
        if (c.alreadyConfigured) top.append(el('span', 'badge badge-gold mono', 'Already Configured'));
        if (c.hasInlineSecrets) top.append(el('span', 'badge badge-danger mono', `Secrets: ${(c.inlineSecretKeys || []).join(', ')}`));
        const summary = c.transport === 'stdio' ? `${c.command || ''} ${(c.args || []).join(' ')}`.trim() : (c.url || '');
        card.append(top);
        if (summary) card.append(el('div', 'mono muted', summary, null, { fontSize: '11px', wordBreak: 'break-all' }));
        return card;
      });
      listHost.replaceChildren(...rows);
      syncCount();
    };

    const setCandidates = (next) => {
      candidates = Array.isArray(next) ? next : [];
      selectedKeys.clear();
      candidates.forEach((c, i) => { if (c.selected !== false) selectedKeys.add(keyOf(c, i)); });
      renderCandidates();
    };

    const runScan = async () => {
      rescanBtn.disabled = true;
      try {
        const res = await ctx.invokeIpc('mcp:scanImportSources', { includeDisabled: true });
        setCandidates(res?.candidates || []);
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally { if (rescanBtn.isConnected !== false) rescanBtn.disabled = false; }
    };

    parseBtn.addEventListener('click', async () => {
      parseBtn.disabled = true;
      try {
        const res = await ctx.invokeIpc('mcp:parseImportJson', { rawJson: jsonIn.value });
        setCandidates(res?.candidates || []);
        ctx.showToast?.(`Parsed ${res?.candidates?.length || 0} MCP server(s)`);
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally { if (parseBtn.isConnected !== false) parseBtn.disabled = false; }
    });
    rescanBtn.addEventListener('click', () => { void runScan(); });
    selAllBtn.addEventListener('click', () => { candidates.forEach((c, i) => selectedKeys.add(keyOf(c, i))); renderCandidates(); });
    selNoneBtn.addEventListener('click', () => { selectedKeys.clear(); renderCandidates(); });

    const setTab = (mode) => {
      scanTabBtn.classList.toggle('is-active', mode === 'scan');
      jsonTabBtn.classList.toggle('is-active', mode === 'json');
      scanPane.style.display = mode === 'scan' ? '' : 'none';
      jsonPane.style.display = mode === 'json' ? '' : 'none';
    };
    scanTabBtn.addEventListener('click', () => setTab('scan'));
    jsonTabBtn.addEventListener('click', () => setTab('json'));

    const form = el('form', 'view-stack', null, null, { gap: '10px' });
    const { actions, submitBtn } = modalActions('Import Selected', close);
    actions.insertBefore(countBadge, actions.firstChild);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const chosen = candidates.filter((c, i) => selectedKeys.has(keyOf(c, i)));
      if (!chosen.length) { ctx.showToast?.('Select at least one MCP server to import.', 'error'); return; }
      void runSubmit(ctx, submitBtn, async () => {
        const selectedIds = chosen.map((c) => c.serverId);
        const res = await ctx.invokeIpc('mcp:importServers', {
          scope: scopeSel.value, candidates: chosen, selectedIds, migrateSecrets: Boolean(migrateCb.checked),
        });
        ctx.showToast?.(`Imported ${res?.importedIds?.length || 0} MCP server(s) to ${scopeSel.value}`);
        await onImported?.();
        close();
      });
    });

    const optGrid = el('div', 'form-grid');
    optGrid.append(field('Target Scope', scopeSel), migrateRow);
    stack.append(tabs, scanPane, jsonPane, optGrid, selBar, listHost, actions);
    form.append(stack);
    body.append(form);
    void runScan();
  });
}
