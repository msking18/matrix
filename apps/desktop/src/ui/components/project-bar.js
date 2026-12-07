/**
 * @fileoverview Top live multi-project switcher bar with running-turn counts,
 * cross-project pending approval badges, approval jump action, and window pop-out.
 */

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

const baseName = (dir) => String(dir || '').split(/[\\/]+/).filter(Boolean).pop() || String(dir || 'Project');

function sameDir(a, b) {
  const na = String(a || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  const nb = String(b || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  return Boolean(na && nb && na === nb);
}

function resolveWorkspaces(state) {
  const open = Array.isArray(state?.openWorkspaces) ? state.openWorkspaces : [];
  if (open.length > 0) return open;
  if (state?.workspaceDir) {
    return [{
      workspaceId: state.workspaceId || 'active',
      workspaceDir: state.workspaceDir,
      workspaceName: state.workspaceName || baseName(state.workspaceDir),
      activeTurns: 0, activeSubagents: 0, activeBgTasks: 0,
    }];
  }
  return [];
}

function countApprovalsByWorkspace(approvals) {
  const counts = new Map();
  for (const a of Array.isArray(approvals) ? approvals : []) {
    const key = a?.workspaceId || '__global__';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

/**
 * Mounts the live top project switcher bar inside `el`.
 * Renders open project pills with `●N` active runs, `⚠M` pending approvals,
 * pop-out controls, and a cross-project approval jump button.
 */
export function mountProjectBar(el, { state, onSelectWorkspace, onOpenNew, onPopoutWorkspace, onCloseWorkspace, onShowApprovals }) {
  if (!el) return { render: () => {}, update: () => {}, destroy: () => {} };
  let disposed = false;

  const render = () => {
    if (disposed) return;
    const isPopout = Boolean(state?.isPopout);
    const allWorkspaces = resolveWorkspaces(state);
    const workspaces = isPopout
      ? allWorkspaces.filter((w) => (state?.workspaceId && w.workspaceId === state.workspaceId) || sameDir(w.workspaceDir, state?.workspaceDir)).slice(0, 1)
      : allWorkspaces;
    const approvals = Array.isArray(state?.pendingApprovals) ? state.pendingApprovals : [];
    const byWs = countApprovalsByWorkspace(approvals);

    const pillsWrap = mk('div', 'project-bar-pills');
    if (workspaces.length === 0) {
      pillsWrap.appendChild(mk('span', 'project-bar-empty mono', 'No open projects — open or create one →'));
    }

    for (const w of workspaces) {
      const isActive = (state?.workspaceId && w.workspaceId === state.workspaceId) || sameDir(w.workspaceDir, state?.workspaceDir);
      const activeRuns = Number(w.activeTurns || 0) + Number(w.activeSubagents || 0) + Number(w.activeBgTasks || 0);
      const pending = byWs.get(w.workspaceId) || 0;

      const pill = mk('div', `project-pill${isActive ? ' is-active' : ''}`);
      const mainBtn = mk('button', 'project-pill-main', null, {
        type: 'button',
        title: `${w.workspaceName || baseName(w.workspaceDir)} (${w.workspaceDir || w.workspaceId})`,
      });
      mainBtn.setAttribute('aria-pressed', String(Boolean(isActive)));
      mainBtn.appendChild(mk('span', 'project-pill-name', w.workspaceName || baseName(w.workspaceDir)));

      if (activeRuns > 0) mainBtn.appendChild(mk('span', 'project-pill-run mono', `●${activeRuns}`, { title: `${activeRuns} active run(s)` }));
      if (pending > 0) mainBtn.appendChild(mk('span', 'project-pill-warn mono', `⚠${pending}`, { title: `${pending} pending approval(s)` }));
      mainBtn.addEventListener('click', () => { if (!isPopout) void onSelectWorkspace?.(w); });

      pill.appendChild(mainBtn);
      if (isPopout) {
        pill.appendChild(mk('span', 'project-pill-dedicated mono', 'Dedicated'));
      } else {
        const popBtn = mk('button', 'project-pill-popout', '↗', {
          type: 'button', title: `Pop out ${w.workspaceName || baseName(w.workspaceDir)} into a dedicated window`,
        });
        popBtn.setAttribute('aria-label', `Pop out ${w.workspaceName || baseName(w.workspaceDir)}`);
        popBtn.addEventListener('click', (ev) => { ev.stopPropagation(); void onPopoutWorkspace?.(w); });
        pill.appendChild(popBtn);

        if (typeof onCloseWorkspace === 'function') {
          const closeBtn = mk('button', 'project-pill-close', '×', {
            type: 'button', title: `Close ${w.workspaceName || baseName(w.workspaceDir)} project tab`,
          });
          closeBtn.setAttribute('aria-label', `Close ${w.workspaceName || baseName(w.workspaceDir)}`);
          closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); void onCloseWorkspace(w); });
          pill.appendChild(closeBtn);
        }
      }
      pillsWrap.appendChild(pill);
    }

    if (!isPopout) {
      const addBtn = mk('button', 'btn btn-sm btn-ghost project-bar-add', '+ Project', {
        type: 'button', title: 'Open, create, or clone a project workspace',
      });
      addBtn.addEventListener('click', () => { void onOpenNew?.(); });
      pillsWrap.appendChild(addBtn);
    }

    const totalPending = approvals.length;
    const apprBtn = mk(
      'button',
      `btn btn-sm project-approvals-btn mono${totalPending > 0 ? ' has-pending' : ''}`,
      totalPending > 0 ? `⚠ ${totalPending} Approval${totalPending === 1 ? '' : 's'}` : '✓ 0 Approvals',
      {
        type: 'button',
        title: totalPending > 0 ? 'Jump to pending approvals across open projects' : 'No pending tool approvals',
      },
    );
    apprBtn.addEventListener('click', () => { void onShowApprovals?.(approvals); });

    const rightWrap = mk('div', 'project-bar-right');
    rightWrap.appendChild(apprBtn);

    el.replaceChildren(pillsWrap, rightWrap);
  };

  render();
  return {
    render,
    update(patch) {
      if (patch && typeof patch === 'object') Object.assign(state, patch);
      render();
    },
    destroy() { disposed = true; el.replaceChildren(); },
  };
}
