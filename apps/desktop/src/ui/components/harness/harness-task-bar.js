/** @fileoverview Pinned collapsible checklist bar for Project and Quick Chat Node Harness views. */

import { icon } from '../core/icon.js';
const STATUS_ICON = { pending: 'queued', in_progress: 'running', blocked: 'blocked', completed: 'done', skipped: 'skipped', failed: 'failed' };
const NEXT_STATUS = { pending: 'in_progress', in_progress: 'completed', completed: 'pending', skipped: 'pending', blocked: 'pending', failed: 'pending' };

const mk = (tag, cls, text, props) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('aria-') || k.startsWith('data-')) n.setAttribute(k, String(v));
    else n[k] = v;
  }
  return n;
};

/** Creates the pinned collapsible checklist bar between the Harness header and trail. */
export function createHarnessTaskBar({ mode, nodeId, conversationId, ctx, readOnly = false, onTasksChanged }) {
  let tasks = [], expanded = false, adding = false, editingId = null, disposed = false;
  const el = mk('section', 'harness-task-bar', null, { 'data-collapsed': 'true' });

  const scopePayload = () => ({
    mode,
    ...(ctx?.state?.workspaceId ? { workspaceId: ctx.state.workspaceId } : {}),
    ...(mode === 'project' ? { nodeId } : { conversationId }),
  });

  const applyList = (next, notify = false) => {
    tasks = Array.isArray(next) ? next.slice().sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0)) : [];
    if (editingId && !tasks.some((t) => t.id === editingId)) editingId = null;
    render();
    if (notify) onTasksChanged?.(tasks.slice());
  };

  const runIpc = async (channel, payload, notify = true) => {
    if (disposed || !ctx?.invokeIpc) return null;
    try {
      const res = await ctx.invokeIpc(channel, { ...scopePayload(), ...payload });
      if (!disposed && Array.isArray(res?.tasks)) applyList(res.tasks, notify);
      return res;
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      return null;
    }
  };

  const renderRow = (t, idx) => {
    const st = String(t.status || 'pending');
    const row = mk('div', `harness-task-row is-${st}`, null, { 'data-task-id': t.id });
    const stBtn = mk('button', 'harness-task-status-btn', null, {
      type: 'button', title: `Cycle status (${st})`, disabled: Boolean(readOnly), 'data-action': 'cycle-status',
    });
    stBtn.addEventListener('click', () => { if (!readOnly) void runIpc('agentTasks:update', { taskId: t.id, status: NEXT_STATUS[st] || 'pending' }); });
    stBtn.append(icon(STATUS_ICON[st] || 'queued'));
    row.append(stBtn);

    if (editingId === t.id && !readOnly) {
      const wrap = mk('div', 'harness-task-edit-wrap');
      const editIn = mk('input', 'input harness-task-edit-input', null, { type: 'text', value: t.title, 'aria-label': 'Edit task title' });
      const descIn = mk('input', 'input harness-task-desc-input', null, { type: 'text', value: t.description || '', placeholder: 'Optional notes/constraints...', 'aria-label': 'Edit task notes' });
      const commit = () => {
        const nextTitle = editIn.value.trim(), nextDesc = descIn.value.trim();
        editingId = null;
        if ((nextTitle && nextTitle !== t.title) || nextDesc !== (t.description || '')) {
          void runIpc('agentTasks:update', { taskId: t.id, ...(nextTitle ? { title: nextTitle } : {}), description: nextDesc });
        } else render();
      };
      const onKey = (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
        else if (ev.key === 'Escape') { editingId = null; render(); }
      };
      editIn.addEventListener('keydown', onKey);
      descIn.addEventListener('keydown', onKey);
      wrap.append(editIn, descIn);
      row.append(wrap);
    } else {
      const textWrap = mk('div', 'harness-task-text-wrap');
      textWrap.append(mk('span', 'harness-task-title', t.title));
      if (t.description && String(t.description).trim()) {
        textWrap.append(mk('span', 'harness-task-desc muted', String(t.description).trim(), { title: String(t.description).trim() }));
      }
      row.append(textWrap);
    }

    row.append(mk('span', `harness-task-pill is-${st} mono`, st));
    if (mode === 'project' && Array.isArray(t.blockedBy) && t.blockedBy.length > 0) {
      row.append(mk('span', 'harness-task-pill mono', `blocked:${t.blockedBy.length}`));
    }

    if (!readOnly) {
      const acts = mk('div', 'harness-task-actions');
      const addBtn = (lbl, act, title, disabled, fn) => {
        const b = mk('button', 'btn btn-xs btn-ghost', lbl, { type: 'button', title, disabled: Boolean(disabled), 'data-action': act });
        const gi = lbl.startsWith('@') ? lbl.slice(1) : null;
        if (gi) { b.textContent = ''; b.append(icon(gi)); b.setAttribute('aria-label', title); }
        b.addEventListener('click', fn);
        acts.append(b);
      };
      addBtn('@edit', 'edit', 'Edit title', false, () => { editingId = t.id; render(); el.querySelector('.harness-task-edit-input')?.focus?.(); });
      addBtn(st === 'skipped' ? 'Unskip' : 'Skip', 'skip', st === 'skipped' ? 'Restore to pending' : 'Skip task', false, () => {
        void runIpc('agentTasks:update', { taskId: t.id, status: st === 'skipped' ? 'pending' : 'skipped' });
      });
      addBtn('@chevron-up', 'move-up', 'Move up', idx === 0, () => {
        const ids = tasks.map((x) => x.id);
        [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
        void runIpc('agentTasks:reorder', { orderedIds: ids });
      });
      addBtn('@chevron-down', 'move-down', 'Move down', idx === tasks.length - 1, () => {
        const ids = tasks.map((x) => x.id);
        [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
        void runIpc('agentTasks:reorder', { orderedIds: ids });
      });
      addBtn('@delete', 'delete', 'Delete task', false, () => { void runIpc('agentTasks:delete', { taskId: t.id }); });
      row.append(acts);
    }
    return row;
  };

  function render() {
    const showBody = (expanded && tasks.length > 0) || adding;
    el.setAttribute('data-collapsed', showBody ? 'false' : 'true');

    const head = mk('div', 'harness-task-head');
    const headL = mk('div', 'harness-task-head-left');
    const headR = mk('div', 'harness-task-head-right');

    if (tasks.length === 0) {
      headL.append(mk('span', 'mono muted', 'Tasks · None'));
    } else {
      const done = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length;
      const tog = mk('button', 'harness-task-toggle', `${expanded ? '▾' : '▸'} Tasks`, {
        type: 'button', 'aria-expanded': String(expanded), 'data-action': 'toggle-expand',
      });
      tog.addEventListener('click', () => { expanded = !expanded; if (!expanded) adding = false; render(); });
      headL.append(tog, mk('span', 'badge badge-gold mono harness-task-progress', `${done}/${tasks.length} done`));
      if (!expanded) {
        const active = tasks.find((t) => t.status === 'in_progress');
        if (active) headL.append(mk('span', 'harness-task-preview', active.title));
      }
    }

    if (!readOnly) {
      const doneTasks = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped');
      if (doneTasks.length > 0) {
        const clrBtn = mk('button', 'btn btn-xs btn-ghost harness-task-clear-done', 'Clear done', {
          type: 'button', title: `Delete ${doneTasks.length} completed/skipped task(s)`, 'data-action': 'clear-done',
        });
        clrBtn.addEventListener('click', () => {
          void (async () => {
            for (const dt of doneTasks) await runIpc('agentTasks:delete', { taskId: dt.id }, false);
            onTasksChanged?.(tasks.slice());
          })();
        });
        headR.append(clrBtn);
      }
      const addTrig = mk('button', 'btn btn-xs btn-ghost harness-task-add-trigger', '+ Add Task', {
        type: 'button', 'data-action': 'show-add',
      });
      addTrig.addEventListener('click', () => {
        adding = true;
        if (tasks.length > 0) expanded = true;
        render();
        el.querySelector('.harness-task-add-input')?.focus?.();
      });
      headR.append(addTrig);
    }
    head.append(headL, headR);

    if (!showBody) { el.replaceChildren(head); return; }

    const body = mk('div', 'harness-task-body');
    if (adding && !readOnly) {
      const addRow = mk('div', 'harness-task-add-row');
      const addIn = mk('input', 'input harness-task-add-input', null, { type: 'text', placeholder: 'New task title...', 'aria-label': 'New task title' });
      const submitAdd = () => {
        const title = addIn.value.trim();
        if (!title) return;
        adding = false;
        expanded = true;
        void runIpc('agentTasks:create', { title });
      };
      addIn.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); submitAdd(); }
        else if (ev.key === 'Escape') { adding = false; render(); }
      });
      const subBtn = mk('button', 'btn btn-xs btn-primary', 'Add', { type: 'button', 'data-action': 'submit-add' });
      subBtn.addEventListener('click', submitAdd);
      const canBtn = mk('button', 'btn btn-xs btn-ghost', 'Cancel', { type: 'button', 'data-action': 'cancel-add' });
      canBtn.addEventListener('click', () => { adding = false; render(); });
      addRow.append(addIn, subBtn, canBtn);
      body.append(addRow);
    }

    if (expanded && tasks.length > 0) {
      const list = mk('div', 'harness-task-list');
      tasks.forEach((t, idx) => list.append(renderRow(t, idx)));
      body.append(list);
    }
    el.replaceChildren(head, body);
  }

  render();
  return {
    el,
    setTasks: (next) => applyList(next, false),
    applyTaskListUpdate: (next) => applyList(next, false),
    getTasks: () => tasks.slice(),
    refresh: () => runIpc('agentTasks:list', mode === 'project' ? { scope: 'node' } : {}, false),
    dispose: () => { disposed = true; },
  };
}
