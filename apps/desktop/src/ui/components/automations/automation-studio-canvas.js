/** @fileoverview Ordered step-list builder for the Automation Studio. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { providerToken } from '../core/provider.js';
import { mxButton, mxProviderChip } from '../core/mx-primitives.js';

const WHEN_ORDER = ['always', 'on_success', 'on_non_empty', 'on_fail'];
const WHEN_LABEL = { always: 'Always', on_success: 'On Success', on_non_empty: 'On Non-Empty', on_fail: 'On Fail' };
const KIND_LABEL = { shell: 'SHELL', agent: 'AGENT', subagent: 'SUB-AGENT', mcp: 'MCP TOOL' };

function stepSummary(s) {
  if (s.kind === 'shell') return `${s.background ? '[bg] ' : ''}$ ${s.command || '(empty command)'}`;
  if (s.kind === 'mcp') return `${s.serverId || '(server)'} → ${s.toolName || '(tool)'}`;
  const mod = s.provider && s.modelId ? `${s.provider}/${s.modelId}` : 'default model';
  const think = s.thinkingLevel && s.thinkingLevel !== 'auto' ? ` · think:${s.thinkingLevel}` : '';
  const msg = (s.prompt || '(empty prompt)').replace(/\s+/g, ' ').slice(0, 88);
  return `${s.role || 'coder'} · ${mod}${think} · ${msg}`;
}

function stepSpineVar(s) {
  if (s.kind === 'agent' || s.kind === 'subagent') {
    const p = providerToken(s.provider || 'anthropic');
    return p.cssVar ? `var(${p.cssVar})` : 'var(--mx-line-strong)';
  }
  if (s.kind === 'mcp') return 'var(--mx-prov-gemini)';
  return 'var(--mx-ok)';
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

/** Renders the Trigger root node, conditional edges, ordered step list, and add-step bar into `host`. */
export function renderStudioCanvas(host, state, cb) {
  const wf = state.draft;
  const sched = state.scheduleDraft;

  const trigNode = h('div', {
    className: 'mx-studio-node',
    dataset: { selected: String(state.selectedKey === '__trigger__') },
    vars: { 'mx-spine': 'var(--mx-line-strong)' },
    onClick: () => cb.onSelect('__trigger__'),
  },
    h('div', { className: 'mx-tool-head' },
      h('div', { className: 'mx-tool-meta' },
        icon('automation', { size: 16 }),
        h('strong', null, wf.name || 'Untitled Workflow'),
      ),
      sched?.enabled
        ? h('span', { className: 'mx-tag', dataset: { tone: 'warn' } }, icon('clock', { size: 16 }), ` ${sched.cronExpr || '0 9 * * 1-5'} · ${sched.timezone || 'UTC'}`)
        : h('span', { className: 'mx-tag' }, `Manual · /${wf.kind === 'macro' ? 'macro' : 'auto'}:${wf.id || 'new'}`),
    ),
    h('div', { className: 'mx-small' }, `${wf.kind || 'macro'} · ${wf.scope || 'workspace'} · isolation: ${wf.isolation || 'shared'}`),
  );

  const stepEls = [];
  wf.steps.forEach((step, idx) => {
    const whenVal = step.when || 'always';
    stepEls.push(h('div', { className: 'mx-studio-edge' },
      mxButton({
        label: WHEN_LABEL[whenVal] || whenVal,
        size: 'sm',
        variant: 'ghost',
        title: 'Click to cycle condition',
        onClick: (ev) => {
          ev.stopPropagation();
          step.when = WHEN_ORDER[(WHEN_ORDER.indexOf(whenVal) + 1) % WHEN_ORDER.length];
          cb.onMutate();
        },
      }),
    ));

    const move = (delta) => (ev) => {
      ev.stopPropagation();
      const target = idx + delta;
      if (target < 0 || target >= wf.steps.length) return;
      const [item] = wf.steps.splice(idx, 1);
      wf.steps.splice(target, 0, item);
      if (state.selectedKey === idx) state.selectedKey = target;
      cb.onMutate();
    };

    stepEls.push(h('div', {
      className: 'mx-studio-node',
      dataset: { selected: String(state.selectedKey === idx) },
      vars: { 'mx-spine': stepSpineVar(step) },
      onClick: () => cb.onSelect(idx),
    },
      h('div', { className: 'mx-tool-head' },
        h('div', { className: 'mx-tool-meta' },
          (step.kind === 'agent' || step.kind === 'subagent')
            ? mxProviderChip(step.provider || 'anthropic', { showGateway: false, modelLabel: KIND_LABEL[step.kind] || 'AGENT' })
            : h('span', { className: 'mx-tag' }, KIND_LABEL[step.kind] || 'SHELL'),
          h('span', { className: 'mx-mono' }, `#${step.id}`),
        ),
        h('div', { className: 'mx-inline-actions' },
          h('button', { className: 'mx-icon-btn', type: 'button', title: 'Move step up', disabled: idx === 0, onClick: move(-1) }, '↑'),
          h('button', { className: 'mx-icon-btn', type: 'button', title: 'Move step down', disabled: idx === wf.steps.length - 1, onClick: move(1) }, '↓'),
          h('button', {
            className: 'mx-icon-btn',
            type: 'button',
            title: 'Remove step',
            disabled: wf.steps.length <= 1,
            onClick: (ev) => {
              ev.stopPropagation();
              if (wf.steps.length <= 1) return;
              wf.steps.splice(idx, 1);
              state.selectedKey = Math.min(idx, wf.steps.length - 1);
              cb.onMutate();
            },
          }, icon('close', { size: 16 })),
        ),
      ),
      h('div', { className: 'mx-meta-line' }, stepSummary(step)),
    ));
  });

  const addStep = (kind) => () => {
    wf.steps.push(makeStep(kind, wf.steps));
    wf.maxSteps = Math.max(Number(wf.maxSteps || 0), wf.steps.length);
    state.selectedKey = wf.steps.length - 1;
    cb.onMutate();
  };

  const addBar = h('div', { className: 'mx-inline-actions' },
    mxButton({ label: 'Shell step', iconName: 'add', size: 'sm', onClick: addStep('shell') }),
    mxButton({ label: 'Agent step', iconName: 'add', size: 'sm', onClick: addStep('agent') }),
    mxButton({ label: 'MCP tool step', iconName: 'add', size: 'sm', onClick: addStep('mcp') }),
  );

  host.replaceChildren(h('div', { className: 'mx-studio-pipeline' }, trigNode, stepEls, addBar), state.runHost);
}
