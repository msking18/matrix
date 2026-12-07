/**
 * @fileoverview Shell bootstrap utilities: pop-out query-param parsing, pooled activity
 * sync, cross-project approval jump modal, and Electron/browser pop-out launcher.
 */
import { mountModal } from './workspace-modals.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Parses safe pop-out query params (`workspaceId`, `view`, `nodeId`, `popout`) ignoring secrets. */
export function parseInitialUrlParams(search = '') {
  const params = new URLSearchParams(String(search || ''));
  const clean = (k) => {
    const v = params.get(k);
    return v && v.trim() ? v.trim() : null;
  };
  return {
    workspaceId: clean('workspaceId'), view: clean('view'), nodeId: clean('nodeId'),
    ...(clean('popout') === '1' ? { popout: true } : {}),
  };
}

/** Fetches live open workspaces & pending approvals and updates `state` + `projectBar`. */
export async function syncPooledActivity(ctx, projectBar) {
  try {
    const act = await ctx.invokeIpc('workspace:getActivity', {});
    if (Array.isArray(act?.workspaces)) {
      ctx.state.openWorkspaces = act.workspaces;
      if (!ctx.state.workspaceId && ctx.state.workspaceDir) {
        const hit = act.workspaces.find((w) => w.workspaceDir === ctx.state.workspaceDir);
        if (hit) ctx.state.workspaceId = hit.workspaceId;
      }
    }
    if (Array.isArray(act?.pendingApprovals)) ctx.state.pendingApprovals = act.pendingApprovals;
    projectBar?.render?.();
  } catch { /* non-fatal activity poll */ }
}

/** Opens a pop-out window for `workspace` via Electron IPC or browser tab without token URLs. */
export async function openPopoutWindowForWorkspace(ws, opts = {}) {
  const payload = {
    ...(ws?.workspaceId ? { workspaceId: ws.workspaceId } : {}),
    view: opts.view || 'dag',
    ...(opts.nodeId ? { nodeId: opts.nodeId } : {}),
    popout: true,
  };
  if (typeof window !== 'undefined' && typeof window.matrixDesktop?.openPopoutWindow === 'function') {
    await window.matrixDesktop.openPopoutWindow(payload);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) if (v) sp.set(k, k === 'popout' ? '1' : String(v));
    window.open(`/?${sp.toString()}`, '_blank', 'noopener');
  }
}

/** Opens a cross-project pending approvals dialog allowing one-click jump to workspace + node. */
export function showCrossProjectApprovalsModal(ctx, approvals, { onJumpToApproval }) {
  const list = Array.isArray(approvals) ? approvals : [];
  if (list.length === 1 && list[0]?.nodeId) {
    void onJumpToApproval?.(list[0]);
    return;
  }
  mountModal('Pending Tool Approvals Across Projects', false, (body, close) => {
    if (list.length === 0) {
      body.appendChild(mk('div', 'muted mono', 'No pending approvals across open projects.'));
      return;
    }
    const stack = mk('div', 'view-stack');
    const wsMap = new Map((ctx?.state?.openWorkspaces || []).map((w) => [w.workspaceId, w.workspaceName || w.workspaceDir]));
    for (const ap of list) {
      const card = mk('div', 'card');
      const head = mk('div', 'card-header');
      head.append(
        mk('span', 'badge badge-gold mono', wsMap.get(ap.workspaceId) || ap.workspaceId || 'Active Project'),
        mk('span', 'badge mono', ap.toolName || ap.capability || 'tool'),
      );
      const preview = mk('div', 'mono secondary', ap.targetPreview || ap.nodeId || '');
      const jumpBtn = mk('button', 'btn btn-sm btn-primary', 'Jump to Chat →', { type: 'button' });
      jumpBtn.addEventListener('click', () => { close(); void onJumpToApproval?.(ap); });
      card.append(head, preview, jumpBtn);
      stack.appendChild(card);
    }
    body.appendChild(stack);
  });
}

function formatHardwarePill(hw) {
  if (!hw) return 'CPU -- | RAM -- | GPU --';
  if (hw.topBarPillText) return hw.topBarPillText;
  const g = Array.isArray(hw.gpus) && hw.gpus[0];
  return `CPU ${Math.round(hw.cpuUtilizationPct ?? 0)}% | RAM ${Math.round(hw.ramUsedMb ?? 0)} MB | ${g ? `GPU ${g.utilizationPct}% (${g.vramUsedMb}/${g.vramTotalMb} MB)` : 'GPU none'}`;
}

/** Refreshes top-bar hardware, engine online state, latency, and daily FinOps spend gauge. */
export async function refreshShellTelemetry(ctx, els, setText) {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()), t0 = now();
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  const isoDay = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const [hwRes, finRes] = await Promise.allSettled([ctx.invokeIpc('dashboard:getHardwareTelemetry'), ctx.invokeIpc('dashboard:getFinOpsSummary', { dateDay: isoDay, dateMonth: isoDay.slice(0, 7), tzOffsetMinutes: d.getTimezoneOffset() })]);
  const ok = hwRes.status === 'fulfilled' || finRes.status === 'fulfilled';
  setText('os-latency', ok ? `LATENCY: ${Math.max(1, Math.round(now() - t0))}ms` : 'LATENCY: ERR');
  if (els['os-engine-status']) { els['os-engine-status'].className = ok ? 'badge badge-openai' : 'badge badge-danger'; els['os-engine-status'].textContent = ok ? 'CONTROL PLANE: ONLINE' : 'CONTROL PLANE: OFFLINE'; }
  if (hwRes.status === 'fulfilled') {
    const hw = (ctx.state.hardware = hwRes.value), loaded = Array.isArray(hw?.activeLocalModels) && hw.activeLocalModels[0];
    setText('hardware-pill', formatHardwarePill(hw));
    setText('sidebar-runtime-label', loaded ? `${loaded.runtime || 'Ollama'} · ${loaded.modelId || 'Loaded'}` : 'Local Runtime · Idle');
    setText('sidebar-runtime-sub', loaded ? `VRAM ${(Number(loaded.vramSizeMb || 0) / 1024).toFixed(1)} GB loaded` : Array.isArray(hw?.gpus) && hw.gpus[0] ? `VRAM ${Math.round(hw.gpus[0].vramUsedMb)}/${Math.round(hw.gpus[0].vramTotalMb)} MB` : 'No discrete GPU');
  }
  if (finRes.status === 'fulfilled') {
    if (ctx.state.activeView !== 'finops') ctx.state.finops = finRes.value;
    const daily = Number(finRes.value?.totals?.dailySpendUsd ?? 0), budget = Number(ctx.state.settings?.dailyBudgetUsd ?? 10);
    setText('spend-ticker', `$${daily.toFixed(4)} today`);
    if (els['spend-bar-fill']) els['spend-bar-fill'].style.width = daily <= 0 ? '0%' : `${Math.min(100, Math.max(4, Math.round((daily / Math.max(0.01, budget)) * 100)))}%`;
  }
}
