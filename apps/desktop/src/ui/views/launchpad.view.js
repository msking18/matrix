/** @fileoverview Perspective 0: Warm Obsidian Glass Project Launchpad & Workspace Command Hub. */
import { attachBrowseButton } from '../components/folder-picker-modal.js';
import { buildWorkspaceBuckets, createImpromptuCard, createWorkspacesCard } from '../components/launchpad-lists.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const el = (tag, cls, text, props, style) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (style) Object.assign(n.style, style);
  return n;
};
const svgIcon = (paths, size = 16) => {
  const s = document.createElementNS(SVG_NS, 'svg');
  Object.entries({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => s.setAttribute(k, String(v)));
  paths.forEach((d) => { const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', d); s.appendChild(p); });
  return s;
};
const field = (label, ctrl) => { const w = el('div'); w.append(el('label', 'field-label', label), ctrl); return w; };
const mkIn = (type, cls, props, style) => el('input', cls, null, { type, ...props }, style);
const baseName = (dir) => String(dir || '').split(/[\\/]/).filter(Boolean).pop() || String(dir || '');
const fmtGpu = (hw) => {
  const g = Array.isArray(hw?.gpus) && hw.gpus[0];
  if (g) return `${Math.round(g.utilizationPct ?? 0)}% · ${Math.round(g.vramUsedMb ?? 0)}/${Math.round(g.vramTotalMb ?? 0)} MB`;
  return hw ? `CPU ${Math.round(hw.cpuUtilizationPct ?? 0)}% · ${Math.round(hw.ramUsedMb ?? 0)} MB` : 'Telemetry idle';
};

async function openProjectAndNavigate(ctx, btn, payload, msg) {
  if (btn) btn.disabled = true;
  try {
    const res = await ctx.invokeIpc('project:openOrCreate', payload);
    if (ctx.switchWorkspace && (res?.workspaceDir || res?.workspaceId)) await ctx.switchWorkspace(res.workspaceDir || res.workspaceId, { view: 'dag', force: true });
    else { ctx.applyWorkspaceContext?.(res); await ctx.refreshWorkspaceHealth?.(); await ctx.switchView?.('dag'); }
    ctx.showToast?.(msg || `Opened ${res?.workspaceName || res?.workspaceDir || 'workspace'}`);
  } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (btn) btn.disabled = false; }
}

function buildBentoCard(title, badgeText, badgeCls, bodyNodes, submitLabel, submitCls, onSubmit) {
  const form = el('form', 'bento-card'), head = el('div', 'card-header', null, null, { marginBottom: '2px' });
  head.append(el('h3', 'card-title', title, null, { color: 'var(--text-primary)', fontSize: '12.5px', textTransform: 'none', letterSpacing: '-0.01em' }), el('span', `badge ${badgeCls} mono`, badgeText));
  const btn = el('button', `btn ${submitCls}`, submitLabel, { type: 'submit' }, { marginTop: 'auto', width: '100%' });
  form.append(head, ...bodyNodes, btn);
  form.addEventListener('submit', (e) => { e.preventDefault(); void onSubmit(btn); });
  return form;
}

function renderHeroBanner(ctx) {
  const st = ctx?.state || {}, dir = st.workspaceDir || '', hasWs = Boolean(dir), name = hasWs ? (st.workspaceName || baseName(dir)) : 'No Project Open';
  const fileCount = Array.isArray(st.workspaceFiles) ? st.workspaceFiles.length : 0;
  const convCount = Array.isArray(st.conversations) ? st.conversations.length : 0;
  const dailySpend = Number(st.finops?.totals?.dailySpendUsd ?? 0);
  const hero = el('section', 'launchpad-hero');
  hero.append(el('div', 'launchpad-hero-glow'));

  const left = el('div', null, null, null, { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: '0', position: 'relative', zIndex: '1' });
  const idRow = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '12px', minWidth: '0' });
  const iconBox = el('div', 'hero-icon-box');
  iconBox.append(svgIcon(['M12 2v4', 'M12 18v4', 'M4.93 4.93l2.83 2.83', 'M16.24 16.24l2.83 2.83', 'M2 12h4', 'M18 12h4', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'], 22));
  const pills = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: '0' });
  pills.append(el('h2', 'view-title', name, null, { fontSize: '18px' }), el('span', `badge ${hasWs ? 'badge-openai' : 'badge-gold'} mono`, hasWs ? 'ACTIVE CURRENT' : 'NO WORKSPACE'));
  if (hasWs) pills.append(el('span', 'badge mono', st.vcsKind || 'git'), el('span', 'badge mono', `${fileCount} indexed files`));
  idRow.append(iconBox, pills);

  const pathPill = el('div', 'hero-path-pill');
  pathPill.append(el('span', 'mono', hasWs ? dir : 'Select a recent project below, create a new project, or start a Quick Impromptu Chat.', null, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0' }));
  const copyBtn = el('button', 'btn btn-sm btn-ghost', null, { type: 'button', title: 'Copy Path' }, { padding: '2px 6px' });
  copyBtn.append(svgIcon(['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'], 13));
  copyBtn.addEventListener('click', async () => {
    if (!dir) return;
    try { await navigator.clipboard?.writeText(dir); ctx.showToast?.('Workspace path copied'); }
    catch { ctx.showToast?.('Clipboard unavailable', 'error'); }
  });
  if (hasWs) pathPill.append(copyBtn); left.append(idRow, pathPill);

  const stats = el('div', 'hero-stat-grid', null, null, { position: 'relative', zIndex: '1' });
  for (const [lbl, val, clr] of [
    ['Conversations', `${convCount} active`, 'var(--accent-primary-bright)'], ['Indexed Files', `${fileCount} files`, 'var(--text-primary)'],
    ["Today's Spend", `$${dailySpend.toFixed(4)}`, 'var(--accent-openai)'], ['Active GPU / VRAM', fmtGpu(st.hardware), 'var(--text-primary)'],
  ]) {
    const box = el('div', 'hero-stat-box');
    box.append(el('div', 'kpi-label', lbl), el('div', 'mono', val, null, { fontSize: '13px', fontWeight: '700', color: clr }));
    stats.append(box);
  }

  const resumeBtn = el('button', 'btn btn-primary', null, { type: 'button' }, { padding: '10px 14px', justifyContent: 'space-between', gap: '10px', position: 'relative', zIndex: '1' });
  resumeBtn.append(el('span', null, hasWs ? 'Resume Conversation Graph →' : '⚡ Start Quick Chat →'), el('kbd', 'rail-key', hasWs ? 'Ctrl+1' : 'Quick', null, { background: 'rgba(20,13,2,0.2)', color: '#140D02', borderColor: 'rgba(20,13,2,0.3)' }));
  resumeBtn.addEventListener('click', () => { if (hasWs) void ctx?.switchView?.('dag'); else document.getElementById('new-quick-chat-btn')?.click(); });
  hero.append(left, stats, resumeBtn);
  return hero;
}

function renderBentoGrid(ctx) {
  const dir = ctx?.state?.workspaceDir || '', defaultParent = ctx?.state?.settings?.defaultProjectsDir || dir, grid = el('section', 'bento-grid-3');
  const nameIn = mkIn('text', 'input mono', { placeholder: 'my-agent-app', required: true });
  const parentIn = mkIn('text', 'input mono', { value: defaultParent, placeholder: 'D:\\Projects or /workspace', required: true });
  const gitCb = mkIn('checkbox', null, { checked: true });
  const gitRow = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
  gitRow.append(el('span', 'mono', 'Initialize Git Repository', null, { fontSize: '11.5px' }), gitCb);
  const newCard = buildBentoCard('Initialize New Project', '+ NEW', 'badge-gold', [field('Project Name', nameIn), field('Parent Directory', attachBrowseButton(ctx, parentIn, { title: 'Select Parent Directory' })), gitRow], 'Create & Launch Graph →', 'btn-primary', async (btn) => {
    const name = nameIn.value.trim(), path = parentIn.value.trim();
    if (name && path) await openProjectAndNavigate(ctx, btn, { mode: 'NEW', path, name, initGit: gitCb.checked }, `Created project "${name}"`);
  });

  const localIn = mkIn('text', 'input mono', { value: dir, placeholder: 'D:\\Projects\\existing-app', required: true });
  const stackRow = el('div', null, null, null, { display: 'flex', flexWrap: 'wrap', gap: '6px' });
  const paintStack = (tags) => stackRow.replaceChildren(...(Array.isArray(tags) && tags.length ? tags : ['No manifests detected']).map((t) => el('span', 'pill mono', t, null, { fontSize: '10px' })));
  paintStack(ctx?.state?.detectedStack);
  const probeStack = async (p) => { try { const r = await ctx?.invokeIpc?.('workspace:detectStack', { dirPath: p }); if (r?.tags) paintStack(r.tags); } catch { /* ignore */ } };
  let stackTimer = null;
  localIn.addEventListener('input', () => { clearTimeout(stackTimer); stackTimer = setTimeout(() => void probeStack(localIn.value.trim()), 250); });
  if (dir && !ctx?.state?.detectedStack?.length) void probeStack(dir);
  const localCard = buildBentoCard('Open Local Workspace', 'LOCAL', 'badge-gemini', [field('Local Folder Path', attachBrowseButton(ctx, localIn, { title: 'Select Local Workspace' })), field('Detected Stack', stackRow)], 'Open Local Workspace →', '', async (btn) => { if (localIn.value.trim()) await openProjectAndNavigate(ctx, btn, { mode: 'LOCAL', path: localIn.value.trim() }, `Opened workspace ${baseName(localIn.value.trim())}`); });

  const protoHints = { HTTPS: 'https://github.com/org/repo.git', SSH: 'git@github.com:org/repo.git', gh: 'gh repo clone org/repo' };
  const urlIn = mkIn('text', 'input mono', { placeholder: protoHints.HTTPS, required: true });
  const destIn = mkIn('text', 'input mono', { placeholder: 'D:\\Projects\\cloned-repo', required: true });
  const protoWrap = el('div', 'protocol-pills');
  const protoBtns = Object.keys(protoHints).map((proto, idx) => {
    const b = el('button', `protocol-pill${idx === 0 ? ' is-active' : ''}`, proto, { type: 'button' });
    b.addEventListener('click', () => { urlIn.placeholder = protoHints[proto]; protoBtns.forEach((p) => p.classList.toggle('is-active', p === b)); });
    protoWrap.append(b); return b;
  });
  const urlHead = el('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' });
  urlHead.append(el('label', 'field-label', 'Remote Git URL', null, { marginBottom: '0' }), protoWrap);
  const urlField = el('div'); urlField.append(urlHead, urlIn);
  const cloneCard = buildBentoCard('Clone Remote Repo', 'REMOTE', 'badge-openrouter', [urlField, field('Destination Path', attachBrowseButton(ctx, destIn, { title: 'Select Clone Destination' }))], 'Clone & Initialize →', '', async (btn) => {
    const remoteUrl = urlIn.value.trim(), path = destIn.value.trim();
    if (remoteUrl && path) await openProjectAndNavigate(ctx, btn, { mode: 'REMOTE', remoteUrl, path }, `Cloned ${baseName(path)}`);
  });

  grid.append(newCard, localCard, cloneCard);
  return grid;
}

function renderRegistrySection(ctx, filterInput, regData, impData, onRefresh) {
  const buckets = buildWorkspaceBuckets(ctx, regData);
  const impArchived = Array.isArray(impData?.archived) ? impData.archived : [];
  const archivedTotal = impArchived.length + buckets.archived.length;
  let viewMode = ctx?.state?.launchpadViewMode === 'archived' ? 'archived' : 'active';

  const barRow = el('div', 'view-header');
  const modeBar = el('div', 'subtab-bar', null, { role: 'tablist', 'aria-label': 'Launchpad view mode' });
  const activePill = el('button', `subtab-btn${viewMode === 'active' ? ' is-active' : ''}`, 'Active', { type: 'button' });
  const archPill = el('button', `subtab-btn${viewMode === 'archived' ? ' is-active' : ''}`, `Archived (${archivedTotal})`, { type: 'button' });
  modeBar.append(activePill, archPill);
  barRow.append(el('div', 'mono secondary', 'Global Impromptu Chats & Registered Workspaces', null, { fontSize: '11.5px' }), modeBar);

  const impromptu = createImpromptuCard(ctx, impData, onRefresh);
  const workspaces = createWorkspacesCard(ctx, buckets, onRefresh, openProjectAndNavigate);
  const repaint = () => {
    const q = filterInput?.value || '';
    impromptu.render(viewMode, q);
    workspaces.render(viewMode, q);
  };
  const setMode = (next) => {
    viewMode = next;
    if (ctx?.state) ctx.state.launchpadViewMode = next;
    activePill.classList.toggle('is-active', next === 'active');
    archPill.classList.toggle('is-active', next === 'archived');
    repaint();
  };
  activePill.addEventListener('click', () => setMode('active'));
  archPill.addEventListener('click', () => setMode('archived'));
  filterInput?.addEventListener('input', repaint);
  repaint();
  return [barRow, impromptu.card, workspaces.card];
}

/** Mounts the Perspective 0 Warm Obsidian Glass Project Launchpad into `container`. */
export async function mountLaunchpadView(container, ctx) {
  const [regRes, impRes] = await Promise.allSettled([
    ctx?.invokeIpc?.('workspace:listRegistry', { includeArchived: true }),
    ctx?.invokeIpc?.('impromptu:list', { includeArchived: true }),
  ]);
  const regData = regRes.status === 'fulfilled' && regRes.value ? regRes.value : { active: [], archived: [] };
  const impData = impRes.status === 'fulfilled' && impRes.value ? impRes.value : { active: [], archived: [] };

  const root = el('div', 'view-stack'), header = el('div', 'view-header'), left = el('div');
  left.append(el('div', 'mono', 'Workspace Command Hub / Ctrl+0', null, { fontSize: '10.5px', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--accent-primary)', marginBottom: '2px' }), el('h1', 'view-title', 'PROJECT LAUNCHPAD', null, { fontSize: '20px', letterSpacing: '-0.02em' }));
  const right = el('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' });
  const filterIn = mkIn('text', 'input mono', { placeholder: 'Filter impromptu & workspaces...' }, { width: '240px', fontSize: '12px' });
  const syncBtn = el('button', 'btn btn-sm', null, { type: 'button' });
  syncBtn.append(svgIcon(['M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5', 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16', 'M16 16h5v5'], 13), el('span', null, 'Sync All'));
  const refresh = () => mountLaunchpadView(container, ctx);
  syncBtn.addEventListener('click', async () => {
    syncBtn.disabled = true;
    await Promise.allSettled([ctx?.refreshWorkspaceHealth?.(), ctx?.refreshTopTelemetry?.()]);
    await refresh();
  });
  right.append(filterIn, syncBtn); header.append(left, right);
  root.append(header, renderHeroBanner(ctx), renderBentoGrid(ctx), ...renderRegistrySection(ctx, filterIn, regData, impData, refresh));
  container.replaceChildren(root);
}
