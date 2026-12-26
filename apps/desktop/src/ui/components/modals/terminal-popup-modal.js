/** @fileoverview Dismissible Terminal & Background Process pop-up modal (replaces the bottom dock). */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { getStateMeta } from '../core/state-registry.js';
import { mountModal } from './workspace-modals.js';
import { mountWorkspaceConsolePane } from '../harness/workspace-console-pane.js';

/** Opens a dismissible Terminal pop-up modal for background tasks or an inline `run_shell` output. */
export function openTerminalPopupModal(ctx, opts = {}) {
  const { taskId, inlineShell, inlineArgs, onMutated } = opts;
  const title = inlineShell ? `Shell: ${inlineShell.command || inlineArgs?.command || 'command'}` : 'Terminal & Background Processes';

  mountModal(title, false, (body, close) => {
    const dlg = body.closest('.mx-dialog, .modal-dialog');
    if (dlg) dlg.classList.add('fv-modal-wide');

    if (inlineShell) {
      const code = inlineShell.exitCode ?? 0;
      const out = [inlineShell.stdout, inlineShell.stderr ? `[stderr]\n${inlineShell.stderr}` : ''].filter(Boolean).join('\n');
      const copyBtn = h('button', {
        className: 'btn btn-xs btn-ghost', type: 'button',
        onClick: () => void navigator.clipboard?.writeText(out || inlineShell.command || '').then(() => ctx?.showToast?.('Copied output')),
      }, icon('copy', { size: 16 }), 'Copy');
      const hdr = h('div', { className: 'term-popup-hdr' },
        h('code', { className: 'mono shell-cmd-text' }, `$ ${inlineShell.command || inlineArgs?.command || ''}`),
        inlineShell.cwd ? h('span', { className: 'muted mono shell-cwd-text' }, `(${inlineShell.cwd})`) : null,
        h('span', { className: code === 0 && !inlineShell.timedOut ? 'badge badge-openai mono' : 'badge badge-danger mono' }, inlineShell.timedOut ? `TIMEOUT (${code})` : `EXIT ${code}`),
        copyBtn,
      );
      const pre = h('pre', { className: 'wb-terminal-out term-popup-pre mono' }, out || '(no output)');
      const actions = h('div', { className: 'modal-actions' }, h('button', { className: 'btn btn-primary', type: 'button', onClick: close }, 'Close'));
      body.append(hdr, pre, actions);
      return;
    }

    let activeTab = taskId ? 'processes' : 'console';
    let selectedId = taskId || '';
    let disposed = false;
    let pollTimer = 0;
    let tasks = [];
    let hadRunning = false;
    let consoleCtrl = null;

    const tabConsoleBtn = h('button', { className: 'wc-tab', type: 'button', onClick: () => switchTab('console') }, 'Console');
    const tabProcsBtn = h('button', { className: 'wc-tab', type: 'button', onClick: () => switchTab('processes') }, 'Background Processes');
    const tabBar = h('div', { className: 'wc-tabs', role: 'tablist' }, tabConsoleBtn, tabProcsBtn);
    const paneHost = h('div', { className: 'wc-body' });

    const sidebar = h('div', { className: 'term-popup-list' });
    const detailHdr = h('div', { className: 'term-popup-hdr' });
    const outPre = h('pre', { className: 'wb-terminal-out term-popup-pre mono' }, 'Loading...');
    const detail = h('div', { className: 'term-popup-detail' }, detailHdr, outPre);
    const layout = h('div', { className: 'term-popup-layout' }, sidebar, detail);
    const actions = h('div', { className: 'modal-actions' },
      h('button', { className: 'btn btn-primary', type: 'button', onClick: () => { cleanup(); close(); } }, 'Close'),
    );
    body.append(tabBar, paneHost, actions);

    const stopProcPoll = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; } };
    const startProcPoll = () => {
      if (pollTimer || disposed || activeTab !== 'processes') return;
      if (tasks.some((t) => t.status === 'running')) {
        pollTimer = setInterval(() => {
          if (!body.isConnected || activeTab !== 'processes') { stopProcPoll(); return; }
          void load();
        }, 1000);
      }
    };
    const cleanup = () => { disposed = true; stopProcPoll(); consoleCtrl?.dispose?.(); consoleCtrl = null; };
    const switchTab = (next) => {
      activeTab = next;
      tabConsoleBtn.classList.toggle('is-active', activeTab === 'console');
      tabProcsBtn.classList.toggle('is-active', activeTab === 'processes');
      consoleCtrl?.dispose?.(); consoleCtrl = null;
      if (activeTab === 'console') {
        stopProcPoll();
        consoleCtrl = mountWorkspaceConsolePane(paneHost, ctx, { onBackgroundStarted: () => { void load(); } });
      } else {
        paneHost.replaceChildren(layout);
        void load().then(startProcPoll);
      }
    };

    const renderSelected = () => {
      const t = tasks.find((x) => x.id === selectedId) || tasks[0];
      if (!t) {
        detailHdr.replaceChildren(h('span', { className: 'muted mono' }, 'No background processes found.'));
        outPre.textContent = 'Start a background command or run a terminal task to inspect live logs here.';
        return;
      }
      selectedId = t.id;
      const st = getStateMeta(t.status);
      const stKey = String(t.status || '').toLowerCase();
      const running = stKey === 'running';
      const stopped = stKey === 'killed' || stKey === 'stopped' || stKey === 'aborted';
      const out = [t.stdoutTail, t.stderrTail ? `${t.stdoutTail ? '\n' : ''}[stderr]\n${t.stderrTail}` : ''].filter(Boolean).join('');
      const copyBtn = h('button', {
        className: 'btn btn-xs btn-ghost', type: 'button',
        onClick: () => void navigator.clipboard?.writeText(out || t.command || '').then(() => ctx?.showToast?.('Copied output')),
      }, icon('copy', { size: 16 }), 'Copy');
      const killBtn = running ? h('button', {
        className: 'btn btn-xs btn-danger', type: 'button',
        onClick: async () => {
          try {
            const api = typeof window !== 'undefined' ? window.matrixApi : null;
            if (typeof api?.tasksKill === 'function') await api.tasksKill(t.id);
            else await ctx.invokeIpc?.('tasks:kill', { taskId: t.id });
            ctx?.showToast?.('Process stopped');
            onMutated?.();
            if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('matrix:task-updated'));
            await load();
          } catch (e) { ctx?.showToast?.(e instanceof Error ? e.message : String(e), 'error'); }
        },
      }, 'Stop') : null;
      detailHdr.replaceChildren(
        icon(st.icon, { size: 16 }),
        h('code', { className: 'mono shell-cmd-text' }, t.command || t.title || t.id),
        h('span', { className: running ? 'badge badge-gold mono' : stopped ? 'badge mono' : (t.exitCode === 0 ? 'badge badge-openai mono' : 'badge badge-danger mono') }, st.label + (t.exitCode != null && !running && !stopped ? ` (${t.exitCode})` : '')),
        copyBtn,
        killBtn,
      );
      const atEnd = outPre.scrollHeight - outPre.scrollTop - outPre.clientHeight < 24;
      outPre.textContent = out || (running ? 'Waiting for output...' : '(no output)');
      if (atEnd) queueMicrotask(() => { outPre.scrollTop = outPre.scrollHeight; });
    };

    const renderList = () => {
      if (!tasks.length) {
        sidebar.replaceChildren(h('div', { className: 'muted mono term-popup-empty' }, 'No processes'));
        return;
      }
      sidebar.replaceChildren(...tasks.map((t) => {
        const st = getStateMeta(t.status);
        const btn = h('button', {
          className: `term-popup-item${t.id === selectedId ? ' is-active' : ''}`,
          type: 'button',
          onClick: () => { selectedId = t.id; renderList(); renderSelected(); },
        },
        h('span', { className: 'term-popup-item-cmd mono' }, t.command || t.title || t.id),
        h('span', { className: 'mx-meta-line' }, st.label),
        );
        return btn;
      }));
    };

    const load = async () => {
      if (disposed || !body.isConnected) { clearInterval(pollTimer); return; }
      try {
        const res = await ctx.invokeIpc?.('tasks:list');
        tasks = Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
      } catch { tasks = []; }
      tasks.sort((a, b) => {
        const aRun = a.status === 'running' ? 0 : 1;
        const bRun = b.status === 'running' ? 0 : 1;
        if (aRun !== bRun) return aRun - bRun;
        return String(b.startedAt || b.createdAt || '').localeCompare(String(a.startedAt || a.createdAt || ''));
      });
      if (!selectedId && tasks.length) selectedId = tasks[0].id;
      renderList();
      renderSelected();
      const anyRunning = tasks.some((t) => t.status === 'running');
      if (hadRunning && !anyRunning) {
        onMutated?.();
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('matrix:task-updated'));
      }
      hadRunning = anyRunning;
      if (!anyRunning && pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
    };

    switchTab(activeTab);
  });
}
