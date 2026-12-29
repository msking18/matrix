/** @fileoverview Collapsible single-line step rows and diff DOM builder for the Node Harness trail. */
import { highlightCodeLine } from '../core/code-highlighter.js';

const PILLS = {
  read_file: 'READ', inspect_image: 'IMAGE', write_file: 'WRITE', edit_file: 'EDIT', multi_edit: 'MULTI-EDIT',
  move_file: 'MOVE', delete_file: 'DELETE', run_shell: 'SHELL',
  list_files: 'FILES', search_files: 'SEARCH', spawn_subagent: 'SUBAGENT',
  search_memory: 'MEMORY', load_skill: 'SKILL', list_capabilities: 'CAPS', inspect_attachment: 'ATTACH',
  web_search: 'WEB SEARCH', web_browse: 'WEB BROWSE',
};
const FILE_TOOLS = new Set(['read_file', 'inspect_image', 'write_file', 'edit_file', 'multi_edit']);
const trunc = (s, n = 72) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};
const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Parses `@@ -a,b +c,d @@` hunk headers from a unified diff into line ranges. */
export function extractDiffRanges(diffText) {
  const ranges = [];
  const re = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/gm;
  let m;
  while ((m = re.exec(String(diffText || ''))) !== null) {
    const startLine = Number(m[1]) || 1;
    const count = m[2] === undefined ? 1 : Math.max(1, Number(m[2]) || 1);
    ranges.push({ startLine, endLine: startLine + count - 1, kind: 'edit' });
  }
  return ranges;
}

/** Builds a syntax-colored diff `<pre>` using pure DOM nodes. */
export function buildDiffPre(diffText) {
  const pre = mk('pre', 'diff-pre');
  for (const ln of String(diffText || '').replace(/\r\n/g, '\n').split('\n')) {
    const cls = ln.startsWith('+') ? 'diff-add' : ln.startsWith('-') ? 'diff-del' : 'diff-ctx';
    const row = mk('span', cls);
    if ((ln.startsWith('+') && !ln.startsWith('+++')) || (ln.startsWith('-') && !ln.startsWith('---'))) {
      row.append(document.createTextNode(ln[0]), highlightCodeLine(ln.slice(1)));
    } else if (ln.startsWith('@@') || ln.startsWith('+++') || ln.startsWith('---')) {
      row.textContent = ln;
    } else {
      row.append(ln ? highlightCodeLine(ln) : document.createTextNode(' '));
    }
    pre.append(row);
  }
  return pre;
}

/** Formats a `read_file` output into an Antigravity-style highlighted block with omitted-line markers. */
export function buildReadBlockPreview(output, filePath, args, onOpenFile) {
  const text = String(output || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const hdrMatch = lines[0]?.match(/^\[Lines\s+(\d+)-(\d+)\s+of\s+(\d+)\s+total\]/i);
  const start = hdrMatch ? Number(hdrMatch[1]) : (Number(args?.startLine) || 1);
  const end = hdrMatch ? Number(hdrMatch[2]) : start + Math.max(0, lines.length - 1);
  const total = hdrMatch ? Number(hdrMatch[3]) : end;
  const codeLines = hdrMatch ? lines.slice(1) : lines;

  const wrap = mk('div', 'read-block-wrap');
  const pre = mk('pre', 'read-block-pre mono');
  if (start > 1) pre.append(mk('span', 'read-omitted', `… ${start - 1} line(s) omitted above …`));
  const extLang = filePath ? String(filePath).split('.').pop() : undefined;
  for (const ln of codeLines) {
    const row = mk('span', 'read-line');
    row.append(highlightCodeLine(ln || '', extLang));
    pre.append(row);
  }
  if (total > end) pre.append(mk('span', 'read-omitted', `… ${total - end} line(s) omitted below …`));
  wrap.append(pre);
  if (filePath && onOpenFile) {
    const openBtn = mk('button', 'btn btn-xs btn-ghost read-open-btn', 'Open Full File', { type: 'button' });
    openBtn.addEventListener('click', () => { onOpenFile(filePath, '', { startLine: start, endLine: end, kind: 'read' }); });
    wrap.append(openBtn);
  }
  return { wrap, rangeLabel: hdrMatch ? `L${start}-${end}` : '', startLine: start, endLine: end };
}

/** Extracts display pill, filePath (for file tools), and 1-line summary from tool arguments. */
export function extractStepInfo(toolName, args) {
  const name = String(toolName || 'tool').trim();
  const pill = PILLS[name] || name.toUpperCase();
  const a = args && typeof args === 'object' ? args : {};
  const filePath = FILE_TOOLS.has(name) ? String(a.filePath || a.path || '') : '';
  const range = name === 'read_file' && (a.startLine || a.endLine) ? ` (L${a.startLine || 1}${a.endLine ? `–${a.endLine}` : '+'})` : '';
  const raw = (filePath ? `${filePath}${range}` : '') || a.command || a.query || a.url || a.task || a.prompt || a.skillName || a.name || a.dirPath || a.path || a.attachmentId || '';
  return { pill, filePath, summary: trunc(raw) };
}

function sanitizeArgs(args) {
  if (!args || typeof args !== 'object' || !Object.keys(args).length) return '';
  const copy = { ...args };
  if (typeof copy.content === 'string' && copy.content.length > 240) {
    copy.content = `[${copy.content.length} chars — click file link to view full file]`;
  }
  return JSON.stringify(copy, null, 2);
}

function parseShellOutput(output) {
  let obj = output && typeof output === 'object' ? output : null;
  if (!obj && typeof output === 'string') { try { obj = JSON.parse(output.trim()); } catch { return null; } }
  if (!obj || typeof obj !== 'object') return null;
  return ('stdout' in obj || 'stderr' in obj || 'exitCode' in obj || 'command' in obj || 'timedOut' in obj) ? obj : null;
}

function buildShellOutputBlock(sh, args, ok, onOpenTerminal) {
  const wrap = mk('div', 'shell-output-block');
  const hdr = mk('div', 'shell-output-hdr');
  const code = sh.exitCode ?? (ok ? 0 : 1);
  hdr.append(mk('code', 'mono shell-cmd-text', `$ ${sh.command || args?.command || ''}`));
  if (sh.cwd) hdr.append(mk('span', 'muted mono shell-cwd-text', `(${sh.cwd})`));
  hdr.append(mk('span', code === 0 && !sh.timedOut ? 'badge badge-openai mono' : 'badge badge-danger mono', sh.timedOut ? `TIMEOUT (${code})` : `EXIT ${code}`));
  if (typeof onOpenTerminal === 'function') {
    const popBtn = mk('button', 'btn btn-xs btn-ghost', 'Open in Terminal', { type: 'button' });
    popBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); onOpenTerminal(sh, args); });
    hdr.append(popBtn);
  }
  wrap.append(hdr);
  const trimTail = (txt, maxLines = 25) => {
    const lns = String(txt || '').split('\n');
    return lns.length > maxLines ? `... ${lns.length - maxLines} earlier line(s) ...\n${lns.slice(-maxLines).join('\n')}` : lns.join('\n');
  };
  if (!ok && sh.stderr) wrap.append(mk('pre', 'wb-terminal-out shell-out-err', trimTail(sh.stderr)));
  if (sh.stdout) wrap.append(mk('pre', 'wb-terminal-out shell-out-pre', trimTail(sh.stdout)));
  if (ok && sh.stderr) wrap.append(mk('pre', 'wb-terminal-out shell-out-err', trimTail(sh.stderr)));
  if (!sh.stdout && !sh.stderr) wrap.append(mk('div', 'muted mono shell-empty-out', '(no output)'));
  return wrap;
}

/** Creates a collapsed-by-default `<details class="step-row">` for a tool invocation. */
export function createStepRow({ toolName, args, source, onOpenFile, onOpenTerminal }) {
  const info = extractStepInfo(toolName, args);
  let curFilePath = info.filePath;
  let curDiffText = '';
  let curRange = toolName === 'read_file' && (args?.startLine || args?.endLine)
    ? { startLine: Number(args.startLine) || 1, endLine: Number(args.endLine) || Number(args.startLine) || 1, kind: 'read' }
    : null;

  const el = mk('details', 'step-row');
  const head = mk('summary', 'step-row-head');
  const chev = mk('span', 'step-chevron', '▸');
  const pill = mk('span', 'step-pill mono', info.pill);
  let targetEl = mk('span', 'step-target mono muted', info.summary || toolName || 'tool');
  const badge = mk('span', 'badge badge-gold', 'RUNNING');
  if (source === 'planner') head.append(chev, mk('span', 'mx-tag', 'Planner'), pill, targetEl, badge);
  else head.append(chev, pill, targetEl, badge);

  const body = mk('div', 'step-row-body');
  const argsText = sanitizeArgs(args);
  if (argsText) body.append(mk('pre', 'md-pre', argsText));
  el.append(head, body);

  const upgradeFile = (path) => {
    if (!path) return;
    curFilePath = String(path);
    if (targetEl.tagName === 'BUTTON') { targetEl.textContent = curFilePath; return; }
    const btn = mk('button', 'step-file-link mono', curFilePath, { type: 'button', title: 'Click to view file' });
    btn.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      onOpenFile?.(curFilePath, curDiffText, curRange);
    });
    targetEl.replaceWith(btn);
    targetEl = btn;
  };
  if (curFilePath) upgradeFile(curFilePath);

  const handle = {
    el, toolName: toolName || 'tool', running: true,
    setFile(path, diffText) { if (diffText !== undefined) curDiffText = String(diffText || ''); if (path) upgradeFile(path); },
    appendDiff(filePath, diffText) {
      curDiffText = String(diffText || '');
      const ranges = extractDiffRanges(curDiffText);
      if (ranges.length) curRange = { ...ranges[0], ranges };
      if (filePath) upgradeFile(filePath);
      const wrap = mk('div', null, null);
      const openBtn = mk('button', 'btn btn-xs btn-ghost read-open-btn', 'Open Full File / Diff', { type: 'button' });
      openBtn.addEventListener('click', () => { onOpenFile?.(curFilePath, curDiffText, curRange); });
      wrap.append(buildDiffPre(curDiffText), openBtn);
      body.append(wrap);
    },
    finish(ok, output, editedFile) {
      handle.running = false;
      badge.className = ok ? 'badge badge-openai' : 'badge badge-danger';
      badge.textContent = ok ? 'OK' : 'ERR';
      if (editedFile) upgradeFile(editedFile);
      if (output) {
        const sh = toolName === 'run_shell' ? parseShellOutput(output) : null;
        if (sh) {
          const lineCount = [sh.stdout, sh.stderr].filter(Boolean).join('\n').split('\n').filter(Boolean).length;
          const code = sh.exitCode ?? (ok ? 0 : 1);
          badge.className = code === 0 && !sh.timedOut ? 'badge badge-openai' : 'badge badge-danger';
          badge.textContent = sh.timedOut ? 'TIMEOUT' : `EXIT ${code}`;
          if (lineCount > 0 && targetEl.tagName !== 'BUTTON') {
            targetEl.textContent = `${info.summary || sh.command || 'shell'} · ${lineCount} line${lineCount === 1 ? '' : 's'}`;
          }
          body.append(buildShellOutputBlock(sh, args, ok, onOpenTerminal));
        } else if (toolName === 'read_file' && ok) {
          const { wrap, rangeLabel, startLine, endLine } = buildReadBlockPreview(output, curFilePath, args, onOpenFile);
          curRange = { startLine, endLine, kind: 'read' };
          if (rangeLabel && targetEl.tagName === 'BUTTON' && !targetEl.textContent.includes(rangeLabel)) {
            targetEl.textContent = `${curFilePath} (${rangeLabel})`;
          }
          body.append(wrap);
        } else {
          const out = mk('pre', 'md-pre step-out-pre', String(output));
          body.append(out);
        }
      }
    },
    stop(aborted) {
      if (!handle.running) return;
      handle.running = false;
      badge.className = aborted ? 'badge badge-danger' : 'badge badge-openai';
      badge.textContent = aborted ? 'STOPPED' : 'OK';
    },
  };
  return handle;
}

/** Creates a collapsible `<details class="step-row">` for sub-agent progress with live in-place updates. */
export function createSubAgentStepRow({ payload, onOpenSubAgent, onCancelSubAgent, onRevertSubAgent, onOpenFile }) {
  let p = { ...(payload || {}) };
  let curStatus = String(p.status || 'RUNNING').toUpperCase();
  let lastLine = '';
  const logs = [];
  const editedSet = new Set(Array.isArray(p.editedFiles) ? p.editedFiles : []);

  const el = mk('details', 'step-row');
  const head = mk('summary', 'step-row-head');
  const targetEl = mk('span', 'step-target mono muted', '');
  const acts = mk('span', null, null, { style: 'display:inline-flex;gap:4px;align-items:center;' });
  const badge = mk('span', 'badge badge-gold', curStatus);
  head.append(mk('span', 'step-chevron', '▸'), mk('span', 'step-pill mono', 'SUBAGENT'), targetEl, acts, badge);

  const body = mk('div', 'step-row-body');
  const logPre = mk('pre', 'md-pre', '', { style: 'display:none' });
  const filesBox = mk('div', 'wb-chip-row', null, { style: 'display:none' });
  const finalPre = mk('pre', 'md-pre', '', { style: 'display:none' });
  body.append(logPre, filesBox, finalPre);
  el.append(head, body);

  const addAct = (lbl, cls, fn) => {
    const b = mk('button', `btn btn-xs ${cls}`.trim(), lbl, { type: 'button' });
    b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); fn(); });
    acts.append(b);
  };

  const update = (nextPayload) => {
    if (nextPayload) p = { ...p, ...nextPayload };
    if (Array.isArray(nextPayload?.editedFiles)) for (const f of nextPayload.editedFiles) if (f) editedSet.add(f);
    curStatus = p.reverted ? 'REVERTED' : String(p.status || curStatus || 'RUNNING').toUpperCase();
    const role = p.role || 'subagent';
    const model = p.modelId || p.provider || '';
    const msg = trunc(p.message || p.summary || p.task || '', 60);
    targetEl.textContent = [role, model].filter(Boolean).join(' · ') + (msg ? ` — ${msg}` : '');
    badge.className = curStatus === 'COMPLETED' ? 'badge badge-openai' : (curStatus === 'FAILED' || curStatus === 'ABORTED') ? 'badge badge-danger' : curStatus === 'REVERTED' ? 'badge' : 'badge badge-gold';
    badge.textContent = curStatus;

    acts.replaceChildren();
    if (p.subagentId) {
      if (curStatus === 'RUNNING' || curStatus === 'COMPLETED') addAct('Open ⤢', 'btn-ghost', () => onOpenSubAgent?.(p.subagentId));
      if (curStatus === 'RUNNING') addAct('Cancel', 'btn-danger', () => onCancelSubAgent?.(p.subagentId));
      if (curStatus === 'COMPLETED' && editedSet.size > 0 && !p.reverted) addAct('Revert ↩', '', () => onRevertSubAgent?.(p.subagentId));
    }

    const line = String(p.message || (p.toolName ? `tool: ${p.toolName}` : '') || p.thought || '').trim();
    if (line && line !== lastLine) { lastLine = line; logs.push(line); logPre.textContent = logs.join('\n'); logPre.style.display = ''; }
    if (editedSet.size > 0) {
      filesBox.style.display = '';
      filesBox.replaceChildren(...[...editedSet].map((fp) => {
        const fb = mk('button', 'step-file-link mono', fp, { type: 'button', title: 'Click to view file' });
        fb.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); onOpenFile?.(fp); });
        return fb;
      }));
    }
    if (p.error) { finalPre.textContent = `Error: ${p.error}`; finalPre.style.display = ''; }
    else if (p.summary && curStatus !== 'RUNNING') { finalPre.textContent = String(p.summary); finalPre.style.display = ''; }
  };

  update(p);
  return { el, update, stop(aborted) { if (curStatus === 'RUNNING') update({ status: aborted ? 'ABORTED' : 'COMPLETED' }); } };
}
