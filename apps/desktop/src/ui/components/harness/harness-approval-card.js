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
  const isShellScope = permissionScope === 'shell';
  const isBlanketFolder = !isShellScope && Boolean(folderPath || permissionScope);
  const isQuickChat = payload?.mode === 'quick_chat';
  const isFileLease = payload?.conflictKind === 'file_lease';
  const isColdResume = payload?.conflictKind === 'cold_resume';

  const card = mk('div', 'approval-card');
  const head = mk('div', 'approval-card-head');
  const left = mk('div', 'topbar-left');
  const badge = mk('span', 'badge badge-gold mono', isColdResume ? 'COLD RESUME' : isFileLease ? 'FILE LEASE CONFLICT' : 'APPROVAL REQUIRED');
  left.append(
    mk('span', 'step-pill mono', isColdResume ? 'CONTEXT' : (CAP_LABELS[cap] || cap.toUpperCase())),
    mk('strong', 'mono', toolName),
    badge,
  );
  head.append(left);

  let folderIn = null;
  let browseBtn = null;
  let folderRow = null;
  if (isQuickChat && !isColdResume && !isFileLease) {
    folderRow = mk('div', 'topbar-left', null);
    Object.assign(folderRow.style, { gap: '6px', flexWrap: 'wrap', margin: '4px 0' });
    const dirBadge = mk('span', 'badge mono', payload?.isDefaultTempDir ? 'Matrix Temp Folder' : 'Custom Folder');
    folderIn = mk('input', 'input mono', null, { type: 'text', value: String(payload?.workingDir || ''), placeholder: 'Target folder path' });
    Object.assign(folderIn.style, { flex: '1', minWidth: '200px', fontSize: '11px', padding: '4px 8px' });
    browseBtn = mk('button', 'btn btn-xs', 'Browse…', { type: 'button' });
    browseBtn.addEventListener('click', async () => {
      const picked = await onPickFolder?.(folderIn.value.trim());
      if (picked) { folderIn.value = picked; dirBadge.textContent = 'Custom Folder'; }
    });
    folderRow.append(dirBadge, folderIn, browseBtn);
  }

  const previewText = isFileLease
    ? `File is currently being edited by another active turn:\n${targetPreview || '(unknown file)'}`
    : isColdResume
      ? (targetPreview || 'Cold-resume context compaction.')
      : isQuickChat
      ? cap === 'terminalExec'
        ? `Run command:\n${targetPreview || '(command)'}\nFolder: ${folderPath || '(default)'}`
        : cap === 'subAgentSpawn'
          ? `Spawn sub-agent:\n${targetPreview || 'sub-agent task'}\nFolder: ${folderPath || '(default)'}`
          : cap === 'fileRead'
            ? `Read file:\n${targetPreview || '(file)'}\nFolder: ${folderPath || '(default)'}`
            : cap === 'fileWrite'
              ? `Write file:\n${targetPreview || '(file)'}\nFolder: ${folderPath || '(default)'}`
              : `Allow ${toolName}:\n${targetPreview || folderPath || '(default)'}`
      : isShellScope
        ? `Run shell command:\n${targetPreview || '(command)'}\nWorkspace: ${folderPath || '(workspace folder)'}`
      : isBlanketFolder
        ? `Allow ${CAP_LABELS[cap] || cap} in folder:\n${folderPath || targetPreview || '(workspace folder)'}`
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

  if (isColdResume) {
    const compactBtn = mk('button', 'btn btn-sm btn-primary', 'Compact Resume', { type: 'button' });
    const fullBtn = mk('button', 'btn btn-sm', 'Send Full History', { type: 'button' });
    compactBtn.addEventListener('click', () => { void settle(true, false, 'compact'); });
    fullBtn.addEventListener('click', () => { void settle(true, false, 'full'); });
    actions.append(compactBtn, fullBtn);
  } else if (isFileLease) {
    const waitBtn = mk('button', 'btn btn-sm btn-primary', 'Wait for Turn', { type: 'button' });
    const proceedBtn = mk('button', 'btn btn-sm', 'Proceed Anyway', { type: 'button' });
    const forkBtn = mk('button', 'btn btn-sm', 'Fork to Worktree', { type: 'button' });
    waitBtn.addEventListener('click', () => { void settle(true, false, 'wait'); });
    proceedBtn.addEventListener('click', () => { void settle(true, false, 'proceed'); });
    forkBtn.addEventListener('click', () => { void settle(true, false, 'fork_worktree'); });
    actions.append(waitBtn, proceedBtn, forkBtn);
  } else {
    const approveBtn = mk('button', 'btn btn-sm btn-primary', (isQuickChat || isBlanketFolder || isShellScope) ? 'Allow Once' : 'Approve Once', { type: 'button' });
    const alwaysBtn = mk('button', 'btn btn-sm', isQuickChat ? 'Allow for this chat' : (isShellScope ? 'Allow Shell in Workspace' : (isBlanketFolder ? 'Allow Read & Write for Folder' : 'Always Allow')), { type: 'button' });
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
    if (folderIn) folderIn.disabled = true;
    if (browseBtn) { browseBtn.disabled = true; browseBtn.hidden = true; }
    badge.className = ok ? 'badge badge-openai mono' : 'badge badge-danger mono';
    if (isColdResume) {
      const useFull = action === 'full' || !ok;
      badge.className = 'badge badge-openai mono';
      badge.textContent = useFull ? 'FULL HISTORY' : 'COMPACT RESUME';
      actions.replaceChildren(mk('span', 'muted mono', useFull ? 'Sending full conversation history.' : 'Using compacted cold-resume context ledger.', { style: 'font-size:11px' }));
      return;
    }
    if (isFileLease && action) {
      badge.textContent = action === 'wait' ? 'WAITING' : action === 'proceed' ? 'PROCEEDING' : action === 'fork_worktree' ? 'FORK WORKTREE' : 'DENIED';
      const msg = action === 'wait' ? 'Waiting for conflicting turn to finish.' : action === 'proceed' ? 'Proceeding with concurrent edit.' : action === 'fork_worktree' ? 'Paused — fork this chat to a Git worktree to isolate edits.' : 'Edit blocked.';
      actions.replaceChildren(mk('span', 'muted mono', msg, { style: 'font-size:11px' }));
      return;
    }
    badge.textContent = ok
      ? (alwaysAllow
        ? (isQuickChat ? 'ALLOWED FOR THIS CHAT' : (isShellScope ? 'SHELL ALLOWED' : (isBlanketFolder ? 'FOLDER ALLOWED' : 'ALWAYS ALLOWED')))
        : 'ALLOWED ONCE')
      : 'DENIED';
    const suffix = ok && isQuickChat && workingDir ? ` (${workingDir})` : '';
    const msg = !ok
      ? 'Execution blocked.'
      : alwaysAllow
        ? (isQuickChat
          ? `Allowed for this chat (${CAP_LABELS[cap] || cap}).`
          : (isShellScope
            ? 'Shell command execution allowed for this workspace.'
            : (isBlanketFolder ? 'Read & Write access granted for this folder.' : 'Always allowed.')))
        : 'Allowed once (this call only).';
    actions.replaceChildren(mk('span', 'muted mono', msg + suffix, { style: 'font-size:11px' }));
  };

  return { el: card, approvalId, resolveState };
}
