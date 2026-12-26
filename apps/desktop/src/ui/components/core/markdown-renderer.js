/** @fileoverview Shared CSP-safe pure-DOM Markdown renderer and plain-text preview stripper. */
import { renderInlineMarkdown, stripMarkdownPreview } from './markdown-inline.js';
import { highlightCodeLine } from './code-highlighter.js';

export { stripMarkdownPreview };

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

const isTableRow = (s) => /\|/.test(s) && s.trim().length > 1;
const isTableSep = (s) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(s) && /-{3,}/.test(s);
const splitCells = (s) => {
  const src = s.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells = [];
  let cur = '', inCode = false, escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      cur += ch === '|' ? '|' : `\\${ch}`;
      escaped = false;
      continue;
    }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '`') { inCode = !inCode; cur += ch; continue; }
    if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (escaped) cur += '\\';
  cells.push(cur.trim());
  return cells;
};

function splitGluedHeadings(line) {
  if (!line.includes('#') || /^\s{0,3}#{1,6}\s/.test(line)) return [line];
  const parts = [];
  let inCode = false;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '`') { inCode = !inCode; continue; }
    if (!inCode && i > 0 && /[.!?:]/.test(line[i - 1])) {
      const rest = line.slice(i);
      const m = rest.match(/^\s*(#{2,6}\s+\S)/);
      if (m) {
        parts.push(line.slice(start, i).trimEnd());
        start = i + rest.indexOf('#');
        i = start;
      }
    }
  }
  parts.push(line.slice(start));
  return parts.filter((p) => p.length > 0);
}

function buildTable(headerLine, bodyLines, mdOpts) {
  const wrap = mk('div', 'md-table-wrap'), table = mk('table', 'md-table'), thead = mk('thead'), headRow = mk('tr');
  for (const cell of splitCells(headerLine)) { const th = mk('th'); renderInlineMarkdown(th, cell, mdOpts); headRow.append(th); }
  thead.append(headRow);
  const tbody = mk('tbody');
  for (const rowLine of bodyLines) {
    const tr = mk('tr');
    for (const cell of splitCells(rowLine)) { const td = mk('td'); renderInlineMarkdown(td, cell, mdOpts); tr.append(td); }
    tbody.append(tr);
  }
  table.append(thead, tbody); wrap.append(table); return wrap;
}

function buildCodeBlock(lang, lines) {
  const wrap = mk('div', 'md-code-wrap'), codeText = lines.join('\n'), head = mk('div', 'md-code-bar md-code-head');
  const copyBtn = mk('button', 'btn btn-sm btn-ghost', 'Copy', { type: 'button' });
  copyBtn.addEventListener('click', async () => {
    try { await navigator.clipboard?.writeText(codeText); copyBtn.textContent = 'Copied'; } catch { copyBtn.textContent = 'Unavailable'; }
    setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Copy'; }, 1400);
  });
  head.append(mk('span', null, lang || 'text'), copyBtn);
  const pre = mk('pre', 'md-pre'), code = mk('code');
  lines.forEach((ln, idx) => { if (idx > 0) code.append(document.createTextNode('\n')); code.append(highlightCodeLine(ln, lang)); });
  pre.append(code); wrap.append(head, pre); return wrap;
}

function renderBlocksInto(container, lines, mdOpts) {
  let inCode = false, fenceChar = '', fenceLen = 0, codeLang = 'text', codeLines = [], para = [], listBlank = false;
  const listStack = [];

  const flushPara = () => {
    if (!para.length) return;
    const p = mk('p', 'md-p');
    para.forEach((ln, idx) => { if (idx > 0) p.append(mk('br')); renderInlineMarkdown(p, ln, mdOpts); });
    container.append(p);
    para = [];
  };
  const closeList = () => { listStack.length = 0; listBlank = false; };
  const pushListItem = (indent, tag, task, text, olNum) => {
    while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) listStack.pop();
    if (listStack.length > 0 && indent === listStack[listStack.length - 1].indent && listStack[listStack.length - 1].tag !== tag) listStack.pop();
    if (listStack.length === 0 || indent > listStack[listStack.length - 1].indent) {
      const newList = mk(tag, tag === 'ul' ? 'md-ul' : 'md-ol');
      if (tag === 'ol' && olNum != null && olNum !== 1) newList.start = olNum;
      const parent = listStack[listStack.length - 1];
      if (parent && parent.lastLi) parent.lastLi.append(newList);
      else container.append(newList);
      listStack.push({ indent, tag, el: newList, lastLi: null });
    }
    const top = listStack[listStack.length - 1];
    const li = mk('li', task ? 'md-task-item' : null);
    if (task) {
      const cb = mk('input', 'md-task-cb', null, { type: 'checkbox', disabled: true, checked: task[1].toLowerCase() === 'x' });
      const span = mk('span', 'md-task-text');
      renderInlineMarkdown(span, task[2], mdOpts);
      li.append(cb, span);
    } else {
      renderInlineMarkdown(li, text, mdOpts);
    }
    top.el.append(li);
    top.lastLi = li;
    listBlank = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (inCode) {
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        container.append(buildCodeBlock(codeLang, codeLines)); inCode = false; codeLines = []; fenceChar = ''; fenceLen = 0;
      } else codeLines.push(line);
      continue;
    }
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      flushPara(); closeList(); inCode = true; fenceChar = fence[1][0]; fenceLen = fence[1].length; codeLang = fence[2].trim() || 'text'; codeLines = []; continue;
    }
    if (i + 1 < lines.length && isTableRow(line) && isTableSep(lines[i + 1])) {
      flushPara(); closeList();
      const bodyRows = []; let j = i + 2;
      while (j < lines.length && lines[j].trim() && isTableRow(lines[j])) { bodyRows.push(lines[j]); j += 1; }
      container.append(buildTable(line, bodyRows)); i = j - 1; continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); closeList(); container.append(mk('hr', 'md-hr')); continue; }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/);
    if (heading) { flushPara(); closeList(); const h = mk(`h${heading[1].length}`, 'md-h'); renderInlineMarkdown(h, heading[2]); container.append(h); continue; }
    const quote = line.match(/^\s{0,3}>\s?(.*)$/);
    if (quote) {
      flushPara(); closeList(); const qLines = [quote[1]];
      while (i + 1 < lines.length) { const nextQ = lines[i + 1].match(/^\s{0,3}>\s?(.*)$/); if (!nextQ) break; qLines.push(nextQ[1]); i += 1; }
      const bq = mk('blockquote', 'md-quote'); renderBlocksInto(bq, qLines); container.append(bq); continue;
    }

    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const olMatch = !ulMatch && line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ulMatch || olMatch) {
      flushPara();
      const indent = (ulMatch || olMatch)[1].replace(/\t/g, '  ').length;
      const tag = ulMatch ? 'ul' : 'ol';
      const olNum = olMatch ? Number(olMatch[2]) : null;
      const rawBody = ulMatch ? ulMatch[2] : olMatch[3];
      const task = ulMatch && rawBody.match(/^\[([ xX])\]\s+(.*)$/);
      pushListItem(indent, tag, task, rawBody, olNum);
      continue;
    }

    if (!line.trim()) { flushPara(); if (listStack.length > 0) listBlank = true; continue; }
    const topList = listStack[listStack.length - 1];
    const leadIndent = (line.match(/^(\s*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
    if (topList?.lastLi && leadIndent > topList.indent) {
      if (listBlank) { const p = mk('p', 'md-p'); renderInlineMarkdown(p, line.trim()); topList.lastLi.append(p); listBlank = false; }
      else { topList.lastLi.append(mk('br')); renderInlineMarkdown(topList.lastLi, line.trim()); }
      continue;
    }
    closeList();
    para.push(line);
  }
  if (inCode) container.append(buildCodeBlock(codeLang, codeLines));
  flushPara();
}

/**
 * Parses Markdown into pure DOM nodes with zero `innerHTML` usage (strict CSP compliant).
 * @param {string} text Raw markdown string.
 * @returns {HTMLDivElement} Rendered `.md-view` container.
 */
export function renderSafeMarkdown(text, mdOpts) {
  const view = mk('div', 'md-view');
  const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const expanded = [];
  let inFence = false, fenceCh = '', fenceN = 0;
  for (const ln of rawLines) {
    if (inFence) {
      expanded.push(ln);
      const cl = ln.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (cl && cl[1][0] === fenceCh && cl[1].length >= fenceN) { inFence = false; }
    } else {
      const op = ln.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (op && !(op[1][0] === '`' && op[2].includes('`'))) {
        inFence = true; fenceCh = op[1][0]; fenceN = op[1].length;
        expanded.push(ln);
      } else {
        expanded.push(...splitGluedHeadings(ln));
      }
    }
  }
  renderBlocksInto(view, expanded, mdOpts);
  return view;
}
