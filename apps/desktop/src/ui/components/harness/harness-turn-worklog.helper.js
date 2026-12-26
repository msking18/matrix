/** @fileoverview Live turn duration ticker (`Working · Xm Ys` / `Worked for Xm Ys`) and collapsible end-of-turn worklog wrapper. */
import { h } from '../core/dom.js';

const activeTimers = new Set();
let sharedTimerId = 0;

function ensureTicker() {
  if (sharedTimerId || !activeTimers.size) return;
  sharedTimerId = setInterval(() => {
    for (const tick of [...activeTimers]) {
      try { if (tick() === false) activeTimers.delete(tick); }
      catch { activeTimers.delete(tick); }
    }
    if (!activeTimers.size && sharedTimerId) {
      clearInterval(sharedTimerId);
      sharedTimerId = 0;
    }
  }, 1000);
  if (typeof sharedTimerId === 'object' && typeof sharedTimerId.unref === 'function') sharedTimerId.unref();
}

function stopTimer(cb) {
  activeTimers.delete(cb);
  if (!activeTimers.size && sharedTimerId) {
    clearInterval(sharedTimerId);
    sharedTimerId = 0;
  }
}

/** Formats elapsed milliseconds as `Xs`, `Xm Ys`, or `Xh Ym Zs`. */
export function formatWorkedDuration(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  return `${hrs}h ${mins}m ${totalSec % 60}s`;
}

/** Creates a shared-ticker live work timer element for an assistant turn header. */
export function createTurnWorkTimer({ createdAt, completedAt, isStreaming }) {
  const parsedStart = createdAt ? Date.parse(createdAt) : NaN;
  const startMs = Number.isFinite(parsedStart) ? parsedStart : (isStreaming ? Date.now() : 0);
  let lastDurationMs = null;
  let stopped = false;

  const el = h('span', { className: 'mx-meta-line mx-tabular harness-work-timer', hidden: true });
  const renderLive = () => {
    if (stopped || !startMs) return false;
    if (el.isConnected === false && el.dataset?.mounted === '1') return false;
    if (el.isConnected === true && el.dataset) el.dataset.mounted = '1';
    el.hidden = false;
    if (typeof el.classList?.add === 'function') el.classList.add('is-active');
    el.textContent = `Working · ${formatWorkedDuration(Date.now() - startMs)}`;
    return true;
  };

  if (isStreaming && startMs > 0) {
    renderLive();
    activeTimers.add(renderLive);
    ensureTicker();
  }

  return {
    el,
    getDurationMs: () => lastDurationMs,
    finish(finCompletedAt, isReplay = false) {
      stopped = true;
      stopTimer(renderLive);
      if (typeof el.classList?.remove === 'function') el.classList.remove('is-active');
      const endIso = finCompletedAt || completedAt;
      const parsedEnd = endIso ? Date.parse(endIso) : NaN;
      const endMs = Number.isFinite(parsedEnd) ? parsedEnd : (isReplay ? NaN : Date.now());
      if (startMs > 0 && Number.isFinite(endMs) && endMs >= startMs) {
        lastDurationMs = endMs - startMs;
        el.textContent = `Worked for ${formatWorkedDuration(lastDurationMs)}`;
        el.hidden = false;
        return lastDurationMs;
      }
      el.hidden = true;
      el.textContent = '';
      return null;
    },
  };
}

/** Wraps completed turn activity (`thoughtAcc` + `toolStack`) inside a collapsible summary accordion. */
export function collapseTurnWorklog({ turn, thoughtAcc, toolStack, mdHost, stepCount = 0, groupCount = 0, durationMs = null, hasSummary = false }) {
  if (!turn || !toolStack) return null;
  const hasTools = Boolean(toolStack.children?.length);
  const hasThought = Boolean(thoughtAcc && !thoughtAcc.hidden);
  if (!hasTools && !hasThought) return null;
  if (turn.querySelector?.('details.harness-worklog-acc')) return null;

  const parts = [];
  if (stepCount > 0) parts.push(`${stepCount} step${stepCount === 1 ? '' : 's'}`);
  else if (groupCount > 0) parts.push(`${groupCount} group${groupCount === 1 ? '' : 's'}`);
  else if (hasTools) parts.push(`${toolStack.children.length} item${toolStack.children.length === 1 ? '' : 's'}`);
  if (durationMs != null && durationMs >= 0) parts.push(`Worked for ${formatWorkedDuration(durationMs)}`);
  if (hasThought && !parts.length) parts.push('Thought process');
  const label = parts.length ? parts.join(' · ') : 'Activity details';

  if (hasSummary && typeof toolStack.querySelectorAll === 'function') {
    for (const grp of toolStack.querySelectorAll('details.step-phase-group')) grp.open = false;
  }

  const head = h('summary', { className: 'harness-worklog-head' },
    h('span', { className: 'step-chevron' }, '>'),
    h('span', { className: 'harness-worklog-title' }, label),
    h('span', { className: 'mx-meta-line harness-worklog-toggle' }, 'Details'),
  );
  const body = h('div', { className: 'harness-worklog-body' });
  const acc = h('details', { className: 'harness-worklog-acc' }, head, body);
  acc.open = !hasSummary;

  if (typeof turn.insertBefore === 'function' && mdHost) turn.insertBefore(acc, mdHost);
  else if (typeof turn.append === 'function') turn.append(acc);

  if (hasThought) { thoughtAcc.remove?.(); body.append(thoughtAcc); }
  toolStack.hidden = false;
  toolStack.remove?.();
  body.append(toolStack);
  return acc;
}
