/** @fileoverview Section renderers for Workspace Settings (Permissions, Folders, Rules/Skills/MCP, Governance). */
import { attachBrowseButton } from './folder-picker-modal.js';

const PRESETS = [
  ['read-only', 'Read-Only', 'Allow reads; deny writes, shell, & code exec; ask for sub-agents.'],
  ['supervised', 'Supervised', 'Allow reads & sub-agents; prompt inline before writes, shell, or code exec.'],
  ['autonomous', 'Autonomous', 'Allow all workspace tools automatically within sandbox containment.'],
];
const PRESET_MAP = {
  'read-only': { fileRead: 'allow', fileWrite: 'deny', terminalExec: 'deny', codeExec: 'deny', subAgentSpawn: 'ask' },
  supervised: { fileRead: 'allow', fileWrite: 'ask', terminalExec: 'ask', codeExec: 'ask', subAgentSpawn: 'allow' },
  autonomous: { fileRead: 'allow', fileWrite: 'allow', terminalExec: 'allow', codeExec: 'allow', subAgentSpawn: 'allow' },
};
const CAPABILITIES = [
  ['fileRead', 'File Read & Search', 'read_file, list_files, search_files'],
  ['fileWrite', 'File Write & Edit', 'write_file, edit_file'],
  ['terminalExec', 'Terminal Command Execution', 'run_shell (Tier-4 AST sandbox)'],
  ['codeExec', 'Code & MCP Execution', 'External MCP & code execution tools'],
  ['subAgentSpawn', 'Sub-Agent Spawning', 'spawn_subagent delegation'],
];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};

/** Renders Permissions & Presets tab. */
export function renderPermissionsSection(host, draft, markDirty) {
  const presetCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  presetCard.append(el('h3', 'card-title', 'Permission Presets'));
  const grid = el('div', 'ws-preset-grid');
  const redraw = () => renderPermissionsSection(host, draft, markDirty);
  for (const [id, title, desc] of PRESETS) {
    const b = el('button', `ws-preset-card${draft.preset === id ? ' is-active' : ''}`, null, { type: 'button' });
    b.append(el('strong', 'mono', title), el('span', 'muted', desc, null, { fontSize: '11px' }));
    b.addEventListener('click', () => { draft.preset = id; draft.permissions = { ...PRESET_MAP[id] }; markDirty(); redraw(); });
    grid.append(b);
  }
  presetCard.append(grid);

  const capCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  capCard.append(el('h3', 'card-title', `Per-Capability Policy (${draft.preset})`));
  for (const [key, label, hint] of CAPABILITIES) {
    const row = el('div', 'ws-perm-row');
    const left = el('div');
    left.append(el('div', null, label, null, { fontWeight: '600', fontSize: '12px' }), el('div', 'mono muted', hint, null, { fontSize: '10.5px' }));
    const seg = el('div', 'filter-pills');
    for (const mode of ['allow', 'ask', 'deny']) {
      const btn = el('button', `filter-pill${draft.permissions[key] === mode ? ' is-active' : ''}`, mode.toUpperCase(), { type: 'button' });
      btn.addEventListener('click', () => { draft.permissions[key] = mode; draft.preset = 'custom'; markDirty(); redraw(); });
      seg.append(btn);
    }
    row.append(left, seg);
    capCard.append(row);
  }
  host.replaceChildren(presetCard, capCard);
}

/** Renders Project Folders (included/excluded subdirs + external folders) tab. */
export function renderFoldersSection(host, draft, availableSubdirs, ctx, markDirty) {
  const folders = draft.folders || (draft.folders = { includedSubdirs: [], excludedSubdirs: [], externalFolders: [] });
  const redraw = () => renderFoldersSection(host, draft, availableSubdirs, ctx, markDirty);

  const subCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  subCard.append(el('h3', 'card-title', 'Workspace Subdirectories (Include / Exclude)'), el('div', 'muted', 'If no folders are explicitly marked Included, all non-excluded workspace directories are accessible.', null, { fontSize: '11px' }));
  const subList = el('div', 'ws-folder-list');
  const allSubs = Array.from(new Set([...(availableSubdirs || []), ...(folders.includedSubdirs || []), ...(folders.excludedSubdirs || [])])).sort();
  if (!allSubs.length) subList.append(el('div', 'muted mono', 'No subdirectories found.', null, { fontSize: '11px' }));
  for (const dir of allSubs) {
    const row = el('div', 'ws-perm-row');
    row.append(el('span', 'mono', dir, null, { fontSize: '11.5px' }));
    const seg = el('div', 'filter-pills');
    const state = folders.excludedSubdirs.includes(dir) ? 'exclude' : folders.includedSubdirs.includes(dir) ? 'include' : 'default';
    for (const [m, lbl] of [['default', 'Default'], ['include', 'Include'], ['exclude', 'Exclude']]) {
      const b = el('button', `filter-pill${state === m ? ' is-active' : ''}`, lbl, { type: 'button' });
      b.addEventListener('click', () => {
        folders.includedSubdirs = folders.includedSubdirs.filter((x) => x !== dir);
        folders.excludedSubdirs = folders.excludedSubdirs.filter((x) => x !== dir);
        if (m === 'include') folders.includedSubdirs.push(dir);
        if (m === 'exclude') folders.excludedSubdirs.push(dir);
        markDirty(); redraw();
      });
      seg.append(b);
    }
    row.append(seg); subList.append(row);
  }
  subCard.append(subList);

  const extCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  extCard.append(el('h3', 'card-title', 'External Folders Included in Project Scope'));
  const extIn = el('input', 'input mono', null, { type: 'text', placeholder: 'Add external folder path (e.g. D:\\Shared\\libs)' });
  const addRow = el('div', 'browse-row');
  const addBtn = el('button', 'btn btn-sm btn-primary', '+ Add Folder', { type: 'button' });
  addBtn.addEventListener('click', () => {
    const v = extIn.value.trim(); if (!v) return;
    if (!folders.externalFolders.includes(v)) folders.externalFolders.push(v);
    extIn.value = ''; markDirty(); redraw();
  });
  addRow.append(attachBrowseButton(ctx, extIn, { title: 'Select External Folder' }), addBtn);
  const extList = el('div', 'ws-folder-list');
  if (!folders.externalFolders.length) extList.append(el('div', 'muted mono', 'No external folders added.', null, { fontSize: '11px' }));
  for (const fp of folders.externalFolders) {
    const row = el('div', 'ws-perm-row');
    const rm = el('button', 'btn btn-sm btn-danger', 'Remove', { type: 'button' });
    rm.addEventListener('click', () => { folders.externalFolders = folders.externalFolders.filter((x) => x !== fp); markDirty(); redraw(); });
    row.append(el('span', 'mono', fp, null, { fontSize: '11.5px', wordBreak: 'break-all' }), rm);
    extList.append(row);
  }
  extCard.append(addRow, extList);
  host.replaceChildren(subCard, extCard);
}

/** Renders active Rules, Skills & MCP servers employed in this project. */
export function renderRulesSkillsSection(host, draft, catalog, markDirty) {
  const card = el('div', 'card view-stack', null, null, { minHeight: '0' });
  const search = el('input', 'input', null, { type: 'search', placeholder: 'Filter rules, skills, or MCP servers...' });
  const listHost = el('div', 'view-stack');
  const groups = [
    ['Rules', 'disabledRules', (catalog?.rules || []).map((r) => ({ key: `${r.scope}:${r.sourceName}`, name: r.sourceName, badge: r.scope }))],
    ['Skills (SKILL.md)', 'disabledSkills', (catalog?.skills || []).map((s) => ({ key: `${s.source}:${s.name}`, name: s.name, badge: s.source }))],
    ['MCP Servers', 'disabledMcpServers', (catalog?.mcpServers || []).map((m) => ({ key: m.serverId, name: m.serverId, badge: m.scope || 'mcp' }))],
  ];
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    const nodes = [];
    for (const [title, field, items] of groups) {
      const dis = new Set(draft[field] || []);
      const activeCount = items.filter((i) => !dis.has(i.key)).length;
      nodes.push(el('div', 'inspector-dir-hdr', `${title} (${activeCount} active / ${items.length} total)`));
      for (const item of items.filter((i) => !q || `${i.name} ${i.badge}`.toLowerCase().includes(q))) {
        const row = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
        const left = el('div', 'topbar-left');
        left.append(el('span', 'badge mono', item.badge), el('span', 'mono', item.name, null, { fontSize: '11.5px' }));
        const cb = el('input', null, null, { type: 'checkbox', checked: !dis.has(item.key) });
        cb.addEventListener('change', () => {
          const s = new Set(draft[field] || []);
          if (cb.checked) s.delete(item.key); else s.add(item.key);
          draft[field] = [...s]; markDirty(); paint();
        });
        row.append(left, cb); nodes.push(row);
      }
    }
    listHost.replaceChildren(...(nodes.length ? nodes : [el('div', 'empty-state', 'No matching rules, skills, or MCP servers.')]));
  };
  search.addEventListener('input', paint);
  paint();
  card.append(el('h3', 'card-title', 'Rules, Skills & MCPs Employed in Project'), search, listHost);
  host.replaceChildren(card);
}

/** Renders Workspace Confidence Gate override tab. */
export function renderGovernanceSection(host, draft, globalSettings, markDirty) {
  const card = el('div', 'card view-stack', null, null, { minHeight: '0' });
  card.append(el('h3', 'card-title', 'Workspace Confidence Gate Override'));
  const ov = draft.confidenceGateOverride || {};
  const modeSel = el('select', 'select');
  for (const [v, l] of [['inherit', `Inherit Global (${globalSettings.confidenceGateEnabled ?? true ? 'ON' : 'OFF'})`], ['on', 'Force Enabled'], ['off', 'Force Disabled']]) {
    modeSel.append(el('option', null, l, { value: v }));
  }
  modeSel.value = ov.enabled === true ? 'on' : ov.enabled === false ? 'off' : 'inherit';
  const thIn = el('input', 'input mono', null, { type: 'number', min: '50', max: '100', placeholder: String(globalSettings.confidenceThresholdPct ?? 95), value: ov.thresholdPct ?? '' });
  const syncOv = () => {
    const next = {};
    if (modeSel.value === 'on') next.enabled = true;
    else if (modeSel.value === 'off') next.enabled = false;
    const t = Number(thIn.value);
    if (thIn.value.trim() !== '' && Number.isFinite(t)) next.thresholdPct = Math.max(50, Math.min(100, Math.round(t)));
    draft.confidenceGateOverride = Object.keys(next).length ? next : null;
    markDirty();
  };
  modeSel.addEventListener('change', syncOv);
  thIn.addEventListener('input', syncOv);
  card.append(el('label', 'field-label', 'Step 0 Confidence Gate'), modeSel, el('label', 'field-label', 'Threshold Override (%)'), thIn);
  host.replaceChildren(card);
}
