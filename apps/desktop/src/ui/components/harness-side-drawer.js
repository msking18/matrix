/** @fileoverview Collapsible Project Node Harness right Inspector sidebar (Files, Tasks, Sub-Agents, Tools & Handoff). */
import { extractTranscriptFiles, mergeConversationFile } from './harness-inspector-files.js';
import { renderInspectorFilesTab, renderInspectorSubAgentsTab, renderInspectorToolsTab } from './harness-inspector-tabs.js';
import { applySwarmEventToMap, getSwarmBadgeState, renderInspectorSwarmSection, subscribeSwarmEvents } from './inspector-swarm-panel.js';
import { countActiveTasks, renderInspectorTasksTab } from './inspector-tasks-tab.js';

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-') || k.startsWith('data-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/**
 * Builds the collapsible Project-mode right Inspector sidebar.
 * @param {Record<string, any>} opts Drawer inputs (`node`, `handoffMd`, `ctx`, `onReload`, `onVisibilityChange`, `onTaskMutated`).
 */
export function buildHarnessSideDrawer({ node, handoffMd, ctx, onReload, onVisibilityChange, onTaskMutated }) {
  const defaultOpen = typeof window !== 'undefined' ? window.innerWidth >= 1200 : false;
  const drawer = mk('aside', `harness-side-drawer${defaultOpen ? '' : ' is-hidden'}`, null, { 'aria-label': 'Node Inspector' });
  const WIDTH_KEY = 'matrix:inspector-width';
  const clampWidth = (w) => {
    const maxW = typeof window !== 'undefined' ? Math.max(280, Math.floor(window.innerWidth * 0.4)) : 560;
    return Math.max(260, Math.min(maxW, Math.round(Number(w) || 300)));
  };
  try {
    const savedW = typeof localStorage !== 'undefined' ? Number(localStorage.getItem(WIDTH_KEY)) : 0;
    if (savedW > 0) drawer.style.width = `${clampWidth(savedW)}px`;
  } catch { /* ignore storage errors */ }

  const resizer = mk('div', 'inspector-resizer', null, { role: 'separator', title: 'Drag to resize Inspector (max 40%)' });
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = drawer.getBoundingClientRect().width || 300;
    resizer.classList.add('is-dragging');
    const onMove = (m) => { drawer.style.width = `${clampWidth(startW + (startX - m.clientX))}px`; };
    const onUp = () => {
      resizer.classList.remove('is-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      try { localStorage.setItem(WIDTH_KEY, String(Math.round(drawer.getBoundingClientRect().width))); } catch { /* ignore */ }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      if (drawer.isConnected && drawer.style.width) drawer.style.width = `${clampWidth(parseFloat(drawer.style.width))}px`;
    });
  }

  const setOpen = (open) => {
    drawer.classList.toggle('is-hidden', !open);
    onVisibilityChange?.(Boolean(open));
    return Boolean(open);
  };
  const isOpen = () => !drawer.classList.contains('is-hidden');
  const toggle = () => setOpen(!isOpen());

  let activeTab = 'files';
  let filesScope = 'chat';
  let tasksScope = 'node';
  let tasksFilter = 'all';
  const modifiedFiles = new Map();
  const liveSubAgents = [];
  const liveSwarms = new Map();

  const head = mk('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexShrink: '0' });
  const headBtns = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px' });
  const refBtn = mk('button', 'btn btn-xs btn-ghost', '↻', { type: 'button', title: 'Refresh active tab', 'aria-label': 'Refresh inspector' });
  const closeBtn = mk('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close inspector' });
  closeBtn.addEventListener('click', () => { setOpen(false); });
  headBtns.append(refBtn, closeBtn);
  head.append(mk('strong', 'mono', 'INSPECTOR', null, { fontSize: '11.5px', color: 'var(--accent-primary-bright)', letterSpacing: '0.05em' }), headBtns);

  const tabBar = mk('div', 'inspector-tabs');
  const mkTab = (id, label, badgeKey) => {
    const b = mk('button', `inspector-tab${id === 'files' ? ' is-active' : ''}`, label, { type: 'button', 'data-tab': id });
    const bg = badgeKey ? mk('span', 'badge badge-gold', '', { 'data-badge': badgeKey }, { display: 'none', marginLeft: '4px', padding: '0 5px', fontSize: '9.5px' }) : null;
    if (bg) b.append(bg);
    return [b, bg];
  };
  const [filesBtn] = mkTab('files', 'Files');
  const [tasksBtn, tasksBadge] = mkTab('tasks', 'Tasks', 'tasks');
  const [swarmBtn, swarmBadge] = mkTab('swarm', 'Swarm', 'swarm');
  const [agentsBtn, agentsBadge] = mkTab('agents', 'Agents', 'agents');
  const [toolsBtn] = mkTab('tools', 'Tools');
  tabBar.append(filesBtn, tasksBtn, swarmBtn, agentsBtn, toolsBtn);

  const body = mk('div', 'inspector-body');

  const syncTabs = () => {
    for (const [b, id] of [[filesBtn, 'files'], [tasksBtn, 'tasks'], [swarmBtn, 'swarm'], [agentsBtn, 'agents'], [toolsBtn, 'tools']]) b.classList.toggle('is-active', activeTab === id);
  };

  const setTasksCount = (n) => { const c = Math.max(0, Number(n) || 0); tasksBadge.textContent = String(c); tasksBadge.style.display = c > 0 ? 'inline-flex' : 'none'; };
  const syncAgentsBadge = () => { agentsBadge.textContent = String(liveSubAgents.length); agentsBadge.style.display = liveSubAgents.length > 0 ? 'inline-flex' : 'none'; };
  const syncSwarmBadge = () => {
    const { total, cls } = getSwarmBadgeState(liveSwarms);
    swarmBadge.className = cls;
    swarmBadge.textContent = String(total);
    swarmBadge.style.display = total > 0 ? 'inline-flex' : 'none';
  };
  const syncSwarmList = (swarms) => {
    const prev = new Map(liveSwarms);
    liveSwarms.clear();
    for (const s of swarms || []) {
      const st = String(s?.session?.status || 'RUNNING').toUpperCase();
      const hadAlert = Boolean(prev.get(s?.session?.id)?.alert) && !['COMPLETED', 'FAILED', 'ABORTED'].includes(st);
      if (s?.session?.id) liveSwarms.set(s.session.id, { status: st, alert: st === 'CONFLICT' || hadAlert });
    }
    syncSwarmBadge();
  };

  const renderTasksTab = () => renderInspectorTasksTab(body, {
    node, ctx, scope: tasksScope, statusFilter: tasksFilter,
    onScopeChange: (next) => { tasksScope = next; refresh(); },
    onFilterChange: (next) => { tasksFilter = next; refresh(); },
    onCountChange: setTasksCount, onTaskMutated,
  });

  const refresh = () => {
    syncTabs(); syncAgentsBadge(); syncSwarmBadge();
    if (activeTab === 'files') renderInspectorFilesTab(body, { ctx, modifiedFiles, scope: filesScope, onScopeChange: (next) => { filesScope = next; refresh(); } });
    else if (activeTab === 'tasks') renderTasksTab();
    else if (activeTab === 'swarm') renderInspectorSwarmSection(body, { node, ctx, onRefresh: refresh, onSwarmsLoaded: syncSwarmList });
    else if (activeTab === 'agents') renderInspectorSubAgentsTab(body, { node, ctx, liveSubAgents, onRefresh: refresh });
    else renderInspectorToolsTab(body, { node, handoffMd, ctx, onReload });
  };

  const refreshTasks = async (liveTasks) => {
    if (activeTab === 'tasks') { renderTasksTab(); return; }
    if (Array.isArray(liveTasks) && tasksScope === 'node') { setTasksCount(countActiveTasks(liveTasks)); return; }
    if (!ctx?.invokeIpc || !node?.id) return;
    try {
      const res = await ctx.invokeIpc('agentTasks:list', { mode: 'project', nodeId: node.id, scope: tasksScope });
      setTasksCount(countActiveTasks(res?.tasks));
    } catch { /* ignore background badge refresh errors */ }
  };

  for (const [b, id] of [[filesBtn, 'files'], [tasksBtn, 'tasks'], [swarmBtn, 'swarm'], [agentsBtn, 'agents'], [toolsBtn, 'tools']]) b.addEventListener('click', () => { activeTab = id; refresh(); });
  refBtn.addEventListener('click', () => { refresh(); });

  const seedConversationFiles = (transcript) => {
    modifiedFiles.clear();
    for (const [fp, meta] of extractTranscriptFiles(transcript).entries()) modifiedFiles.set(fp, meta);
    if (activeTab === 'files') refresh();
  };

  const recordModifiedFile = (filePath, diffText, toolName, action) => {
    if (!filePath) return;
    mergeConversationFile(modifiedFiles, filePath, { diffText, toolName, action });
    if (activeTab === 'files') refresh();
  };

  const recordSubAgentEvent = (payload) => {
    if (!payload) return;
    const key = payload.subagentId || payload.childNodeId || payload.runId;
    const idx = key ? liveSubAgents.findIndex((s) => (s.subagentId || s.childNodeId || s.runId) === key) : -1;
    if (payload.dismissed) {
      if (idx >= 0) liveSubAgents.splice(idx, 1);
    } else if (idx >= 0) {
      liveSubAgents[idx] = { ...liveSubAgents[idx], ...payload };
    } else {
      liveSubAgents.push({ ...payload });
    }
    syncAgentsBadge();
    if (activeTab === 'agents') refresh();
  };

  const refreshSwarms = async () => {
    if (activeTab === 'swarm') { refresh(); return; }
    if (!ctx?.invokeIpc || !node?.id) return;
    try { const res = await ctx.invokeIpc('swarm:list', { parentNodeId: node.id }); syncSwarmList(res?.swarms); } catch { /* ignore */ }
  };
  const recordSwarmEvent = (evt) => {
    if (!applySwarmEventToMap(liveSwarms, evt)) return;
    syncSwarmBadge();
    if (activeTab === 'swarm') refresh();
  };
  const unsubSwarms = subscribeSwarmEvents({ workspaceId: ctx?.state?.workspaceId, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), onEvent: recordSwarmEvent });

  drawer.append(resizer, head, tabBar, body);
  refresh();
  if (ctx?.invokeIpc && node?.id) { void refreshTasks(); void refreshSwarms(); }
  onVisibilityChange?.(defaultOpen);

  return { el: drawer, toggle, setOpen, isOpen, refresh, refreshTasks, setTasksCount, seedConversationFiles, recordModifiedFile, recordSubAgentEvent, recordSwarmEvent, dispose: unsubSwarms };
}
