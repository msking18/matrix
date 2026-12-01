/**
 * @fileoverview Inline tool-approval confirmation card rendered in the Node Harness
 * when a workspace capability is set to `ask`.
 */

const CAP_LABELS = {
  fileRead: 'FILE READ',
  fileWrite: 'FILE WRITE',
  terminalExec: 'TERMINAL',
  codeExec: 'CODE / MCP',
  subAgentSpawn: 'SUB-AGENT',
};

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Builds an inline approval card for `TOOL_APPROVAL_REQUIRED` events. */
export function createApprovalCard({ payload, onResolve, onPickFolder }) {
  const approvalId = String(payload?.approvalId || '');
  const cap = String(payload?.capability || 'codeExec');
  const toolName = String(payload?.toolName || 'tool');
  const targetPreview = String(payload?.targetPreview || '');
  const folderPath = payload?.folderPath ? String(payload.folderPath) : '';
  const permissionScope = payload?.permissionScope ? String(payload.permissionScope) : '';
  const isBlanketFolder = Boolean(folderPath || permissionScope);
  const isImpromptu = payload?.mode === 'impromptu';

  const card = mk('div', 'approval-card');
  const head = mk('div', 'approval-card-head');
  const left = mk('div', 'topbar-left');
  const badge = mk('span', 'badge badge-gold mono', 'APPROVAL REQUIRED');
  left.append(
    mk('span', 'step-pill mono', CAP_LABELS[cap] || cap.toUpperCase()),
    mk('strong', 'mono', toolName),
    badge,
  );
  head.append(left);

  let folderIn = null;
  let folderRow = null;
  if (isImpromptu) {
    folderRow = mk('div', 'topbar-left', null);
    Object.assign(folderRow.style, { gap: '6px', flexWrap: 'wrap', margin: '4px 0' });
    const dirBadge = mk('span', 'badge mono', payload?.isDefaultTempDir ? 'Matrix Temp Folder' : 'Custom Folder');
    folderIn = mk('input', 'input mono', null, { type: 'text', value: String(payload?.workingDir || ''), placeholder: 'Target folder path' });
    Object.assign(folderIn.style, { flex: '1', minWidth: '200px', fontSize: '11px', padding: '4px 8px' });
    const browseBtn = mk('button', 'btn btn-xs', 'Browse…', { type: 'button' });
    browseBtn.addEventListener('click', async () => {
      const picked = await onPickFolder?.(folderIn.value.trim());
      if (picked) { folderIn.value = picked; dirBadge.textContent = 'Custom Folder'; }
    });
    folderRow.append(dirBadge, folderIn, browseBtn);
  }

  const previewText = isBlanketFolder
    ? `Grant blanket Read & Write access to folder:\n${folderPath || targetPreview || '(workspace folder)'}`
    : (targetPreview || '(no target preview)');
  const preview = mk('pre', 'md-pre approval-preview', previewText);
  const actions = mk('div', 'approval-actions');

  const settle = async (approved, alwaysAllow = false) => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    if (folderIn) folderIn.disabled = true;
    const workingDir = folderIn ? folderIn.value.trim() : undefined;
    try {
      await onResolve?.({ approvalId, approved, alwaysAllow, ...(workingDir ? { workingDir } : {}) });
      resolveState({ approved, alwaysAllow, workingDir });
    } catch {
      for (const b of actions.querySelectorAll('button')) b.disabled = false;
      if (folderIn) folderIn.disabled = false;
    }
  };

  const approveBtn = mk('button', 'btn btn-sm btn-primary', isBlanketFolder ? 'Allow Once' : 'Approve Once', { type: 'button' });
  const alwaysBtn = mk('button', 'btn btn-sm', isBlanketFolder ? 'Allow for Entire Folder' : (isImpromptu ? 'Allow for this chat' : 'Always Allow'), { type: 'button' });
  const denyBtn = mk('button', 'btn btn-sm btn-danger', 'Deny', { type: 'button' });
  approveBtn.addEventListener('click', () => { void settle(true, false); });
  alwaysBtn.addEventListener('click', () => { void settle(true, true); });
  denyBtn.addEventListener('click', () => { void settle(false, false); });
  actions.append(approveBtn, alwaysBtn, denyBtn);
  card.append(head, ...(folderRow ? [folderRow] : []), preview, actions);

  const resolveState = ({ approved, alwaysAllow, workingDir }) => {
    card.classList.toggle('is-approved', Boolean(approved));
    card.classList.toggle('is-denied', !approved);
    badge.className = approved ? 'badge badge-openai mono' : 'badge badge-danger mono';
    badge.textContent = approved ? (alwaysAllow ? (isBlanketFolder ? 'FOLDER ALLOWED' : (isImpromptu ? 'ALLOWED FOR THIS CHAT' : 'ALWAYS ALLOWED')) : 'APPROVED') : 'DENIED';
    const suffix = approved && isImpromptu && workingDir ? ` (${workingDir})` : '';
    const msg = approved && alwaysAllow && isBlanketFolder ? 'Blanket Read & Write access granted for folder.' : (approved ? 'Execution permitted.' : 'Execution blocked.');
    actions.replaceChildren(mk('span', 'muted mono', msg + suffix, { style: 'font-size:11px' }));
  };

  return { el: card, approvalId, resolveState };
}
