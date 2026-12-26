/** @fileoverview Collapsible Node Harness right Inspector sidebar (Files, Tasks, Swarm, Agents, Tools & Handoff). */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { extractTranscriptFiles, mergeConversationFile } from './harness-inspector-files.js';
import { renderInspectorFilesTab, renderInspectorSubAgentsTab, renderInspectorToolsTab } from './harness-inspector-tabs.js';
import { renderInspectorProcessesTab } from './inspector-processes-tab.js';
import { openTerminalPopupModal } from '../modals/terminal-popup-modal.js';
import { applySwarmEventToMap, getSwarmBadgeState, renderInspectorSwarmSection, subscribeSwarmEvents } from './inspector-swarm-panel.js';
import { countActiveTasks, renderInspectorTasksTab } from './inspector-tasks-tab.js';

/** Builds the collapsible Project & Quick Chat right Inspector sidebar. */
export function buildHarnessSideDrawer({ mode = 'project', node, conv, handoffMd, ctx, deferInitialRefresh = false, onReload, onMentionPath, onVisibilityChange, onTaskMutated, onSubAgentMutated, onSyncSubAgents }) {
  const isProj = mode === 'project';
  const defaultOpen = typeof window !== 'undefined' ? window.innerWidth >= 1200 : false;
  const drawer = h('aside', {
    className: `harness-side-drawer${defaultOpen ? '' : ' is-hidden'}`,
    'aria-label': 'Node Inspector',
  });
  const WIDTH_KEY = 'matrix:inspector-width';
  const clampWidth = (w) => {
    const maxW = typeof window !== 'undefined' ? Math.max(280, Math.floor(window.innerWidth * 0.4)) : 560;
    return Math.max(260, Math.min(maxW, Math.round(Number(w) || 300)));
  };
  try {
    const savedW = typeof localStorage !== 'undefined' ? Number(localStorage.getItem(WIDTH_KEY)) : 0;
    if (savedW > 0) drawer.style.width = `${clampWidth(savedW)}px`;
  } catch { /* ignore storage errors */ }

  const resizer = h('div', { className: 'inspector-resizer', role: 'separator', title: 'Drag to resize Inspector (max 40%)' });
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
  const onWindowResize = () => {
    if (drawer.isConnected && drawer.style.width) drawer.style.width = `${clampWidth(parseFloat(drawer.style.width))}px`;
  };
  if (typeof window !== 'undefined') window.addEventListener('resize', onWindowResize);

  const setOpen = (open) => {
    drawer.classList.toggle('is-hidden', !open);
    onVisibilityChange?.(Boolean(open));
    return Boolean(open);
  };
  const isOpen = () => !drawer.classList.contains('is-hidden');
  const toggle = () => setOpen(!isOpen());

  let activeTab = 'files';
  let filesScope = 'chat';
  let tasksScope = isProj ? 'node' : 'node';
  let tasksFilter = 'all';
  let showAllProcesses = false;
  let showAllAgents = false;
  const modifiedFiles = new Map();
  const filesTreeState = { expanded: new Set(), cache: new Map(), showHidden: true, initializedRoots: false };
  const liveSubAgents = [];
  const liveSwarms = new Map();

  const refBtn = h('button', { className: 'mx-icon-btn', type: 'button', title: 'Refresh active tab', 'aria-label': 'Refresh inspector' }, icon('refresh', { size: 16 }));
  const closeBtn = h('button', { className: 'mx-icon-btn', type: 'button', title: 'Close inspector', 'aria-label': 'Close inspector', onClick: () => setOpen(false) }, icon('close', { size: 16 }));
  const activeLabelEl = h('span', { className: 'inspector-active-label', 'data-active-tab-label': '' }, 'Files');
  const head = h('div', { className: 'inspector-head' },
    h('div', { className: 'inspector-head-title' },
      h('strong', { className: 'mx-sec-title' }, 'Inspector'),
      h('span', { className: 'inspector-head-sep', 'aria-hidden': 'true' }, '/'),
      activeLabelEl,
    ),
    h('div', { className: 'mx-inline-actions' }, refBtn, closeBtn),
  );

  const mkTab = (id, label, iconName, badgeKey) => {
    const bgCls = `mx-tabular inspector-tab-count${badgeKey === 'processes' ? ' inspector-tab-count--live' : ''}`;
    const bg = badgeKey ? h('span', { className: bgCls, 'data-badge': badgeKey, hidden: true }) : null;
    const b = h('button', {
      className: `inspector-tab${id === 'files' ? ' is-active' : ''}`,
      type: 'button',
      'data-tab': id,
      'aria-label': label,
      'aria-selected': id === 'files' ? 'true' : 'false',
      title: label,
    }, icon(iconName, { size: 16 }), bg);
    return [b, bg];
  };
  const [filesBtn] = mkTab('files', 'Files', 'folder');
  const [tasksBtn, tasksBadge] = mkTab('tasks', 'Tasks', 'done', 'tasks');
  const [procBtn, procBadge] = mkTab('processes', 'Processes', 'terminal', 'processes');
  const [swarmBtn, swarmBadge] = mkTab('swarm', 'Swarm', 'swarm', 'swarm');
  const [agentsBtn, agentsBadge] = mkTab('agents', 'Agents', 'automation', 'agents');
  const [toolsBtn] = mkTab('tools', 'Tools', 'tools');
  const tabDefs = isProj
    ? [[filesBtn, 'files', 'Files'], [tasksBtn, 'tasks', 'Tasks'], [procBtn, 'processes', 'Processes'], [swarmBtn, 'swarm', 'Swarm'], [agentsBtn, 'agents', 'Agents'], [toolsBtn, 'tools', 'Tools']]
    : [[filesBtn, 'files', 'Files'], [tasksBtn, 'tasks', 'Tasks'], [procBtn, 'processes', 'Processes'], [agentsBtn, 'agents', 'Agents'], [toolsBtn, 'tools', 'Tools']];
  const tabBar = h('div', { className: 'inspector-tabs', role: 'tablist', 'aria-label': 'Inspector sections' }, tabDefs.map(([b]) => b));
  const body = h('div', { className: 'inspector-body' });

  const syncTabs = () => {
    for (const [b, id, label] of tabDefs) {
      const isAct = activeTab === id;
      b.classList.toggle('is-active', isAct);
      b.setAttribute?.('aria-selected', isAct ? 'true' : 'false');
      if (isAct) activeLabelEl.textContent = label;
    }
  };

  const setTasksCount = (n) => {
    const c = Math.max(0, Number(n) || 0);
    tasksBadge.textContent = String(c); tasksBadge.hidden = c <= 0; tasksBadge.style.display = c > 0 ? 'inline-flex' : 'none';
    tasksBtn.title = c > 0 ? `Tasks (${c} active)` : 'Tasks';
  };
  let procPollTimer = 0;
  const setProcessesCount = (n) => {
    const c = Math.max(0, Number(n) || 0);
    procBadge.textContent = String(c); procBadge.hidden = c <= 0; procBadge.style.display = c > 0 ? 'inline-flex' : 'none';
    procBtn.title = c > 0 ? `Processes (${c} running)` : 'Processes';
    if (procPollTimer) { clearTimeout(procPollTimer); procPollTimer = 0; }
    if (c > 0 && activeTab === 'processes' && drawer.isConnected !== false) {
      procPollTimer = setTimeout(() => { procPollTimer = 0; if (activeTab === 'processes' && drawer.isConnected !== false) refresh(); }, 2000);
    }
  };
  const syncAgentsBadge = () => {
    const c = liveSubAgents.length;
    agentsBadge.textContent = String(c); agentsBadge.hidden = c <= 0; agentsBadge.style.display = c > 0 ? 'inline-flex' : 'none';
    agentsBtn.title = c > 0 ? `Agents (${c})` : 'Agents';
  };
  const syncSwarmBadge = () => {
    const { total, cls } = getSwarmBadgeState(liveSwarms);
    swarmBadge.className = `mx-tabular inspector-tab-count ${cls}`;
    swarmBadge.textContent = String(total);
    swarmBadge.hidden = total <= 0;
    swarmBadge.style.display = total > 0 ? 'inline-flex' : 'none';
    swarmBtn.title = total > 0 ? `Swarm (${total} active)` : 'Swarm';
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
    mode, node, conversationId: conv?.id, ctx, scope: tasksScope, statusFilter: tasksFilter,
    onScopeChange: (next) => { tasksScope = next; refresh(); },
    onFilterChange: (next) => { tasksFilter = next; refresh(); },
    onCountChange: setTasksCount, onTaskMutated,
  });

  const refresh = () => {
    syncTabs(); syncAgentsBadge(); syncSwarmBadge();
    if (activeTab === 'files') renderInspectorFilesTab(body, { ctx, modifiedFiles, scope: filesScope, treeState: filesTreeState, onMentionPath, conversationId: mode === 'quick_chat' ? conv?.id : undefined, onScopeChange: (next) => { filesScope = next; refresh(); } });
    else if (activeTab === 'tasks') renderTasksTab();
    else if (activeTab === 'processes') renderInspectorProcessesTab(body, { ctx, nodeId: isProj ? node?.id : conv?.id, showAll: showAllProcesses, onToggleShowAll: (v) => { showAllProcesses = v; refresh(); }, onOpenTerminal: (taskId) => openTerminalPopupModal(ctx, { taskId, onMutated: refresh }), onSyncCount: setProcessesCount });
    else if (activeTab === 'swarm' && isProj) renderInspectorSwarmSection(body, { node, ctx, onRefresh: refresh, onSwarmsLoaded: syncSwarmList });
    else if (activeTab === 'agents') renderInspectorSubAgentsTab(body, { node: isProj ? node : { id: conv?.id }, ctx, liveSubAgents, showAll: showAllAgents, onToggleShowAll: (v) => { showAllAgents = v; refresh(); }, onRefresh: refresh, onSubAgentMutated, onSyncSubAgents });
    else renderInspectorToolsTab(body, { node: node || { id: conv?.id, data: {} }, handoffMd, ctx, onReload });
  };

  const refreshTasks = async (liveTasks) => {
    if (activeTab === 'tasks') { renderTasksTab(); return; }
    if (Array.isArray(liveTasks) && tasksScope === 'node') { setTasksCount(countActiveTasks(liveTasks)); return; }
    const targetId = isProj ? node?.id : conv?.id;
    if (!ctx?.invokeIpc || !targetId) return;
    try {
      const res = await ctx.invokeIpc('agentTasks:list', isProj ? { mode: 'project', nodeId: targetId, scope: tasksScope } : { mode: 'quick_chat', conversationId: targetId, scope: 'node' });
      setTasksCount(countActiveTasks(res?.tasks));
    } catch { /* ignore background badge refresh errors */ }
  };

  for (const [b, id] of tabDefs) b.addEventListener('click', () => { activeTab = id; refresh(); });
  refBtn.addEventListener('click', () => { if (activeTab === 'files') filesTreeState.cache.clear(); refresh(); });

  const seedConversationFiles = (transcript) => {
    modifiedFiles.clear();
    for (const [fp, meta] of extractTranscriptFiles(transcript).entries()) modifiedFiles.set(fp, meta);
    if (activeTab === 'files') refresh();
  };

  let filesRefreshTimer = 0;
  const recordModifiedFile = (filePath, diffText, toolName, action) => {
    if (!filePath) return;
    mergeConversationFile(modifiedFiles, filePath, { diffText, toolName, action });
    if (activeTab !== 'files') return;
    if (filesScope === 'workspace' && toolName === 'read_file') return;
    if (filesRefreshTimer) return;
    const delay = filesScope === 'workspace' ? 600 : 200;
    filesRefreshTimer = setTimeout(() => {
      filesRefreshTimer = 0;
      if (drawer.isConnected !== false && activeTab === 'files') refresh();
    }, delay);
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
    if (!ctx?.invokeIpc || !isProj || !node?.id) return;
    try { const res = await ctx.invokeIpc('swarm:list', { parentNodeId: node.id }); syncSwarmList(res?.swarms); } catch { /* ignore */ }
  };
  const recordSwarmEvent = (evt) => {
    if (!applySwarmEventToMap(liveSwarms, evt)) return;
    syncSwarmBadge();
    if (activeTab === 'swarm') refresh();
  };
  const unsubSwarms = isProj
    ? subscribeSwarmEvents({ workspaceId: ctx?.state?.workspaceId, hasSharedStream: Boolean(ctx?.state?.daemonSseActive), onEvent: recordSwarmEvent })
    : () => {};

  const refreshProcesses = async () => {
    if (activeTab === 'processes') { refresh(); return; }
    try {
      const api = typeof window !== 'undefined' ? window.matrixApi : null;
      const targetId = isProj ? node?.id : conv?.id;
      const filter = targetId ? { nodeId: targetId } : undefined;
      const res = typeof api?.tasksList === 'function' ? await api.tasksList(filter) : await ctx?.invokeIpc?.('tasks:list', filter);
      const tasks = Array.isArray(res) ? res : (Array.isArray(res?.tasks) ? res.tasks : []);
      setProcessesCount(tasks.filter((t) => String(t?.status || '').toLowerCase() === 'running').length);
    } catch { /* ignore background badge refresh errors */ }
  };

  drawer.append(resizer, head, tabBar, body);
  if (!deferInitialRefresh) refresh();
  if (ctx?.invokeIpc && (isProj ? node?.id : conv?.id)) { void refreshTasks(); void refreshSwarms(); void refreshProcesses(); }
  onVisibilityChange?.(defaultOpen);

  const onTaskEvt = () => { if (drawer.isConnected !== false) void refreshProcesses(); };
  if (typeof window !== 'undefined') window.addEventListener('matrix:task-updated', onTaskEvt);

  return { el: drawer, toggle, setOpen, isOpen, refresh, refreshTasks, setTasksCount, seedConversationFiles, recordModifiedFile, recordSubAgentEvent, recordSwarmEvent, dispose: () => { unsubSwarms(); if (typeof window !== 'undefined') { window.removeEventListener('resize', onWindowResize); window.removeEventListener('matrix:task-updated', onTaskEvt); } if (filesRefreshTimer) clearTimeout(filesRefreshTimer); if (procPollTimer) clearTimeout(procPollTimer); } };
}
