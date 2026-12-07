/** @fileoverview Visual node-chain canvas for the Automation Studio. */
import { mk } from './dag-workbench-drawer.js';

const WHEN_ORDER = ['always', 'on_success', 'on_non_empty'];
const WHEN_LABEL = { always: 'Always', on_success: 'On Success', on_non_empty: 'On Non-Empty' };
const KIND_META = {
  shell: ['auto-node--shell', 'badge badge-openai', 'SHELL'],
  agent: ['auto-node--agent', 'badge badge-openrouter', 'AGENT'],
  subagent: ['auto-node--agent', 'badge badge-openrouter', 'SUB-AGENT'],
  mcp: ['auto-node--mcp', 'badge badge-gemini', 'MCP TOOL'],
};

function stepSummary(s) {
  if (s.kind === 'shell') return `${s.background ? '[bg] ' : ''}$ ${s.command || '(empty command)'}`;
  if (s.kind === 'mcp') return `${s.serverId || '(server)'} → ${s.toolName || '(tool)'}`;
  const mod = s.provider && s.modelId ? `${s.provider}/${s.modelId}` : 'default model';
  const msg = (s.prompt || '(empty prompt)').replace(/\s+/g, ' ').slice(0, 88);
  return `${s.role || 'coder'} · ${mod} · ${msg}`;
}

function makeStep(kind, steps) {
  const used = new Set(steps.map((s) => s.id));
  let idx = steps.length + 1;
  while (used.has(`${kind}-${idx}`)) idx += 1;
  const id = `${kind}-${idx}`;
  if (kind === 'shell') return { id, kind: 'shell', command: 'git status --short', when: 'always' };
  if (kind === 'mcp') return { id, kind: 'mcp', serverId: '', toolName: '', args: {}, when: 'on_success' };
  return { id, kind: 'agent', role: 'coder', provider: 'anthropic', modelId: 'claude-sonnet-4-5', prompt: 'Summarize previous output:\n{{steps}}', when: 'on_non_empty' };
}

/** Renders the Trigger root node, conditional edges, step nodes, and add-step bar into `host`. */
export function renderStudioCanvas(host, state, cb) {
  const wf = state.draft;
  const pipe = mk('div', 'auto-pipeline');

  // Trigger root node
  const trigSel = state.selectedKey === '__trigger__';
  const trigNode = mk('div', `auto-node auto-node--trigger${trigSel ? ' is-selected' : ''}`);
  trigNode.onclick = () => cb.onSelect('__trigger__');
  const trigHead = mk('div', null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' });
  const sched = state.scheduleDraft;
  const trigBadge = sched?.enabled
    ? mk('span', 'badge badge-anthropic', `⏰ ${sched.cronExpr || '0 9 * * 1-5'}`)
    : mk('span', 'badge', `Manual · /${wf.kind === 'macro' ? 'macro' : 'auto'}:${wf.id || 'new'}`);
  trigHead.append(mk('strong', null, `⚡ ${wf.name || 'Untitled Workflow'}`, { fontSize: '13px', color: 'var(--text-primary)' }), trigBadge);
  const trigSub = mk('div', 'muted', `${wf.kind || 'macro'} · ${wf.scope || 'workspace'} · isolation: ${wf.isolation || 'shared'}`, { fontSize: '11.5px' });
  trigNode.append(trigHead, trigSub);
  pipe.appendChild(trigNode);

  // Step nodes
  wf.steps.forEach((step, idx) => {
    const edge = mk('div', 'auto-edge');
    const whenVal = step.when || 'always';
    const pill = mk('button', 'auto-when-pill', WHEN_LABEL[whenVal] || whenVal, null, { type: 'button', title: 'Click to cycle condition' });
    pill.onclick = (ev) => {
      ev.stopPropagation();
      step.when = WHEN_ORDER[(WHEN_ORDER.indexOf(whenVal) + 1) % WHEN_ORDER.length];
      cb.onMutate();
    };
    edge.appendChild(pill);
    pipe.appendChild(edge);

    const [cls, bCls, bTxt] = KIND_META[step.kind] || KIND_META.shell;
    const isSel = state.selectedKey === idx;
    const node = mk('div', `auto-node ${cls}${isSel ? ' is-selected' : ''}`);
    node.onclick = () => cb.onSelect(idx);

    const head = mk('div', null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' });
    const left = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px' });
    left.append(mk('span', bCls, bTxt), mk('span', 'mono', `#${step.id}`, { fontSize: '11.5px', color: 'var(--text-primary)', fontWeight: 600 }));

    const ctrls = mk('div', null, null, { display: 'flex', gap: '4px' });
    const move = (delta) => (ev) => {
      ev.stopPropagation();
      const target = idx + delta;
      if (target < 0 || target >= wf.steps.length) return;
      const [item] = wf.steps.splice(idx, 1);
      wf.steps.splice(target, 0, item);
      if (state.selectedKey === idx) state.selectedKey = target;
      cb.onMutate();
    };
    const upBtn = mk('button', 'btn btn-sm btn-ghost', '↑', { padding: '1px 6px' }, { type: 'button', disabled: idx === 0, onclick: move(-1) });
    const dnBtn = mk('button', 'btn btn-sm btn-ghost', '↓', { padding: '1px 6px' }, { type: 'button', disabled: idx === wf.steps.length - 1, onclick: move(1) });
    const rmBtn = mk('button', 'btn btn-sm btn-danger', '×', { padding: '1px 6px' }, {
      type: 'button',
      disabled: wf.steps.length <= 1,
      onclick: (ev) => {
        ev.stopPropagation();
        if (wf.steps.length <= 1) return;
        wf.steps.splice(idx, 1);
        state.selectedKey = Math.min(idx, wf.steps.length - 1);
        cb.onMutate();
      },
    });
    ctrls.append(upBtn, dnBtn, rmBtn);
    head.append(left, ctrls);

    node.append(head, mk('div', 'mono secondary', stepSummary(step), { fontSize: '11.5px', wordBreak: 'break-word' }));
    pipe.appendChild(node);
  });

  // Add step bar
  const addBar = mk('div', 'auto-add-bar');
  const addStep = (kind) => () => {
    wf.steps.push(makeStep(kind, wf.steps));
    state.selectedKey = wf.steps.length - 1;
    cb.onMutate();
  };
  addBar.append(
    mk('button', 'btn btn-sm', '+ Shell Step', null, { type: 'button', onclick: addStep('shell') }),
    mk('button', 'btn btn-sm', '+ Agent Step', null, { type: 'button', onclick: addStep('agent') }),
    mk('button', 'btn btn-sm', '+ MCP Tool Step', null, { type: 'button', onclick: addStep('mcp') }),
  );
  pipe.append(addBar, state.runHost);
  host.replaceChildren(pipe);
}
