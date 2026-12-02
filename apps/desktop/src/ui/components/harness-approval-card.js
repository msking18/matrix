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
  const isFileLease = payload?.conflictKind === 'file_lease';

  const card = mk('div', 'approval-card');
  const head = mk('div', 'approval-card-head');
  const left = mk('div', 'topbar-left');
  const badge = mk('span', 'badge badge-gold mono', isFileLease ? 'FILE LEASE CONFLICT' : 'APPROVAL REQUIRED');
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

  const previewText = isFileLease
    ? `File is currently being edited by another active turn:\n${targetPreview || '(unknown file)'}`
    : isBlanketFolder
      ? `Grant blanket Read & Write access to folder:\n${folderPath || targetPreview || '(workspace folder)'}`
      : (targetPreview || '(no target preview)');
  const preview = mk('pre', 'md-pre approval-preview', previewText);
  const actions = mk('div', 'approval-actions');

  const settle = async (approved, alwaysAllow = false, action) => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    if (folderIn) folderIn.disabled = true;
    const workingDir = folderIn ? folderIn.value.trim() : undefined;
    try {
      await onResolve?.({ approvalId, approved, alwaysAllow, ...(action ? { action } : {}), ...(workingDir ? { workingDir } : {}) });
      resolveState({ approved, alwaysAllow, workingDir, action });
    } catch {
      for (const b of actions.querySelectorAll('button')) b.disabled = false;
      if (folderIn) folderIn.disabled = false;
    }
  };

  if (isFileLease) {
    const waitBtn = mk('button', 'btn btn-sm btn-primary', 'Wait for Turn', { type: 'button' });
    const proceedBtn = mk('button', 'btn btn-sm', 'Proceed Anyway', { type: 'button' });
    const forkBtn = mk('button', 'btn btn-sm', 'Fork to Worktree', { type: 'button' });
    waitBtn.addEventListener('click', () => { void settle(true, false, 'wait'); });
    proceedBtn.addEventListener('click', () => { void settle(true, false, 'proceed'); });
    forkBtn.addEventListener('click', () => { void settle(true, false, 'fork_worktree'); });
    actions.append(waitBtn, proceedBtn, forkBtn);
  } else {
    const approveBtn = mk('button', 'btn btn-sm btn-primary', isBlanketFolder ? 'Allow Once' : 'Approve Once', { type: 'button' });
    const alwaysBtn = mk('button', 'btn btn-sm', isBlanketFolder ? 'Allow for Entire Folder' : (isImpromptu ? 'Allow for this chat' : 'Always Allow'), { type: 'button' });
    const denyBtn = mk('button', 'btn btn-sm btn-danger', 'Deny', { type: 'button' });
    approveBtn.addEventListener('click', () => { void settle(true, false); });
    alwaysBtn.addEventListener('click', () => { void settle(true, true); });
    denyBtn.addEventListener('click', () => { void settle(false, false); });
    actions.append(approveBtn, alwaysBtn, denyBtn);
  }
  card.append(head, ...(folderRow ? [folderRow] : []), preview, actions);

  const resolveState = ({ approved, alwaysAllow, workingDir, action }) => {
    const ok = Boolean(approved) && action !== 'deny';
    card.classList.toggle('is-approved', ok);
    card.classList.toggle('is-denied', !ok);
    badge.className = ok ? 'badge badge-openai mono' : 'badge badge-danger mono';
    if (isFileLease && action) {
      badge.textContent = action === 'wait' ? 'WAITING' : action === 'proceed' ? 'PROCEEDING' : action === 'fork_worktree' ? 'FORK WORKTREE' : 'DENIED';
      const msg = action === 'wait' ? 'Waiting for conflicting turn to finish.' : action === 'proceed' ? 'Proceeding with concurrent edit.' : action === 'fork_worktree' ? 'Paused — fork this chat to a Git worktree to isolate edits.' : 'Edit blocked.';
      actions.replaceChildren(mk('span', 'muted mono', msg, { style: 'font-size:11px' }));
      return;
    }
    badge.textContent = ok ? (alwaysAllow ? (isBlanketFolder ? 'FOLDER ALLOWED' : (isImpromptu ? 'ALLOWED FOR THIS CHAT' : 'ALWAYS ALLOWED')) : 'APPROVED') : 'DENIED';
    const suffix = ok && isImpromptu && workingDir ? ` (${workingDir})` : '';
    const msg = ok && alwaysAllow && isBlanketFolder ? 'Blanket Read & Write access granted for folder.' : (ok ? 'Execution permitted.' : 'Execution blocked.');
    actions.replaceChildren(mk('span', 'muted mono', msg + suffix, { style: 'font-size:11px' }));
  };

  return { el: card, approvalId, resolveState };
}
