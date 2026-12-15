/** @fileoverview Collapsible single-line step rows and diff DOM builder for the Node Harness trail. */

const PILLS = {
  read_file: 'READ', write_file: 'WRITE', edit_file: 'EDIT', multi_edit: 'MULTI-EDIT',
  move_file: 'MOVE', delete_file: 'DELETE', run_shell: 'SHELL',
  list_files: 'FILES', search_files: 'SEARCH', spawn_subagent: 'SUBAGENT',
  search_memory: 'MEMORY', load_skill: 'SKILL', list_capabilities: 'CAPS', inspect_attachment: 'ATTACH',
  web_search: 'WEB SEARCH', web_browse: 'WEB BROWSE',
};
const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'multi_edit']);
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

/** Builds a syntax-colored diff `<pre>` using pure DOM nodes. */
export function buildDiffPre(diffText) {
  const pre = mk('pre', 'diff-pre');
  for (const ln of String(diffText || '').replace(/\r\n/g, '\n').split('\n')) {
    pre.append(mk('span', ln.startsWith('+') ? 'diff-add' : ln.startsWith('-') ? 'diff-del' : 'diff-ctx', ln || ' '));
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
  for (const ln of codeLines) pre.append(mk('span', 'read-line', ln || ' '));
  if (total > end) pre.append(mk('span', 'read-omitted', `… ${total - end} line(s) omitted below …`));
  wrap.append(pre);
  if (filePath && onOpenFile) {
    const openBtn = mk('button', 'btn btn-xs btn-ghost', 'Open Full File ⤢', { type: 'button', style: 'margin-top:4px' });
    openBtn.addEventListener('click', () => { onOpenFile(filePath, ''); });
    wrap.append(openBtn);
  }
  return { wrap, rangeLabel: hdrMatch ? `L${start}–${end}` : '' };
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

function buildShellOutputBlock(sh, args, ok) {
  const wrap = mk('div', 'shell-output-block', null, { style: 'margin-top:6px;display:flex;flex-direction:column;gap:4px;' });
  const hdr = mk('div', 'topbar-left', null, { style: 'gap:6px;flex-wrap:wrap;font-size:11px;' });
  const code = sh.exitCode ?? (ok ? 0 : 1);
  hdr.append(mk('code', 'mono', `$ ${sh.command || args?.command || ''}`, { style: 'color:var(--mx-ink-1);word-break:break-all;' }));
  if (sh.cwd) hdr.append(mk('span', 'muted mono', `(${sh.cwd})`, { style: 'font-size:10px;' }));
  hdr.append(mk('span', code === 0 && !sh.timedOut ? 'badge badge-openai mono' : 'badge badge-danger mono', sh.timedOut ? `TIMEOUT (${code})` : `EXIT ${code}`));
  wrap.append(hdr);
  if (sh.stdout) wrap.append(mk('pre', 'wb-terminal-out', String(sh.stdout), { style: 'max-height:240px;overflow:auto;white-space:pre-wrap;margin:0;' }));
  if (sh.stderr) wrap.append(mk('pre', 'wb-terminal-out', String(sh.stderr), { style: 'max-height:180px;overflow:auto;white-space:pre-wrap;margin:0;color:var(--mx-danger);border-color:var(--mx-danger);' }));
  if (!sh.stdout && !sh.stderr) wrap.append(mk('div', 'muted mono', '(no output)', { style: 'font-size:11px;' }));
  return wrap;
}

/** Creates a collapsed-by-default `<details class="step-row">` for a tool invocation. */
export function createStepRow({ toolName, args, source, onOpenFile }) {
  const info = extractStepInfo(toolName, args);
  let curFilePath = info.filePath;
  let curDiffText = '';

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
      onOpenFile?.(curFilePath, curDiffText);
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
      if (filePath) upgradeFile(filePath);
      const wrap = mk('div', null, null);
      const openBtn = mk('button', 'btn btn-xs btn-ghost', 'Open Full File / Diff ⤢', { type: 'button', style: 'margin-top:4px' });
      openBtn.addEventListener('click', () => { onOpenFile?.(curFilePath, curDiffText); });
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
        if (sh) { body.append(buildShellOutputBlock(sh, args, ok)); el.open = true; }
        else if (toolName === 'read_file' && ok) {
          const { wrap, rangeLabel } = buildReadBlockPreview(output, curFilePath, args, onOpenFile);
          if (rangeLabel && targetEl.tagName === 'BUTTON' && !targetEl.textContent.includes(rangeLabel)) {
            targetEl.textContent = `${curFilePath} (${rangeLabel})`;
          }
          body.append(wrap);
        }
        else { const out = mk('pre', 'md-pre', String(output)); out.style.marginTop = '4px'; body.append(out); }
      } else if (toolName === 'run_shell') el.open = true;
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
