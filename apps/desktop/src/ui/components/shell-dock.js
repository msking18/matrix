/** @fileoverview Resizable bottom Dock (Terminal tasks & Security log) toggled with Ctrl+`. */
import { h } from './dom.js';
import { icon } from './icon.js';
import { getStateMeta } from './state-registry.js';

const DOCK_H_KEY = 'matrix:dock-height-px';

/** Mounts the bottom Dock (`#bottom-dock`) with Terminal and Security log tabs. */
export function mountShellDock(dockEl, { ctx, onToggle } = {}) {
  if (!dockEl) return { refresh: async () => {}, toggle: () => {}, setTab: () => {}, destroy: () => {} };
  let activeTab = 'terminal';
  let disposed = false;

  const savedH = Number(typeof localStorage !== 'undefined' ? localStorage.getItem(DOCK_H_KEY) : 0);
  if (savedH >= 120 && savedH <= 560) document.documentElement.style.setProperty('--mx-dock-h', `${savedH}px`);

  const resizeHandle = h('div', { className: 'mx-dock-resize', title: 'Drag to resize dock' });
  const tabTerm = h('button', { className: 'mx-dock-tab', type: 'button', 'aria-selected': 'true' }, icon('terminal', { size: 16 }), 'Terminal');
  const tabSec = h('button', { className: 'mx-dock-tab', type: 'button', 'aria-selected': 'false' }, icon('shield', { size: 16 }), 'Security log');
  const closeBtn = h('button', { className: 'mx-icon-btn', type: 'button', title: 'Hide dock (Ctrl+`)', 'aria-label': 'Hide dock', onClick: () => setOpen(false) }, icon('close', { size: 16 }));
  const head = h('div', { className: 'mx-dock-head' }, h('div', { className: 'mx-dock-tabs' }, tabTerm, tabSec), h('span', { className: 'mx-spacer' }), closeBtn);
  const body = h('div', { className: 'mx-dock-body' });
  dockEl.replaceChildren(resizeHandle, head, body);

  const setOpen = (open) => {
    const next = typeof open === 'boolean' ? open : dockEl.hidden;
    dockEl.hidden = !next;
    onToggle?.(next);
    if (next) void refresh();
  };

  const setTab = (tab) => {
    activeTab = tab === 'security' ? 'security' : 'terminal';
    tabTerm.setAttribute('aria-selected', String(activeTab === 'terminal'));
    tabSec.setAttribute('aria-selected', String(activeTab === 'security'));
    void refresh();
  };

  tabTerm.addEventListener('click', () => setTab('terminal'));
  tabSec.addEventListener('click', () => setTab('security'));

  let dragging = false;
  let startY = 0;
  let startH = 240;
  const onMove = (ev) => {
    if (!dragging) return;
    const hPx = Math.max(120, Math.min(Math.round(window.innerHeight * 0.6), startH + (startY - ev.clientY)));
    document.documentElement.style.setProperty('--mx-dock-h', `${hPx}px`);
    try { localStorage.setItem(DOCK_H_KEY, String(hPx)); } catch { /* ignore */ }
  };
  const onUp = () => { dragging = false; window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  resizeHandle.addEventListener('pointerdown', (ev) => {
    dragging = true; startY = ev.clientY; startH = dockEl.getBoundingClientRect().height || 240;
    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
  });

  async function renderTerminal() {
    let tasks = [];
    try {
      const res = await ctx.invokeIpc?.('tasks:list');
      tasks = Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
    } catch { tasks = []; }
    if (disposed || activeTab !== 'terminal') return;
    if (!tasks.length) {
      body.replaceChildren(h('div', { className: 'mx-ink-3' }, 'No terminal or background shell runs in this workspace yet.'));
      return;
    }
    body.replaceChildren(...tasks.slice(0, 20).map((t) => {
      const st = getStateMeta(t.status);
      const row = h('div', { className: 'mx-dock-row' },
        h('div', { className: 'mx-dock-row-left' },
          icon(st.icon, { size: 16 }),
          h('span', { className: 'mx-mono' }, t.command || t.title || t.id),
        ),
        h('span', { className: 'mx-ink-3 mx-tabular' }, st.label),
      );
      return row;
    }));
  }

  async function renderSecurity() {
    const s = ctx?.state?.settings || {};
    const sandboxLabel = s.sandboxMode === 'TIER2_CONTAINER' ? 'Container sandbox' : 'Kernel sandbox';
    const posture = h('div', { className: 'mx-dock-posture' },
      h('span', { className: 'mx-posture-chip' }, icon('loopback', { size: 16 }), 'Loopback 127.0.0.1'),
      h('span', { className: 'mx-posture-chip' }, icon('lock', { size: 16 }), 'Strict CSP'),
      h('span', { className: 'mx-posture-chip' }, icon(s.sandboxMode === 'TIER2_CONTAINER' ? 'sandbox-container' : 'sandbox-kernel', { size: 16 }), sandboxLabel),
      h('span', { className: 'mx-posture-chip' }, icon('redaction', { size: 16 }), 'DLP firewall active'),
    );
    const approvals = Array.isArray(ctx?.state?.pendingApprovals) ? ctx.state.pendingApprovals : [];
    const items = [posture];
    for (const ap of approvals.slice(0, 10)) {
      items.push(h('div', { className: 'mx-dock-row' },
        h('div', { className: 'mx-dock-row-left' }, icon('needs-you', { size: 16 }), h('span', null, ap.toolName || ap.capability || 'Approval required'), h('span', { className: 'mx-mono mx-ink-3' }, ap.targetPreview || ap.nodeId || '')),
        h('span', { className: 'mx-ink-2' }, 'Pending'),
      ));
    }
    if (!approvals.length) items.push(h('div', { className: 'mx-ink-3' }, 'No pending security approvals or policy alerts.'));
    body.replaceChildren(...items);
  }

  async function refresh() {
    if (disposed || dockEl.hidden) return;
    if (activeTab === 'terminal') await renderTerminal();
    else await renderSecurity();
  }

  const onEvt = () => { if (!dockEl.hidden) void refresh(); };
  window.addEventListener('matrix:task-updated', onEvt);

  return {
    refresh,
    toggle: () => setOpen(),
    setTab,
    isOpen: () => !dockEl.hidden,
    destroy: () => { disposed = true; window.removeEventListener('matrix:task-updated', onEvt); onUp(); },
  };
}
