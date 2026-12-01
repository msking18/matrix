/** @fileoverview Collapsible Project Node Harness right Inspector sidebar (Files, Sub-Agents, Tools & Handoff). */
import { extractTranscriptFiles, mergeConversationFile } from './harness-inspector-files.js';
import { renderInspectorFilesTab, renderInspectorSubAgentsTab, renderInspectorToolsTab } from './harness-inspector-tabs.js';

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/**
 * Builds the collapsible Project-mode right Inspector sidebar.
 * @param {Record<string, any>} opts Drawer inputs (`node`, `handoffMd`, `ctx`, `onReload`, `onVisibilityChange`).
 */
export function buildHarnessSideDrawer({ node, handoffMd, ctx, onReload, onVisibilityChange }) {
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
  const modifiedFiles = new Map();
  const liveSubAgents = [];

  const head = mk('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexShrink: '0' });
  const headBtns = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '4px' });
  const refBtn = mk('button', 'btn btn-xs btn-ghost', '↻', { type: 'button', title: 'Refresh active tab', 'aria-label': 'Refresh inspector' });
  const closeBtn = mk('button', 'modal-close', '×', { type: 'button', 'aria-label': 'Close inspector' });
  closeBtn.addEventListener('click', () => { setOpen(false); });
  headBtns.append(refBtn, closeBtn);
  head.append(mk('strong', 'mono', 'INSPECTOR', null, { fontSize: '11.5px', color: 'var(--accent-primary-bright)', letterSpacing: '0.05em' }), headBtns);

  const tabBar = mk('div', 'inspector-tabs');
  const filesBtn = mk('button', 'inspector-tab is-active', 'Files', { type: 'button' });
  const agentsBtn = mk('button', 'inspector-tab', 'Agents', { type: 'button' });
  const agentsBadge = mk('span', 'badge badge-gold', '', null, { display: 'none', marginLeft: '4px', padding: '0 5px', fontSize: '9.5px' });
  agentsBtn.append(agentsBadge);
  const toolsBtn = mk('button', 'inspector-tab', 'Tools', { type: 'button' });
  tabBar.append(filesBtn, agentsBtn, toolsBtn);

  const body = mk('div', 'inspector-body');

  const syncTabs = () => {
    filesBtn.classList.toggle('is-active', activeTab === 'files');
    agentsBtn.classList.toggle('is-active', activeTab === 'agents');
    toolsBtn.classList.toggle('is-active', activeTab === 'tools');
  };

  const syncAgentsBadge = () => {
    agentsBadge.textContent = String(liveSubAgents.length);
    agentsBadge.style.display = liveSubAgents.length > 0 ? 'inline-flex' : 'none';
  };

  const refresh = () => {
    syncTabs();
    syncAgentsBadge();
    if (activeTab === 'files') renderInspectorFilesTab(body, { ctx, modifiedFiles, scope: filesScope, onScopeChange: (next) => { filesScope = next; refresh(); } });
    else if (activeTab === 'agents') renderInspectorSubAgentsTab(body, { node, ctx, liveSubAgents, onRefresh: refresh });
    else renderInspectorToolsTab(body, { node, handoffMd, ctx, onReload });
  };

  filesBtn.addEventListener('click', () => { activeTab = 'files'; refresh(); });
  agentsBtn.addEventListener('click', () => { activeTab = 'agents'; refresh(); });
  toolsBtn.addEventListener('click', () => { activeTab = 'tools'; refresh(); });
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

  drawer.append(resizer, head, tabBar, body);
  refresh();
  onVisibilityChange?.(defaultOpen);

  return { el: drawer, toggle, setOpen, isOpen, refresh, seedConversationFiles, recordModifiedFile, recordSubAgentEvent };
}
