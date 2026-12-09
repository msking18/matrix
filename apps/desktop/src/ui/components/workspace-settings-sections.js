/** @fileoverview Section renderers for Workspace Settings (Permissions, Folders, Rules/Skills/MCP, Governance). */
import { h } from './dom.js';
import { mxButton, mxEmptyState, mxSegmented, mxSwitch } from './mx-primitives.js';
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

/** Renders Permissions & Presets tab. */
export function renderPermissionsSection(host, draft, onSave) {
  const redraw = () => renderPermissionsSection(host, draft, onSave);
  const presetCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Permission Presets'),
    h('div', { className: 'mx-preset-grid' },
      PRESETS.map(([id, title, desc]) => h('button', {
        className: 'mx-preset-card',
        type: 'button',
        'aria-pressed': String(draft.preset === id),
        onClick: () => { draft.preset = id; draft.permissions = { ...PRESET_MAP[id] }; onSave(); redraw(); },
      }, h('strong', { className: 'mx-mono' }, title), h('span', { className: 'mx-small' }, desc))),
    ),
  );

  const capCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, `Per-Capability Policy (${draft.preset})`),
    CAPABILITIES.map(([key, label, hint]) => h('div', { className: 'mx-perm-row' },
      h('div', { className: 'mx-field' },
        h('strong', null, label),
        h('span', { className: 'mx-meta-line' }, hint),
      ),
      mxSegmented({
        ariaLabel: label,
        value: draft.permissions?.[key] || 'ask',
        items: [['allow', 'Allow'], ['ask', 'Ask'], ['deny', 'Deny']],
        onChange: (mode) => { draft.permissions[key] = mode; draft.preset = 'custom'; onSave(); redraw(); },
      }),
    )),
  );
  host.replaceChildren(presetCard, capCard);
}

/** Renders Project Folders (included/excluded subdirs + external folders) tab. */
export function renderFoldersSection(host, draft, availableSubdirs, ctx, onSave) {
  const folders = draft.folders || (draft.folders = { includedSubdirs: [], excludedSubdirs: [], externalFolders: [] });
  const redraw = () => renderFoldersSection(host, draft, availableSubdirs, ctx, onSave);
  const allSubs = Array.from(new Set([...(availableSubdirs || []), ...(folders.includedSubdirs || []), ...(folders.excludedSubdirs || [])])).sort();

  const subCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Workspace Subdirectories (Include / Exclude)'),
    h('div', { className: 'mx-small' }, 'If no folders are explicitly marked Include, all non-excluded workspace directories are accessible.'),
    allSubs.length ? allSubs.map((dir) => {
      const state = folders.excludedSubdirs.includes(dir) ? 'exclude' : folders.includedSubdirs.includes(dir) ? 'include' : 'default';
      return h('div', { className: 'mx-perm-row' },
        h('span', { className: 'mx-mono' }, dir),
        mxSegmented({
          ariaLabel: `Folder ${dir}`,
          value: state,
          items: [['default', 'Default'], ['include', 'Include'], ['exclude', 'Exclude']],
          onChange: (m) => {
            folders.includedSubdirs = folders.includedSubdirs.filter((x) => x !== dir);
            folders.excludedSubdirs = folders.excludedSubdirs.filter((x) => x !== dir);
            if (m === 'include') folders.includedSubdirs.push(dir);
            if (m === 'exclude') folders.excludedSubdirs.push(dir);
            onSave(); redraw();
          },
        }),
      );
    }) : h('div', { className: 'mx-small mx-mono' }, 'No subdirectories found.'),
  );

  const extIn = h('input', { className: 'mx-input mx-mono', type: 'text', placeholder: 'Add external folder path (e.g. D:\\Shared\\libs)' });
  const extCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'External Folders Included in Project Scope'),
    h('div', { className: 'mx-browse-row' },
      attachBrowseButton(ctx, extIn, { title: 'Select External Folder' }),
      mxButton({
        label: 'Add folder',
        iconName: 'add',
        variant: 'primary',
        size: 'sm',
        onClick: () => {
          const v = extIn.value.trim(); if (!v) return;
          if (!folders.externalFolders.includes(v)) folders.externalFolders.push(v);
          extIn.value = ''; onSave(); redraw();
        },
      }),
    ),
    folders.externalFolders.length ? folders.externalFolders.map((fp) => h('div', { className: 'mx-list-row' },
      h('span', { className: 'mx-meta-line' }, fp),
      mxButton({
        label: 'Remove',
        variant: 'danger',
        size: 'sm',
        onClick: () => { folders.externalFolders = folders.externalFolders.filter((x) => x !== fp); onSave(); redraw(); },
      }),
    )) : h('div', { className: 'mx-small mx-mono' }, 'No external folders added.'),
  );
  host.replaceChildren(subCard, extCard);
}

/** Renders active Rules, Skills & MCP servers employed in this project. */
export function renderRulesSkillsSection(host, draft, catalog, onSave) {
  const search = h('input', { className: 'mx-input', type: 'search', placeholder: 'Filter rules, skills, or MCP servers...' });
  const listHost = h('div', { className: 'mx-settings-pane' });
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
      const filtered = items.filter((i) => !q || `${i.name} ${i.badge}`.toLowerCase().includes(q));
      const activeCount = items.filter((i) => !dis.has(i.key)).length;
      nodes.push(h('div', { className: 'mx-field-label' }, `${title} (${activeCount} active / ${items.length} total)`));
      for (const item of filtered) {
        nodes.push(h('div', { className: 'mx-list-row' },
          h('span', { className: 'mx-inline-actions' },
            h('span', { className: 'mx-tag' }, item.badge),
            h('span', { className: 'mx-mono' }, item.name),
          ),
          mxSwitch({
            checked: !dis.has(item.key),
            label: '',
            onChange: (checked) => {
              const s = new Set(draft[field] || []);
              if (checked) s.delete(item.key); else s.add(item.key);
              draft[field] = [...s]; onSave(); paint();
            },
          }),
        ));
      }
    }
    listHost.replaceChildren(...(nodes.length ? nodes : [mxEmptyState({ title: 'No matching items', description: 'Try clearing the filter.' })]));
  };
  search.addEventListener('input', paint);
  paint();

  host.replaceChildren(h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Rules, Skills & MCPs Employed in Project'),
    search,
    listHost,
  ));
}

/** Renders Workspace Clarify-Before-Editing override tab. */
export function renderGovernanceSection(host, draft, globalSettings, onSave) {
  const ov = draft.confidenceGateOverride || {};
  const modeSel = h('select', { className: 'mx-select' },
    [
      ['inherit', `Inherit Global (${globalSettings.confidenceGateEnabled ?? true ? 'ON' : 'OFF'})`],
      ['on', 'Force Enabled'],
      ['off', 'Force Disabled'],
    ].map(([v, l]) => h('option', { value: v }, l)),
  );
  modeSel.value = ov.enabled === true ? 'on' : ov.enabled === false ? 'off' : 'inherit';
  const syncOv = () => {
    const next = {};
    if (modeSel.value === 'on') next.enabled = true;
    else if (modeSel.value === 'off') next.enabled = false;
    draft.confidenceGateOverride = Object.keys(next).length ? next : null;
    onSave();
  };
  modeSel.addEventListener('change', syncOv);

  host.replaceChildren(h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Workspace Clarify-Before-Editing Override'),
    h('div', { className: 'mx-form-grid' },
      h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Clarify Before Editing'), modeSel),
    ),
  ));
}
