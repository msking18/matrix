/** @fileoverview Cursor-anchored `@` mentions (Files, Folders, Skills, MCP) and `/` actions autocomplete popover. */
import { BADGE_CLASS, buildAtItems, buildSlashItems, parseAtQuery } from './composer-palette-items.js';

const mk = (tag, cls, text, props) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  return n;
};

/** Extracts an active `@query` or `/query` trigger immediately preceding `caret`. */
export function detectComposerTrigger(text, caret) {
  const before = String(text || '').slice(0, Math.max(0, caret));
  const atMatch = before.match(/(^|\s)@([^\s]*)$/);
  if (atMatch) {
    const start = before.length - atMatch[2].length - 1;
    return { trigger: '@', query: atMatch[2], start, end: caret };
  }
  const slashMatch = before.match(/(^|\s)\/([^\s]*)$/);
  if (slashMatch) {
    const start = before.length - slashMatch[2].length - 1;
    return { trigger: '/', query: slashMatch[2], start, end: caret };
  }
  return null;
}

/** Creates and binds the `@` mention and `/` action autocomplete controller to `textarea`. */
export function createComposerPalette({ textarea, mode, ctx, onPick }) {
  const isProj = mode === 'project';
  const pop = mk('div', 'composer-palette is-hidden', null, { role: 'listbox', 'aria-label': 'Mentions and actions' });
  const head = mk('div', 'composer-palette-head');
  const headLeft = mk('span', null, '@ Mentions');
  const headRight = mk('span', null, '↑↓ navigate · Enter/Tab select · Esc close');
  head.append(headLeft, headRight);
  const listEl = mk('div', 'composer-palette-list');
  pop.append(head, listEl);

  let open = false, items = [], activeIdx = 0, currentTrigger = null, searchTimer = null;
  let fileResults = null, folderResults = null, reqSeq = 0, catPromise = null;

  const hide = () => { open = false; currentTrigger = null; items = []; pop.classList.add('is-hidden'); };

  const ensureCatalog = () => {
    const ws = ctx?.state?.workspaceDir || '';
    const hasFresh = Boolean(ctx?.state?.customizations)
      && (ctx?.state?.customizationsWorkspace === undefined || ctx.state.customizationsWorkspace === ws);
    if (hasFresh || catPromise || !ctx?.invokeIpc) return;
    catPromise = ctx.invokeIpc('customizations:getCatalog').then((cat) => {
      if (cat && ctx?.state) {
        ctx.state.customizations = cat;
        ctx.state.customizationsWorkspace = ws;
        ctx.state.skills = cat.skills || [];
        ctx.state.mcpServers = cat.mcpServers || [];
      }
      if (open) paint();
    }).catch(() => {}).finally(() => { catPromise = null; });
  };

  const paint = () => {
    if (!currentTrigger) { hide(); return; }
    items = currentTrigger.trigger === '@'
      ? buildAtItems({ rawQ: currentTrigger.query, isProj, ctx, fileResults, folderResults })
      : buildSlashItems({ rawQ: currentTrigger.query, isProj, ctx });
    headLeft.textContent = currentTrigger.trigger === '@' ? '@ Mentions (file: · folder: · skill: · mcp:)' : '/ Actions, Skills & Automations';
    if (!items.length) {
      activeIdx = 0; open = true; pop.classList.remove('is-hidden');
      listEl.replaceChildren(mk('div', 'muted mono', 'No matching items.', null));
      return;
    }
    activeIdx = Math.min(activeIdx, items.length - 1);
    open = true; pop.classList.remove('is-hidden');
    listEl.replaceChildren(...items.map((item, idx) => {
      const btn = mk('button', `composer-palette-item${idx === activeIdx ? ' is-active' : ''}`, null, { type: 'button', role: 'option', 'aria-selected': String(idx === activeIdx) });
      const main = mk('div', 'composer-palette-main');
      main.append(mk('span', 'composer-palette-title', item.label), mk('span', 'composer-palette-sub', item.desc || ''));
      const bCls = BADGE_CLASS[item.badge] || 'badge-openai';
      btn.append(main, mk('span', `badge ${bCls} mono`, item.badge));
      btn.addEventListener('mousedown', (ev) => { ev.preventDefault(); select(idx); });
      return btn;
    }));
  };

  const select = (idx) => {
    const item = items[idx];
    const trig = currentTrigger;
    if (!item || !trig) return;
    hide();
    onPick(item, trig);
  };

  const refresh = () => {
    const trig = detectComposerTrigger(textarea.value, textarea.selectionStart ?? textarea.value.length);
    if (!trig) { hide(); return; }
    currentTrigger = trig;
    activeIdx = 0;
    paint();
    ensureCatalog();
    if (trig.trigger === '@' && isProj && ctx?.invokeIpc) {
      const { prefix, rawQuery: q } = parseAtQuery(trig.query);
      if (prefix !== 'skill' && prefix !== 'mcp') {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(async () => {
          const seq = ++reqSeq;
          try {
            const res = await ctx.invokeIpc('workspace:searchFiles', { query: q, limit: 20, includeFolders: true });
            if (seq === reqSeq && currentTrigger?.trigger === '@') {
              fileResults = Array.isArray(res?.files) ? res.files : null;
              folderResults = Array.isArray(res?.folders) ? res.folders : null;
              activeIdx = 0;
              paint();
            }
          } catch { /* fallback to cached workspaceFiles / workspaceFolders */ }
        }, 70);
      }
    }
  };

  const handleKeyDown = (ev) => {
    if (!open || !items.length) return false;
    if (ev.key === 'ArrowDown') { ev.preventDefault(); activeIdx = (activeIdx + 1) % items.length; paint(); return true; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); activeIdx = (activeIdx - 1 + items.length) % items.length; paint(); return true; }
    if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); select(activeIdx); return true; }
    if (ev.key === 'Escape') { ev.preventDefault(); hide(); return true; }
    return false;
  };

  return { el: pop, refresh, hide, handleKeyDown, isOpen: () => open };
}
