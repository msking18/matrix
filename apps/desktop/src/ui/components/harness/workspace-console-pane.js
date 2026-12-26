/** @fileoverview Interactive Workspace Console pane rendered inside the `Ctrl+\`` Terminal modal. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';

/** Mounts an interactive persistent-`cwd` shell console inside `host` and returns `{ dispose }`. */
export function mountWorkspaceConsolePane(host, ctx, { onBackgroundStarted } = {}) {
  let state = { cwd: ctx?.state?.workspaceDir || '', running: false, activeCommand: null, pid: null, history: [], chunks: [] };
  let histIdx = -1;
  let draftBeforeHist = '';
  let pollTimer = 0;
  let disposed = false;

  const cwdBadge = h('span', { className: 'wc-cwd mx-mono', title: state.cwd }, state.cwd || 'workspace');
  const statusBadge = h('span', { className: 'badge mono' }, 'IDLE');
  const stopBtn = h('button', {
    className: 'btn btn-xs btn-danger',
    type: 'button',
    hidden: true,
    title: 'Interrupt running command (Ctrl+C)',
    onClick: () => { void interrupt(); },
  }, 'Stop');
  const copyBtn = h('button', {
    className: 'btn btn-xs btn-ghost',
    type: 'button',
    title: 'Copy console output',
    onClick: () => {
      const text = (state.chunks || []).map((c) => c.text).join('');
      void navigator.clipboard?.writeText(text).then(() => ctx?.showToast?.('Copied console output')).catch(() => ctx?.showToast?.('Clipboard unavailable', 'error'));
    },
  }, icon('copy', { size: 16 }), 'Copy');
  const clearBtn = h('button', {
    className: 'btn btn-xs btn-ghost',
    type: 'button',
    title: 'Clear output buffer',
    onClick: () => {
      void ctx.invokeIpc?.('console:clear')?.then((next) => { if (next && !disposed) applyState(next); }).catch(() => {});
    },
  }, 'Clear');

  const hdr = h('div', { className: 'wc-hdr' }, cwdBadge, statusBadge, stopBtn, copyBtn, clearBtn);
  const outEl = h('pre', { className: 'wb-terminal-out wc-out mono' }, '');
  const promptPrefix = h('span', { className: 'wc-prompt-sym mx-mono' }, '$');
  const cmdIn = h('input', {
    className: 'input mono wc-prompt-in',
    type: 'text',
    placeholder: 'Run a command (cd persists, ↑/↓ history, Ctrl+C stops)...',
    title: 'Run a command (cd persists, ↑/↓ history, Ctrl+C stops)...',
    'aria-label': 'Console command input',
  });
  const runBtn = h('button', {
    className: 'btn btn-xs btn-primary',
    type: 'button',
    onClick: () => { void submit(false); },
  }, 'Run');
  const bgBtn = h('button', {
    className: 'btn btn-xs btn-ghost',
    type: 'button',
    title: 'Run command as a background process',
    onClick: () => { void submit(true); },
  }, 'Bg');
  const promptBar = h('div', { className: 'wc-prompt-bar' }, promptPrefix, cmdIn, runBtn, bgBtn);
  const shell = h('div', { className: 'wc-shell' }, hdr, outEl, promptBar);
  host.replaceChildren(shell);

  const renderChunks = () => {
    const atBottom = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight < 36;
    const frag = document.createDocumentFragment();
    const list = Array.isArray(state.chunks) ? state.chunks : [];
    if (!list.length) {
      frag.append(h('span', { className: 'wc-chunk-sys' }, 'Interactive Workspace Console ready. Type a command below.\n'));
    } else {
      for (const c of list) {
        const cls = c.stream === 'stderr' ? 'wc-chunk-err' : c.stream === 'system' ? 'wc-chunk-sys' : '';
        frag.append(cls ? h('span', { className: cls }, c.text) : c.text);
      }
    }
    outEl.replaceChildren(frag);
    if (atBottom) queueMicrotask(() => { outEl.scrollTop = outEl.scrollHeight; });
  };

  const syncPoll = () => {
    if (state.running && !pollTimer && !disposed) {
      pollTimer = setInterval(() => {
        if (disposed || !shell.isConnected) { dispose(); return; }
        void refresh();
      }, 250);
    } else if (!state.running && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = 0;
    }
  };

  const applyState = (next) => {
    state = next || state;
    cwdBadge.textContent = state.cwd || 'workspace';
    cwdBadge.title = state.cwd || '';
    statusBadge.className = state.running ? 'badge badge-gold mono' : 'badge mono';
    statusBadge.textContent = state.running ? `RUNNING${state.pid ? ` (${state.pid})` : ''}` : 'IDLE';
    stopBtn.hidden = !state.running;
    promptPrefix.textContent = state.running ? 'stdin>' : '$';
    cmdIn.placeholder = state.running ? 'Send input line to running process (Ctrl+C to stop)...' : 'Run a command (cd persists, ↑/↓ history, Ctrl+C stops)...';
    cmdIn.title = cmdIn.placeholder;
    runBtn.textContent = state.running ? 'Send' : 'Run';
    bgBtn.hidden = Boolean(state.running);
    renderChunks();
    syncPoll();
  };

  const refresh = async () => {
    try {
      const next = await ctx.invokeIpc?.('console:getState');
      if (next && !disposed && shell.isConnected) applyState(next);
    } catch { /* non-fatal */ }
  };

  const interrupt = async () => {
    try {
      await ctx.invokeIpc?.('console:interrupt');
      await refresh();
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const submit = async (background = false) => {
    const val = cmdIn.value;
    if (state.running && !background) {
      cmdIn.value = '';
      try {
        await ctx.invokeIpc?.('console:stdin', { input: val });
        await refresh();
      } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
      return;
    }
    const trimmed = val.trim();
    if (!trimmed) return;
    cmdIn.value = '';
    histIdx = -1;
    draftBeforeHist = '';
    try {
      const res = await ctx.invokeIpc?.('console:exec', { command: trimmed, background });
      if (res && !disposed) applyState(res);
      if (background && res?.taskId) {
        ctx?.showToast?.(`Started background task ${res.taskId}`);
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('matrix:task-updated'));
        onBackgroundStarted?.(res.taskId);
      }
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  cmdIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void submit(false); return; }
    if (ev.key === 'c' && ev.ctrlKey && !ev.shiftKey && state.running) {
      const hasSel = typeof cmdIn.selectionStart === 'number' && cmdIn.selectionStart !== cmdIn.selectionEnd;
      if (!hasSel) { ev.preventDefault(); void interrupt(); return; }
    }
    const hist = Array.isArray(state.history) ? state.history : [];
    if (ev.key === 'ArrowUp' && hist.length) {
      ev.preventDefault();
      if (histIdx === -1) { draftBeforeHist = cmdIn.value; histIdx = hist.length - 1; }
      else if (histIdx > 0) histIdx -= 1;
      cmdIn.value = hist[histIdx] || '';
    } else if (ev.key === 'ArrowDown' && histIdx !== -1) {
      ev.preventDefault();
      if (histIdx < hist.length - 1) { histIdx += 1; cmdIn.value = hist[histIdx] || ''; }
      else { histIdx = -1; cmdIn.value = draftBeforeHist; }
    }
  });

  const dispose = () => {
    disposed = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
  };

  void refresh();
  queueMicrotask(() => cmdIn.focus?.());
  return { dispose, refresh };
}
