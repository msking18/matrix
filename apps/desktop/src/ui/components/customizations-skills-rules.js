/** @fileoverview Tools Skills & Hierarchical Rules tab with Search + Scope + Status filters and per-workspace toggles. */
import { h } from './dom.js';
import { mxButton, mxEmptyState, mxSegmented } from './mx-primitives.js';
import { deriveSkillSlug, openSkillModal } from './mcp-skill-modals.js';
import { stripMarkdownPreview } from './markdown-renderer.js';
import { openRuleModal } from './rule-modal.js';

const safeAct = async (b, ctx, fn) => {
  if (b) b.disabled = true;
  try {
    await fn();
  } catch (err) {
    ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    if (b && b.isConnected) b.disabled = false;
  }
};

function buildFilterableCard({ title, extraNodes, onRescan, placeholder, items, unit, getScopeKind, isEnabled, toText, renderItem, extraBtn }) {
  const countBadge = h('span', { className: 'mx-tag' }, `${items.length} / ${items.length} ${unit}`);
  const search = h('input', { className: 'mx-input', type: 'search', placeholder });
  const listHost = h('div', { className: 'mx-tools-pane' });
  let scopeFilter = 'all', statusFilter = 'all';

  const paint = () => {
    const q = search.value.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (scopeFilter === 'workspace' && getScopeKind(item) !== 'workspace') return false;
      if (scopeFilter === 'global' && getScopeKind(item) === 'workspace') return false;
      const en = isEnabled(item);
      if (statusFilter === 'enabled' && !en) return false;
      if (statusFilter === 'disabled' && en) return false;
      return !q || toText(item).toLowerCase().includes(q);
    });
    countBadge.textContent = `${filtered.length} / ${items.length} ${unit}`;
    listHost.replaceChildren(...(filtered.length ? filtered.map(renderItem) : [mxEmptyState({
      title: `No matching ${unit}`,
      description: `No ${unit} match the current scope, status, or search filter.`,
    })]));
  };

  const filterBar = h('div', { className: 'mx-filter-bar' },
    search,
    mxSegmented({ items: [['all', 'All'], ['global', 'Global'], ['workspace', 'Workspace']], value: 'all', ariaLabel: `${unit} scope`, onChange: (v) => { scopeFilter = v; paint(); } }),
    mxSegmented({ items: [['all', 'All'], ['enabled', 'Enabled'], ['disabled', 'Disabled']], value: 'all', ariaLabel: `${unit} status`, onChange: (v) => { statusFilter = v; paint(); } }),
  );
  search.addEventListener('input', paint);
  paint();

  return h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' }, h('h2', { className: 'mx-sec-title' }, title), countBadge),
      h('div', { className: 'mx-tool-actions' }, extraBtn, onRescan ? mxButton({ label: 'Rescan Customizations', size: 'sm', onClick: onRescan }) : null),
    ),
    ...(extraNodes || []),
    filterBar,
    listHost,
  );
}

function mkItemRow(leftNodes, rightNode, ...bodyNodes) {
  return h('div', { className: 'mx-tool-row' },
    h('div', { className: 'mx-tool-head' }, h('div', { className: 'mx-tool-meta' }, leftNodes), rightNode),
    ...bodyNodes.filter(Boolean),
  );
}

async function toggleWorkspaceDisabled(ctx, field, key, currentlyEnabled, reload) {
  const snap = await ctx.invokeIpc('workspace:getSettings');
  const list = new Set(snap?.settings?.[field] || []);
  if (currentlyEnabled) list.add(key); else list.delete(key);
  await ctx.invokeIpc('workspace:updateSettings', { [field]: [...list] });
  await reload(true);
}

/** Renders the Tools Skills (SKILL.md) & Hierarchical Rules tab with Scope + Status + Search filters. */
export function renderSkillsAndRulesTab(host, catalog, ctx, reload, onRescan) {
  const [skills, rules, s] = [catalog?.skills || [], catalog?.rules || [], ctx?.state?.settings || {}];
  const hasWs = Boolean(ctx?.state?.workspaceDir);

  const skillsCard = buildFilterableCard({
    title: 'Skills (SKILL.md)',
    onRescan,
    placeholder: 'Filter skills by name, description, source, or path...',
    items: skills,
    unit: 'skills',
    getScopeKind: (sk) => (sk.source === 'workspace' ? 'workspace' : 'global'),
    isEnabled: (sk) => sk.enabled !== false,
    toText: (sk) => `${sk.name} ${sk.description} ${sk.source} ${sk.skillPath}`,
    extraBtn: mxButton({ label: 'New skill', iconName: 'add', variant: 'primary', size: 'sm', onClick: () => openSkillModal(ctx, null, () => reload(true)) }),
    renderItem: (sk) => {
      const enabled = sk.enabled !== false;
      const acts = h('div', { className: 'mx-tool-actions' },
        hasWs ? mxButton({ label: enabled ? 'Disable' : 'Enable', size: 'sm', onClick: (ev) => safeAct(ev.currentTarget, ctx, () => toggleWorkspaceDisabled(ctx, 'disabledSkills', `${sk.source}:${sk.name}`, enabled, reload)) }) : null,
        mxButton({ label: 'View / Edit', size: 'sm', onClick: () => openSkillModal(ctx, sk, () => reload(true)) }),
        (sk.source === 'workspace' || sk.source === 'global') ? mxButton({
          label: 'Delete',
          variant: 'danger',
          size: 'sm',
          onClick: (ev) => safeAct(ev.currentTarget, ctx, async () => {
            const slug = deriveSkillSlug(sk.skillPath, sk.name);
            await ctx.invokeIpc('skills:delete', { scope: sk.source, slug });
            ctx.showToast?.(`Deleted skill ${slug} (${sk.source})`);
            await reload(true);
          }),
        }) : null,
      );
      return mkItemRow(
        [
          h('span', { className: 'mx-tag' }, sk.source),
          h('span', { className: 'mx-tag', dataset: { tone: enabled ? 'ok' : 'danger' } }, enabled ? 'Enabled' : 'Disabled'),
          h('strong', { className: 'mx-mono' }, sk.name),
        ],
        acts,
        h('div', { className: 'mx-small' }, sk.description || 'No description in SKILL.md frontmatter.'),
        h('div', { className: 'mx-meta-line' }, sk.skillPath),
      );
    },
  });

  const pillsRow = h('div', { className: 'mx-tool-meta' },
    [
      [`Confidence Gate (${s.confidenceThresholdPct ?? 95}%)`, s.confidenceGateEnabled ?? true],
      ['3-Strike Anti-Loop', s.threeStrikeEnabled ?? true],
      ['Plan Rigidity', s.planRigidityEnabled ?? true],
    ].map(([label, active]) => h('span', { className: 'mx-tag', dataset: { tone: active ? 'ok' : 'danger' } }, `${label}: ${active ? 'ON' : 'OFF'}`)),
    h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, `Sandbox: ${s.sandboxMode || 'TIER1_KERNEL'}`),
    h('span', { className: 'mx-tag', dataset: { tone: (s.localProxyEnabled ?? true) ? 'ok' : 'danger' } }, `Proxy: ${(s.localProxyEnabled ?? true) ? `:${s.localProxyPort ?? 11435}` : 'OFF'}`),
  );

  const ruleCtrls = h('div', { className: 'mx-tool-actions' },
    mxButton({ label: 'New rule', iconName: 'add', variant: 'primary', size: 'sm', onClick: () => openRuleModal(ctx, null, () => reload(true)) }),
    ctx?.openSettingsDrawer ? mxButton({ label: 'Edit Gates', iconName: 'settings', size: 'sm', onClick: () => ctx.openSettingsDrawer() }) : null,
  );

  const rulesCard = buildFilterableCard({
    title: 'Hierarchical Rules & Governance Gates',
    extraNodes: [pillsRow],
    placeholder: 'Filter rules by name, scope, path, or content...',
    items: rules,
    unit: 'rules',
    getScopeKind: (r) => (r.scope === 'WORKSPACE' ? 'workspace' : 'global'),
    isEnabled: (r) => r.enabled !== false,
    toText: (r) => `${r.sourceName} ${r.scope} ${r.path} ${r.preview || ''}`,
    extraBtn: ruleCtrls,
    renderItem: (r) => {
      const enabled = r.enabled !== false;
      const rightActs = h('div', { className: 'mx-tool-actions' },
        h('span', { className: 'mx-tag' }, `${r.lineCount} lines`),
        hasWs ? mxButton({ label: enabled ? 'Disable' : 'Enable', size: 'sm', onClick: (ev) => safeAct(ev.currentTarget, ctx, () => toggleWorkspaceDisabled(ctx, 'disabledRules', `${r.scope}:${r.sourceName}`, enabled, reload)) }) : null,
      );
      if (r.editable) {
        const scope = r.scope === 'USER_GLOBAL' ? 'global' : 'workspace';
        rightActs.append(
          mxButton({ label: 'Edit', size: 'sm', onClick: () => openRuleModal(ctx, r, () => reload(true)) }),
          mxButton({
            label: 'Delete',
            variant: 'danger',
            size: 'sm',
            onClick: (ev) => safeAct(ev.currentTarget, ctx, async () => {
              await ctx.invokeIpc('rules:delete', { scope, slug: r.slug });
              ctx.showToast?.(`Deleted rule ${r.slug || r.sourceName} (${scope})`);
              await reload(true);
            }),
          }),
        );
      } else {
        rightActs.append(mxButton({ label: 'Read', size: 'sm', onClick: () => openRuleModal(ctx, r) }));
      }
      return mkItemRow(
        [
          h('span', { className: 'mx-tag' }, r.scope),
          h('span', { className: 'mx-tag', dataset: { tone: enabled ? 'ok' : 'danger' } }, enabled ? 'Enabled' : 'Disabled'),
          h('strong', { className: 'mx-mono' }, r.sourceName),
        ],
        rightActs,
        h('div', { className: 'mx-meta-line' }, r.path),
        h('div', { className: 'mx-small' }, stripMarkdownPreview(r.preview || 'Empty rule file.', 180)),
      );
    },
  });

  host.replaceChildren(skillsCard, rulesCard);
}
