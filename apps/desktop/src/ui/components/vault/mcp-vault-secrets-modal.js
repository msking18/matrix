/** @fileoverview Named Vault Secrets CRUD, workspace MCP trust, and per-workspace Vault allowlist modal. */
import { field, mkIn, mountModal, runSubmit } from '../modals/workspace-modals.js';

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};

/** Opens the Vault Secrets & Workspace Trust management modal inside `#modal-root`. */
export function openMcpVaultSecretsModal(ctx, onUpdated) {
  const hasWs = Boolean(ctx?.state?.workspaceDir);
  mountModal('MCP Vault Secrets & Workspace Trust', false, (body, close) => {
    const col = (gap = '10px', extra) => el('div', null, null, null, { display: 'flex', flexDirection: 'column', gap, ...extra });
    const stack = col('12px');
    const keyIn = mkIn('text', 'input mono', { placeholder: 'GITHUB_TOKEN', required: true });
    const valIn = mkIn('password', 'input mono', { placeholder: 'Paste secret value (write-only)...', required: true });
    const saveSecretBtn = el('button', 'btn btn-sm btn-primary', 'Save Vault Secret', { type: 'submit' });
    const secretForm = el('form', null, null, null, { display: 'flex', flexDirection: 'column', gap: '8px' });
    const secretGrid = el('div', 'form-grid');
    secretGrid.append(field('Secret Key Name', keyIn), field('Secret Value (Write-Only)', valIn));
    secretForm.append(
      secretGrid,
      el('div', 'mono muted', 'Reference stored secrets in MCP env/headers as ${vault:KEY_NAME}. Plaintext is never readable.', null, { fontSize: '11px' }),
      saveSecretBtn,
    );

    const secretsHost = col('6px', { maxHeight: '190px', overflowY: 'auto', paddingRight: '2px' });
    const trustCb = mkIn('checkbox', null, { checked: false, disabled: !hasWs });
    const trustRow = el('label', 'toggle-row', null, null, { flexShrink: '0' });
    trustRow.append(el('span', null, hasWs ? 'Trust active workspace for .matrix/mcp.json & Vault secrets' : 'Open a workspace to configure workspace trust & allowlist'), trustCb);
    const allowHost = col('4px', { maxHeight: '150px', overflowY: 'auto', paddingRight: '2px' });
    const saveAllowBtn = el('button', 'btn btn-sm btn-primary', 'Save Allowlist', { type: 'button', disabled: !hasWs });

    let secrets = [];
    let trustState = { workspaceDir: '', trusted: false, allowlist: [] };
    const allowSet = new Set();

    const paintLists = () => {
      if (!secrets.length) {
        secretsHost.replaceChildren(el('div', 'muted', 'No named Vault secrets stored yet.'));
      } else {
        secretsHost.replaceChildren(...secrets.map((s) => {
          const row = el('div', 'posture-card', null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', padding: '8px 10px', flexShrink: '0' });
          const left = el('div', null, null, null, { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', minWidth: '0', flex: '1 1 220px' });
          left.append(el('strong', 'mono', s.keyName, null, { wordBreak: 'break-all' }), el('span', 'badge mono', s.hint || 'sealed'), el('span', 'badge badge-gold mono', `\${vault:${s.keyName}}`, null, { wordBreak: 'break-all' }));
          const delBtn = el('button', 'btn btn-sm btn-danger', 'Delete', { type: 'button' }, { flexShrink: '0' });
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            try {
              await ctx.invokeIpc('vault:deleteSecret', { keyName: s.keyName });
              ctx.showToast?.(`Deleted Vault secret ${s.keyName}`);
              await loadAll();
              await onUpdated?.();
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
              if (delBtn.isConnected !== false) delBtn.disabled = false;
            }
          });
          row.append(left, delBtn);
          return row;
        }));
      }

      if (!hasWs) {
        allowHost.replaceChildren(el('div', 'muted', 'No active workspace selected.'));
      } else if (!secrets.length) {
        allowHost.replaceChildren(el('div', 'muted', 'Create a Vault secret above to grant workspace access.'));
      } else {
        allowHost.replaceChildren(...secrets.map((s) => {
          const lbl = el('label', 'toggle-row', null, null, { flexShrink: '0' });
          const cb = mkIn('checkbox', null, { checked: allowSet.has(s.keyName) });
          cb.addEventListener('change', () => { if (cb.checked) allowSet.add(s.keyName); else allowSet.delete(s.keyName); });
          lbl.append(el('span', 'mono', s.keyName), cb);
          return lbl;
        }));
      }
    };

    const loadAll = async () => {
      try {
        const [secRes, trRes] = await Promise.all([
          ctx.invokeIpc('vault:listSecrets'),
          hasWs ? ctx.invokeIpc('workspace:getTrust') : Promise.resolve(null),
        ]);
        secrets = Array.isArray(secRes?.secrets) ? secRes.secrets : [];
        if (trRes && typeof trRes.trusted === 'boolean') {
          trustState = trRes;
          trustCb.checked = Boolean(trRes.trusted);
          allowSet.clear();
          for (const k of trRes.allowlist || []) allowSet.add(k);
        }
        paintLists();
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      }
    };

    secretForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const [keyName, plaintext] = [keyIn.value.trim(), valIn.value];
      if (!keyName || !plaintext) return;
      void runSubmit(ctx, saveSecretBtn, async () => {
        await ctx.invokeIpc('vault:setSecret', { keyName, plaintext });
        valIn.value = '';
        keyIn.value = '';
        ctx.showToast?.(`Saved Vault secret ${keyName}`);
        saveSecretBtn.disabled = false;
        await loadAll();
        await onUpdated?.();
      });
    });

    trustCb.addEventListener('change', async () => {
      if (!hasWs) return;
      trustCb.disabled = true;
      try {
        trustState = await ctx.invokeIpc('workspace:setTrust', { trusted: Boolean(trustCb.checked) });
        ctx.showToast?.(`Workspace ${trustState?.trusted ? 'trusted' : 'untrusted'} for MCP`);
        await onUpdated?.();
      } catch (err) {
        trustCb.checked = !trustCb.checked;
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally { if (trustCb.isConnected !== false) trustCb.disabled = false; }
    });

    saveAllowBtn.addEventListener('click', async () => {
      if (!hasWs) return;
      saveAllowBtn.disabled = true;
      try {
        trustState = await ctx.invokeIpc('workspace:setVaultAllowlist', { keyNames: [...allowSet] });
        ctx.showToast?.(`Updated workspace Vault allowlist (${allowSet.size} keys)`);
        await onUpdated?.();
      } catch (err) {
        ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally { if (saveAllowBtn.isConnected !== false) saveAllowBtn.disabled = false; }
    });

    const closeBtn = el('button', 'btn btn-ghost', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);
    const actions = el('div', 'modal-actions');
    actions.append(closeBtn);

    const trustSection = el('div', 'posture-card', null, null, { display: 'flex', flexDirection: 'column', gap: '8px', flexShrink: '0' });
    trustSection.append(el('strong', null, 'Workspace Trust & Vault Key Allowlist'), trustRow, allowHost, saveAllowBtn);
    stack.append(secretForm, field('Stored Vault Secrets', secretsHost), trustSection, actions);
    body.append(stack);
    void loadAll();
  });
}
