/**
 * @fileoverview Title-bar multi-project tabs with running-turn dot,
 * cross-project attention tray, window pop-out, and close actions.
 */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';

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

/** Mounts the live title-bar project tabs inside `el` and updates `#attention-tray-btn`. */
export function mountProjectBar(el, { state, onSelectWorkspace, onOpenNew, onPopoutWorkspace, onCloseWorkspace, onShowApprovals }) {
  if (!el) return { render: () => {}, update: () => {}, destroy: () => {} };
  let disposed = false;
  let lastSig = '';

  const render = () => {
    if (disposed) return;
    const isPopout = Boolean(state?.isPopout);
    const allWorkspaces = resolveWorkspaces(state);
    const workspaces = isPopout
      ? allWorkspaces.filter((w) => (state?.workspaceId && w.workspaceId === state.workspaceId) || sameDir(w.workspaceDir, state?.workspaceDir)).slice(0, 1)
      : allWorkspaces;
    const approvals = Array.isArray(state?.pendingApprovals) ? state.pendingApprovals : [];
    const byWs = countApprovalsByWorkspace(approvals);
    const sig = `${isPopout}|${state?.workspaceId || ''}|${state?.workspaceDir || ''}|${workspaces.map((w) => `${w.workspaceId}:${w.workspaceName}:${w.activeTurns}:${w.activeSubagents}:${w.activeBgTasks}`).join(',')}|${approvals.length}:${[...byWs.entries()].join(',')}`;
    // Skip DOM rebuilds when nothing changed so hovered tab buttons aren't destroyed mid-click.
    if (sig === lastSig) return;
    lastSig = sig;

    const nodes = [];
    for (const w of workspaces) {
      const name = w.workspaceName || baseName(w.workspaceDir);
      const isActive = (state?.workspaceId && w.workspaceId === state.workspaceId) || sameDir(w.workspaceDir, state?.workspaceDir);
      const activeRuns = Number(w.activeTurns || 0) + Number(w.activeSubagents || 0) + Number(w.activeBgTasks || 0);
      const pending = byWs.get(w.workspaceId) || 0;

      const mainBtn = h('button', {
        className: 'mx-project-tab-btn', type: 'button',
        title: `${name} (${w.workspaceDir || w.workspaceId})`,
        'aria-pressed': String(Boolean(isActive)),
        onClick: () => { if (!isPopout) void onSelectWorkspace?.(w); },
      },
        h('span', { className: 'mx-monogram' }, name.slice(0, 1).toUpperCase()),
        h('span', null, name),
        activeRuns > 0 ? h('span', { className: 'mx-run-dot', title: `${activeRuns} active run(s)` }) : null,
        pending > 0 ? h('span', { className: 'mx-tab-warn', title: `${pending} pending approval(s)` }, icon('needs-you', { size: 16 }), String(pending)) : null,
      );

      const tabChildren = [mainBtn];
      if (!isPopout) {
        tabChildren.push(h('button', {
          className: 'mx-tab-act', type: 'button', dataset: { action: 'popout' },
          title: `Pop out ${name}`, 'aria-label': `Pop out ${name}`,
          onClick: (ev) => { ev.stopPropagation(); void onPopoutWorkspace?.(w); },
        }, icon('open-external', { size: 16 })));
        if (typeof onCloseWorkspace === 'function') {
          tabChildren.push(h('button', {
            className: 'mx-tab-act', type: 'button', dataset: { action: 'close' },
            title: `Close ${name}`, 'aria-label': `Close ${name}`,
            onClick: (ev) => { ev.stopPropagation(); void onCloseWorkspace(w); },
          }, icon('close', { size: 16 })));
        }
      }
      nodes.push(h('div', { className: 'mx-project-tab', dataset: { active: String(Boolean(isActive)) } }, tabChildren));
    }

    if (!isPopout) {
      nodes.push(h('button', {
        className: 'mx-icon-btn', type: 'button',
        title: 'Open, create, or clone a project', 'aria-label': 'Add project',
        onClick: () => { void onOpenNew?.(); },
      }, icon('add', { size: 16 })));
    }
    const trayBtn = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById('attention-tray-btn') : null;
    const count = approvals.length;
    if (trayBtn) {
      trayBtn.hidden = count === 0;
      trayBtn.replaceChildren(icon('needs-you', { size: 16 }), `${count} need you`);
      trayBtn.onclick = () => { void onShowApprovals?.(approvals); };
    } else if (count > 0) {
      nodes.push(h('button', {
        className: 'mx-attention-btn', type: 'button',
        onClick: () => { void onShowApprovals?.(approvals); },
      }, icon('needs-you', { size: 16 }), `${count} need you`));
    }
    el.replaceChildren(...nodes);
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
