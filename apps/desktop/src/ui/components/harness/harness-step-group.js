/** @fileoverview Collapsible semantic phase group manager for assistant tool steps in the Node Harness trail. */

const TOOL_CATEGORIES = {
  read_file: 'Inspecting files',
  list_files: 'Inspecting files',
  search_files: 'Inspecting files',
  inspect_attachment: 'Inspecting files',
  search_memory: 'Searching memory',
  get_file_memories: 'Searching memory',
  check_dead_ends: 'Searching memory',
  save_project_memory: 'Updating memory',
  record_dead_end: 'Updating memory',
  edit_file: 'Editing files',
  write_file: 'Editing files',
  multi_edit: 'Editing files',
  move_file: 'Editing files',
  delete_file: 'Editing files',
  run_shell: 'Running commands',
  start_background_command: 'Running commands',
  check_background_task: 'Running commands',
  kill_background_task: 'Running commands',
  web_search: 'Web research',
  web_browse: 'Web research',
  spawn_subagent: 'Delegating',
  check_subagent: 'Delegating',
  cancel_subagent: 'Delegating',
  revert_subagent: 'Delegating',
  spawn_swarm: 'Delegating',
  check_swarm: 'Delegating',
  cancel_swarm: 'Delegating',
};

const mk = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Infers a readable deterministic phase label from a tool name. */
export function inferPhaseTitle(toolName) {
  const name = String(toolName || '').trim().toLowerCase();
  return TOOL_CATEGORIES[name] || 'Working';
}

/**
 * Manages collapsible `<details class="step-phase-group">` sections inside `toolStack`.
 * Uses explicit `PHASE_UPDATE` titles when emitted by the model and falls back cleanly
 * to deterministic tool-category labels otherwise (including on historical replay).
 */
export function createStepGroupManager(toolStack, opts = {}) {
  const groups = [];
  let active = null;
  let explicitPendingTitle = '';
  let pendingNarrations = [];
  let lastNarration = '';

  const showStack = () => {
    toolStack.hidden = false;
    toolStack.style.display = 'flex';
  };

  const renderNarrationNode = (text, cls) => {
    const box = mk('div', cls);
    if (typeof opts.renderMarkdown === 'function') box.append(opts.renderMarkdown(text));
    else box.textContent = text;
    return box;
  };

  const syncSummary = (g) => {
    const label = g.count === 1 ? '1 step' : `${g.count} steps`;
    g.countEl.textContent = g.running ? `${label} · active` : label;
  };

  const flushPendingNarrations = (g) => {
    if (!pendingNarrations.length) return;
    for (const txt of pendingNarrations) {
      g.narrations += 1;
      g.body.append(renderNarrationNode(txt, 'step-narration'));
    }
    pendingNarrations = [];
  };

  const createGroup = (title, isExplicit) => {
    showStack();
    const el = mk('details', 'step-phase-group');
    const head = mk('summary', 'step-phase-head');
    const chev = mk('span', 'step-chevron', '>');
    const titleEl = mk('span', 'step-phase-title', title);
    const countEl = mk('span', 'mx-meta-line mx-tabular step-phase-count', '0 steps');
    const badgeEl = mk('span', 'badge badge-gold', 'ACTIVE');
    head.append(chev, titleEl, countEl, badgeEl);
    const body = mk('div', 'step-phase-body');
    el.append(head, body);
    toolStack.append(el);
    const g = { el, body, title, titleEl, countEl, badgeEl, count: 0, isExplicit, running: true, narrations: 0, lastStepEl: null, lastToolName: '' };
    groups.push(g);
    active = g;
    flushPendingNarrations(g);
    return g;
  };

  const closeActive = (aborted = false) => {
    if (!active) return;
    active.running = false;
    active.badgeEl.className = aborted ? 'badge badge-danger' : 'badge badge-openai';
    active.badgeEl.textContent = aborted ? 'STOPPED' : 'DONE';
    syncSummary(active);
    active = null;
  };

  const ensureGroupForTool = (toolName) => {
    if (explicitPendingTitle) {
      closeActive(false);
      const t = explicitPendingTitle;
      explicitPendingTitle = '';
      return createGroup(t, true);
    }
    const inferred = inferPhaseTitle(toolName);
    if (!active) return createGroup(inferred, false);
    if (active.isExplicit || active.title === inferred) {
      flushPendingNarrations(active);
      return active;
    }
    closeActive(false);
    return createGroup(inferred, false);
  };

  return {
    setPhase(rawTitle) {
      const title = String(rawTitle || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!title) return;
      if (active && active.count === 0 && !active.narrations && active.running) {
        active.title = title;
        active.titleEl.textContent = title;
        active.isExplicit = true;
        return;
      }
      explicitPendingTitle = title;
    },
    addStep(stepEl, toolName) {
      lastNarration = '';
      const g = ensureGroupForTool(toolName);
      g.count += 1;
      g.lastStepEl = stepEl;
      g.lastToolName = String(toolName || '').trim().toLowerCase();
      g.body.append(stepEl);
      syncSummary(g);
      return g;
    },
    addSubAgent(rowEl) {
      lastNarration = '';
      const g = ensureGroupForTool('spawn_subagent');
      if (g.lastToolName === 'spawn_subagent' && g.lastStepEl?.parentNode === g.body) {
        g.lastStepEl.replaceWith(rowEl);
        g.lastStepEl = rowEl;
        g.lastToolName = 'subagent_row';
        return g;
      }
      g.count += 1;
      g.lastStepEl = rowEl;
      g.lastToolName = 'subagent_row';
      g.body.append(rowEl);
      syncSummary(g);
      return g;
    },
    addNarration(rawText) {
      const text = String(rawText || '').trim();
      if (!text || text === lastNarration) return;
      lastNarration = text;
      const isSubstantive = text.length > 160 || text.includes('\n');
      if (isSubstantive) {
        closeActive(false);
        showStack();
        toolStack.append(renderNarrationNode(text, 'step-narration-inline'));
        return;
      }
      if (!opts.isVerbose?.()) return;
      pendingNarrations.push(text);
    },
    appendDirect(el) {
      showStack();
      toolStack.append(el);
    },
    finalizeAll(aborted = false) {
      for (const g of groups) {
        if (!g.running) continue;
        g.running = false;
        g.badgeEl.className = aborted ? 'badge badge-danger' : 'badge badge-openai';
        g.badgeEl.textContent = aborted ? 'STOPPED' : 'DONE';
        syncSummary(g);
      }
    },
    get count() {
      return groups.length;
    },
  };
}
