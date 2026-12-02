/** @fileoverview Inline `@` mention parsing, synchronized textarea highlight backdrop, and chat-bubble pill rendering. */

const MENTION_TOKEN_RE = /(^|[\s(])(@(?:skill:|mcp:)?[^\s,;()[\]{}"'`<>]+|\/(?:auto:[^\s]+|mcp:[^\s]+|compact|branch|archive|model|clear|skill)(?=\s|$))/g;

const classifyToken = (tok) => {
  if (tok.startsWith('@skill:') || tok.startsWith('/')) return 'is-skill';
  if (tok.startsWith('@mcp:')) return 'is-mcp';
  if (tok.startsWith('@') && tok.endsWith('/')) return 'is-folder';
  return 'is-file';
};

/** Formats a composer palette selection into its inline prompt token. */
export function buildInlineMentionToken(item) {
  if (!item?.id) return '';
  if (item.kind === 'file') return `@${item.id} `;
  if (item.kind === 'folder') return `@${String(item.id).replace(/\/+$/, '')}/ `;
  if (item.kind === 'skill') return `@skill:${item.id} `;
  if (item.kind === 'mcp') return `@mcp:${item.id} `;
  return '';
}

/** Extracts inline `@file`, `@folder/`, `@skill:`, and `@mcp:` mentions from prompt text (ignoring emails). */
export function parseInlineMentions(text) {
  const files = new Set(), folders = new Set(), skills = new Set(), mcpTools = new Set();
  const src = String(text || '');
  MENTION_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MENTION_TOKEN_RE.exec(src)) !== null) {
    const tok = m[2];
    if (!tok.startsWith('@') || tok.length <= 1) continue;
    const raw = tok.slice(1).replace(/[.,;:!?]+$/, '');
    if (!raw) continue;
    if (raw.startsWith('skill:')) { const s = raw.slice(6).trim(); if (s) skills.add(s); }
    else if (raw.startsWith('mcp:')) { const id = raw.slice(4).trim(); if (id) mcpTools.add(id); }
    else if (raw.endsWith('/')) { const d = raw.replace(/\/+$/, ''); if (d) folders.add(d); }
    else files.add(raw);
  }
  return { files: [...files], folders: [...folders], skills: [...skills], mcpTools: [...mcpTools] };
}

/** Merges explicit sets with inline `@` mentions parsed from `prompt`. */
export function collectSubmitMentions(prompt, { filesSet, foldersSet, skillsSet, mcpSet } = {}) {
  const parsed = parseInlineMentions(prompt);
  return {
    filePaths: [...new Set([...(filesSet || []), ...parsed.files])],
    folderPaths: [...new Set([...(foldersSet || []), ...parsed.folders])],
    skillNames: [...new Set([...(skillsSet || []), ...parsed.skills])],
    mcpServerIds: [...new Set([...(mcpSet || []), ...parsed.mcpTools])],
  };
}

/** Prepends any non-inline draft mentions into `prompt` so reverted drafts display inline mentions cleanly. */
export function hydrateDraftInlineMentions(draft) {
  let text = String(draft?.prompt || '');
  const existing = parseInlineMentions(text);
  const hasFile = new Set(existing.files), hasFolder = new Set(existing.folders);
  const hasSkill = new Set(existing.skills), hasMcp = new Set(existing.mcpTools);
  const prefix = [];
  for (const s of draft?.skills || []) if (s && !hasSkill.has(s)) prefix.push(`@skill:${s}`);
  for (const m of draft?.mcpTools || []) if (m && !hasMcp.has(m)) prefix.push(`@mcp:${m}`);
  for (const d of draft?.folders || []) { const c = String(d || '').replace(/\/+$/, ''); if (c && !hasFolder.has(c)) prefix.push(`@${c}/`); }
  for (const f of draft?.files || []) if (f && !hasFile.has(f)) prefix.push(`@${f}`);
  return prefix.length ? `${prefix.join(' ')} ${text}`.trimEnd() : text;
}

function buildHighlightedFragment(text, tagName, baseCls) {
  const frag = document.createDocumentFragment();
  const src = String(text || '');
  MENTION_TOKEN_RE.lastIndex = 0;
  let last = 0, m;
  while ((m = MENTION_TOKEN_RE.exec(src)) !== null) {
    const lead = m[1], tok = m[2], tokStart = m.index + lead.length;
    if (tokStart > last) frag.appendChild(document.createTextNode(src.slice(last, tokStart)));
    const el = document.createElement(tagName);
    el.className = `${baseCls} ${classifyToken(tok)}`;
    el.textContent = tok;
    frag.appendChild(el);
    last = tokStart + tok.length;
  }
  if (last < src.length) frag.appendChild(document.createTextNode(src.slice(last)));
  return frag;
}

/** Renders synchronized highlighted text into the composer backdrop element behind `<textarea>`. */
export function syncComposerHighlightBackdrop(backdropEl, textarea) {
  if (!backdropEl || !textarea) return;
  const val = textarea.value || '';
  const frag = buildHighlightedFragment(val, 'mark', 'composer-mention-hl');
  if (val.endsWith('\n')) frag.appendChild(document.createTextNode('\u200B'));
  backdropEl.replaceChildren(frag);
  backdropEl.scrollTop = textarea.scrollTop;
  backdropEl.scrollLeft = textarea.scrollLeft;
}

/** Renders user chat prompt text with inline highlighted `@` mention pills. */
export function renderInlineMentionText(text) {
  return buildHighlightedFragment(text, 'span', 'chat-mention-pill');
}
