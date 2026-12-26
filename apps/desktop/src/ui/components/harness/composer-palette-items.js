/** @fileoverview Item builders and prefix filters for the composer `@` mention and `/` action palette. */

export const BUILTIN_SLASH = [
  { kind: 'cmd', id: 'clear', label: '/clear', desc: 'Clear composer input and attached context chips', badge: 'CMD' },
  { kind: 'cmd', id: 'compact', label: '/compact', desc: 'Compact conversation into <MATRIX_COGNITIVE_HANDOFF>', badge: 'CMD', projectOnly: true },
  { kind: 'cmd', id: 'branch', label: '/branch', desc: 'Spawn and open a linked child conversation branch', badge: 'CMD', projectOnly: true },
  { kind: 'cmd', id: 'archive', label: '/archive', desc: 'Archive the current conversation', badge: 'CMD' },
  { kind: 'cmd', id: 'model', label: '/model', desc: 'Open the Multi-LLM Switcher or switch active model', badge: 'CMD' },
  { kind: 'cmd', id: 'skill', label: '/skill', desc: 'Attach a SKILL.md manifest (alias for @skill:)', badge: 'CMD' },
];

export const AT_PREFIXES = [
  ['file:', 'file'],
  ['folder:', 'folder'],
  ['skill:', 'skill'],
  ['mcp:', 'mcp'],
];

export const BADGE_CLASS = {
  FILE: 'badge-gemini',
  DIR: 'badge-together',
  SKILL: 'badge-gold',
  MCP: 'badge-openrouter',
};

/** Returns cached skills array from `ctx.state`, normalizing customizations fallback. */
export function getSkillsList(ctx) {
  const cached = ctx?.state?.skills?.length ? ctx.state.skills : ctx?.state?.customizations?.skills;
  if (cached?.length && ctx?.state && !ctx.state.skills?.length) ctx.state.skills = cached;
  return Array.isArray(cached) ? cached : [];
}

/** Appends matching skill items for `@skill:` or `/` queries. */
export function pushSkillMatches(out, ctx, q, labelPrefix) {
  const seen = new Set();
  for (const s of getSkillsList(ctx)) {
    const name = typeof s === 'string' ? s : s?.name;
    if (!name) continue;
    const key = `${name}\0${typeof s === 'string' ? '' : (s?.source || '')}`;
    if (seen.has(key)) continue;
    const src = typeof s === 'string' ? '' : (s?.source || '');
    const desc = typeof s === 'string' ? 'SKILL.md' : (s?.description || 'SKILL.md');
    if (!q || name.toLowerCase().includes(q) || desc.toLowerCase().includes(q)) {
      seen.add(key);
      out.push({ kind: 'skill', id: name, label: `${labelPrefix}${name}`, desc: src ? `[${src}] ${desc}` : desc, badge: 'SKILL' });
    }
  }
}

/** Parses optional `@` prefix filter (`file:` / `file`, `folder:` / `folder`, `skill:` / `skill`, `mcp:` / `mcp`) and remaining query. */
export function parseAtQuery(rawQ) {
  const raw = String(rawQ || '');
  const lower = raw.toLowerCase();
  for (const [pfx, kind] of AT_PREFIXES) {
    if (lower.startsWith(pfx)) return { prefix: kind, query: lower.slice(pfx.length), rawQuery: raw.slice(pfx.length) };
    if (lower === kind) return { prefix: kind, query: '', rawQuery: '' };
  }
  return { prefix: null, query: lower, rawQuery: raw };
}

/** Scores an `@` mention candidate against normalized query `q` so exact/basename matches rank first. */
export function scoreAtMatch(item, q) {
  const qNorm = String(q || '').toLowerCase().replace(/\/+$/, '');
  if (!qNorm) return 0;
  const idLow = String(item?.id || '').toLowerCase().replace(/\/+$/, '');
  const base = idLow.split('/').pop() || idLow;
  const baseNoExt = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  if (idLow === qNorm) return 100;
  if (base === qNorm) return 90;
  if (baseNoExt === qNorm) return 85;
  if (base.startsWith(qNorm)) return 75;
  if (idLow.startsWith(qNorm)) return 60;
  if (base.includes(qNorm)) return 50;
  if (idLow.includes(qNorm)) return 35;
  return 15;
}

/** Builds `@` mention palette items for files, folders, skills, and MCP servers. */
export function buildAtItems({ rawQ, isProj, ctx, fileResults, folderResults }) {
  const { prefix, query: q } = parseAtQuery(rawQ);
  const qNorm = q.replace(/\/+$/, '');
  const out = [];
  if (isProj && (prefix === null || prefix === 'file')) {
    const srcFiles = Array.isArray(fileResults) ? fileResults : (ctx?.state?.workspaceFiles || []);
    const limit = prefix === 'file' ? 20 : 16;
    let count = 0;
    for (const f of srcFiles) {
      if (!qNorm || f.toLowerCase().includes(qNorm)) {
        out.push({ kind: 'file', id: f, label: `@${f}`, desc: 'Workspace file', badge: 'FILE' });
        if (++count >= limit) break;
      }
    }
  }
  if (isProj && (prefix === null || prefix === 'folder')) {
    const srcFolders = Array.isArray(folderResults) ? folderResults : (ctx?.state?.workspaceFolders || []);
    const limit = prefix === 'folder' ? 20 : 16;
    let count = 0;
    for (const dir of srcFolders) {
      const id = String(dir || '').replace(/\/+$/, '');
      if (!id) continue;
      if (!qNorm || id.toLowerCase().includes(qNorm) || `${id}/`.toLowerCase().includes(q)) {
        out.push({ kind: 'folder', id, label: `@${id}/`, desc: 'Folder (tree + summary)', badge: 'DIR' });
        if (++count >= limit) break;
      }
    }
  }
  if (prefix === null || prefix === 'skill') pushSkillMatches(out, ctx, qNorm, '@skill:');
  if (prefix === null || prefix === 'mcp') {
    const servers = ctx?.state?.mcpServers?.length ? ctx.state.mcpServers : (ctx?.state?.customizations?.mcpServers || []);
    for (const m of servers.filter((srv) => srv.enabled !== false)) {
      const sid = m.serverId || '';
      const desc = `${m.transport || 'mcp'} · ${m.toolCount ?? m.pinnedTools?.length ?? 0} tools`;
      if (sid && (!qNorm || sid.toLowerCase().includes(qNorm))) {
        out.push({ kind: 'mcp', id: sid, label: `@mcp:${sid}`, desc, badge: 'MCP' });
      }
    }
  }
  if (qNorm) {
    const kindRank = (k) => (k === 'folder' ? 0 : k === 'file' ? 1 : k === 'skill' ? 2 : 3);
    out.sort((a, b) => (scoreAtMatch(b, qNorm) - scoreAtMatch(a, qNorm))
      || (String(a.id).length - String(b.id).length)
      || (kindRank(a.kind) - kindRank(b.kind)));
  }
  return out.slice(0, 150);
}

/** Appends `/mcp:<serverId>:<promptName>` items from cached MCP server prompts. */
export function pushMcpPromptSlashItems(out, ctx, q) {
  const servers = ctx?.state?.mcpServers?.length ? ctx.state.mcpServers : (ctx?.state?.customizations?.mcpServers || []);
  for (const m of servers) {
    if (!m?.serverId || m.enabled === false) continue;
    for (const p of m.prompts || []) {
      if (!p?.name) continue;
      const key = `mcp:${m.serverId}:${p.name}`;
      if (!q || key.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q)) {
        out.push({
          kind: 'mcp-prompt', id: `${m.serverId}:${p.name}`, serverId: m.serverId, promptName: p.name,
          arguments: Array.isArray(p.arguments) ? p.arguments : [],
          label: `/${key}`, desc: p.description || `MCP prompt (${m.serverId})`, badge: 'MCP',
        });
      }
    }
  }
}

/** Builds `/` action, skill, MCP prompt, and workspace automation palette items. */
export function buildSlashItems({ rawQ, isProj, ctx }) {
  const q = String(rawQ || '').toLowerCase();
  const out = [];
  for (const c of BUILTIN_SLASH) {
    if (c.projectOnly && !isProj) continue;
    if (!q || c.id.includes(q) || c.desc.toLowerCase().includes(q)) out.push(c);
  }
  pushSkillMatches(out, ctx, q, '/');
  pushMcpPromptSlashItems(out, ctx, q);
  if (isProj) {
    for (const a of ctx?.state?.automations || []) {
      const key = `auto:${a.id}`;
      if (!q || key.toLowerCase().includes(q) || (a.title || '').toLowerCase().includes(q)) {
        out.push({ kind: 'auto', id: a.id, label: `/auto:${a.id}`, desc: a.title || a.description || 'Workspace automation', badge: a.kind === 'MACRO' ? 'MACRO' : 'AUTO' });
      }
    }
  }
  return out.slice(0, 150);
}
