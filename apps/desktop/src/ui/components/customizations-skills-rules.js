/**
 * @fileoverview Vault Skills & Hierarchical Rules tab with Search + Scope (All/Global/Workspace)
 * + Status (All/Enabled/Disabled) filters and per-workspace enable/disable toggles.
 */
import { deriveSkillSlug, openSkillModal } from './mcp-skill-modals.js';
import { stripMarkdownPreview } from './markdown-renderer.js';
import { openRuleModal } from './rule-modal.js';

const SRC_BADGE = { global: 'badge-gemini', plugin: 'badge-openrouter', builtin: 'badge-openai', workspace: 'badge-gold' };
const SCOPE_BADGE = { USER_GLOBAL: 'badge-gemini', PLUGIN: 'badge-openrouter', WORKSPACE: 'badge-gold' };

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkBtn = (label, cls, onClick) => {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), label, { type: 'button' });
  b.addEventListener('click', () => { void onClick(b); });
  return b;
};
const safeAct = async (b, ctx, fn) => {
  b.disabled = true;
  try { await fn(); } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); if (b.isConnected) b.disabled = false; }
};

function makePills(options, onSelect) {
  let value = options[0][0];
  const bar = el('div', 'filter-pills');
  const btns = new Map();
  const sync = () => { for (const [v, b] of btns) b.classList.toggle('is-active', v === value); };
  for (const [v, lbl] of options) {
    const b = el('button', `filter-pill${v === value ? ' is-active' : ''}`, lbl, { type: 'button' });
    b.addEventListener('click', () => { value = v; sync(); onSelect(v); });
    btns.set(v, b); bar.append(b);
  }
  return { el: bar, get: () => value };
}

function buildFilterableCard({ title, extraNodes, onRescan, placeholder, items, unit, getScopeKind, isEnabled, toText, renderItem, extraBtn }) {
  const card = el('div', 'card view-stack');
  const countBadge = el('span', 'badge mono', `${items.length} / ${items.length} ${unit}`);
  const head = el('div', 'card-header', null, null, { flexWrap: 'wrap', marginBottom: '4px' });
  const left = el('div', 'topbar-left', null, null, { flexWrap: 'wrap' });
  const right = el('div', 'topbar-right', null, null, { gap: '6px' });
  left.append(el('h3', 'card-title', title), countBadge);
  if (extraBtn) right.append(extraBtn);
  if (onRescan) right.append(mkBtn('Rescan Customizations', null, onRescan));
  head.append(left, right);

  const filterBar = el('div', 'vault-filter-bar');
  const search = el('input', 'input', null, { type: 'search', placeholder });
  const listHost = el('div', 'view-stack');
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
    listHost.replaceChildren(...(filtered.length ? filtered.map(renderItem) : [el('div', 'empty-state', `No matching ${unit} found.`)]));
  };
  const scopePills = makePills([['all', 'All'], ['global', 'Global'], ['workspace', 'Workspace']], (v) => { scopeFilter = v; paint(); });
  const statusPills = makePills([['all', 'All'], ['enabled', 'Enabled'], ['disabled', 'Disabled']], (v) => { statusFilter = v; paint(); });
  search.addEventListener('input', paint);
  filterBar.append(search, scopePills.el, statusPills.el);
  paint();
  card.append(head, ...(extraNodes || []), filterBar, listHost);
  return card;
}

function mkItemRow(leftNodes, rightNode, ...bodyNodes) {
  const row = el('div', 'posture-card view-stack', null, null, { gap: '6px', minHeight: '0' });
  const [head, left] = [el('div', 'card-header', null, null, { marginBottom: '0' }), el('div', 'topbar-left', null, null, { flexWrap: 'wrap' })];
  left.append(...leftNodes); head.append(left); if (rightNode) head.append(rightNode);
  row.append(head, ...bodyNodes.filter(Boolean));
  return row;
}

async function toggleWorkspaceDisabled(ctx, field, key, currentlyEnabled, reload) {
  const snap = await ctx.invokeIpc('workspace:getSettings');
  const list = new Set(snap?.settings?.[field] || []);
  if (currentlyEnabled) list.add(key); else list.delete(key);
  await ctx.invokeIpc('workspace:updateSettings', { [field]: [...list] });
  await reload(true);
}

/** Renders the Vault Skills (SKILL.md) & Hierarchical Rules tab with Scope + Status + Search filters. */
export function renderSkillsAndRulesTab(host, catalog, ctx, reload, onRescan) {
  const [skills, rules, s] = [catalog?.skills || [], catalog?.rules || [], ctx?.state?.settings || {}];
  const hasWs = Boolean(ctx?.state?.workspaceDir);

  const skillsCard = buildFilterableCard({
    title: 'Skills (SKILL.md)', onRescan, placeholder: 'Filter skills by name, description, source, or path...',
    items: skills, unit: 'skills',
    getScopeKind: (sk) => (sk.source === 'workspace' ? 'workspace' : 'global'),
    isEnabled: (sk) => sk.enabled !== false,
    toText: (sk) => `${sk.name} ${sk.description} ${sk.source} ${sk.skillPath}`,
    extraBtn: mkBtn('+ New Skill', 'btn-primary', () => openSkillModal(ctx, null, () => reload(true))),
    renderItem: (sk) => {
      const enabled = sk.enabled !== false;
      const acts = el('div', 'topbar-right', null, null, { flexWrap: 'wrap', gap: '5px' });
      if (hasWs) acts.append(mkBtn(enabled ? 'Disable' : 'Enable', null, (b) => safeAct(b, ctx, () => toggleWorkspaceDisabled(ctx, 'disabledSkills', `${sk.source}:${sk.name}`, enabled, reload))));
      acts.append(mkBtn('View / Edit', null, () => openSkillModal(ctx, sk, () => reload(true))));
      if (sk.source === 'workspace' || sk.source === 'global') acts.append(mkBtn('Delete', 'btn-danger', (b) => safeAct(b, ctx, async () => {
        const slug = deriveSkillSlug(sk.skillPath, sk.name);
        await ctx.invokeIpc('skills:delete', { scope: sk.source, slug });
        ctx.showToast?.(`Deleted skill ${slug} (${sk.source})`); await reload(true);
      })));
      return mkItemRow(
        [el('span', `badge ${SRC_BADGE[sk.source] || ''} mono`, sk.source), el('span', `badge ${enabled ? 'badge-openai' : 'badge-danger'} mono`, enabled ? 'Enabled' : 'Disabled'), el('strong', 'mono', sk.name)],
        acts,
        el('div', 'secondary', sk.description || 'No description in SKILL.md frontmatter.'),
        el('div', 'mono muted', sk.skillPath, null, { fontSize: '11px', wordBreak: 'break-all' }),
      );
    },
  });

  const pillsRow = el('div', 'wb-chip-row');
  for (const [label, active] of [[`Confidence Gate (${s.confidenceThresholdPct ?? 95}%)`, s.confidenceGateEnabled ?? true], ['3-Strike Anti-Loop', s.threeStrikeEnabled ?? true], ['Plan Rigidity', s.planRigidityEnabled ?? true]]) {
    pillsRow.append(el('span', `badge ${active ? 'badge-openai' : 'badge-danger'} mono`, `${label}: ${active ? 'ON' : 'OFF'}`));
  }
  pillsRow.append(el('span', 'badge badge-gold mono', `Sandbox: ${s.sandboxMode || 'TIER1_KERNEL'}`), el('span', `badge ${(s.localProxyEnabled ?? true) ? 'badge-local' : 'badge-danger'} mono`, `Proxy: ${(s.localProxyEnabled ?? true) ? `:${s.localProxyPort ?? 11435}` : 'OFF'}`));
  const ruleCtrls = el('div', 'topbar-right', null, null, { gap: '6px' });
  ruleCtrls.append(mkBtn('+ New Rule', 'btn-primary', () => openRuleModal(ctx, null, () => reload(true))));
  if (ctx?.openSettingsDrawer) ruleCtrls.append(mkBtn('⚙ Edit Gates', null, () => ctx.openSettingsDrawer()));

  const rulesCard = buildFilterableCard({
    title: 'Hierarchical Rules & Governance Gates', extraNodes: [pillsRow],
    placeholder: 'Filter rules by name, scope, path, or content...',
    items: rules, unit: 'rules',
    getScopeKind: (r) => (r.scope === 'WORKSPACE' ? 'workspace' : 'global'),
    isEnabled: (r) => r.enabled !== false,
    toText: (r) => `${r.sourceName} ${r.scope} ${r.path} ${r.preview || ''}`,
    extraBtn: ruleCtrls,
    renderItem: (r) => {
      const enabled = r.enabled !== false;
      const rightActs = el('div', 'topbar-right', null, null, { gap: '6px', flexWrap: 'wrap' });
      rightActs.append(el('span', 'badge mono', `${r.lineCount} lines`));
      if (hasWs) rightActs.append(mkBtn(enabled ? 'Disable' : 'Enable', null, (b) => safeAct(b, ctx, () => toggleWorkspaceDisabled(ctx, 'disabledRules', `${r.scope}:${r.sourceName}`, enabled, reload))));
      if (r.editable) {
        const scope = r.scope === 'USER_GLOBAL' ? 'global' : 'workspace';
        rightActs.append(mkBtn('Edit', null, () => openRuleModal(ctx, r, () => reload(true))), mkBtn('Delete', 'btn-danger', (b) => safeAct(b, ctx, async () => {
          await ctx.invokeIpc('rules:delete', { scope, slug: r.slug });
          ctx.showToast?.(`Deleted rule ${r.slug || r.sourceName} (${scope})`); await reload(true);
        })));
      } else rightActs.append(mkBtn('Read', null, () => openRuleModal(ctx, r)));
      return mkItemRow(
        [el('span', `badge ${SCOPE_BADGE[r.scope] || ''} mono`, r.scope), el('span', `badge ${enabled ? 'badge-openai' : 'badge-danger'} mono`, enabled ? 'Enabled' : 'Disabled'), el('strong', 'mono', r.sourceName)],
        rightActs,
        el('div', 'mono muted', r.path, null, { fontSize: '11px' }),
        el('div', 'secondary', stripMarkdownPreview(r.preview || 'Empty rule file.', 180)),
      );
    },
  });

  host.replaceChildren(skillsCard, rulesCard);
}
