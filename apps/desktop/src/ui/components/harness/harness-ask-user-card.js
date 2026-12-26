/** @fileoverview Inline mid-turn `ask_user` clarification card rendered inside the Node Harness stream. */
import { h } from '../core/dom.js';

/** Builds an inline question card for `TOOL_APPROVAL_REQUIRED` events with `conflictKind: 'ask_user'`. */
export function createAskUserCard({ payload, onResolve }) {
  const approvalId = String(payload?.approvalId || '');
  const ask = payload?.askPayload || {};
  const question = String(ask.question || payload?.targetPreview || 'Clarification needed');
  const contextText = String(ask.context || '').trim();
  const options = Array.isArray(ask.options) ? ask.options : [];
  const allowFreeText = ask.allowFreeText !== false;
  const multiSelect = Boolean(ask.multiSelect);
  const selected = new Set();

  const badge = h('span', { className: 'badge badge-gold mono' }, 'INPUT NEEDED');
  const head = h('div', { className: 'approval-card-head' },
    h('div', { className: 'topbar-left' },
      h('span', { className: 'step-pill mono' }, 'ASK USER'),
      badge,
    ),
  );
  const qEl = h('div', { className: 'ask-user-question' }, question);
  const ctxEl = contextText ? h('div', { className: 'ask-user-context mx-small' }, contextText) : null;
  const controls = h('div', { className: 'ask-user-controls' });

  let freeInput = null;
  let submitting = false;

  const setDisabled = (disabled) => {
    for (const b of controls.querySelectorAll('button')) b.disabled = disabled;
    if (freeInput) freeInput.disabled = disabled;
  };

  const resolveState = ({ approved, action, answer, selectedOptions }) => {
    const skipped = action === 'skip' || (!approved && !answer && !(selectedOptions?.length));
    card.classList.toggle('is-approved', !skipped);
    card.classList.toggle('is-denied', skipped);
    badge.className = skipped ? 'badge mono' : 'badge badge-openai mono';
    badge.textContent = skipped ? 'SKIPPED' : 'ANSWERED';
    const parts = [];
    if (Array.isArray(selectedOptions) && selectedOptions.length) parts.push(selectedOptions.join(', '));
    if (answer && (!selectedOptions?.length || !selectedOptions.includes(answer))) parts.push(answer);
    const summary = skipped ? 'Skipped — agent continuing.' : `Answer: ${parts.join(' · ') || 'Submitted'}`;
    controls.replaceChildren(h('div', { className: 'ask-user-resolved mx-mono' }, summary));
  };

  const submit = async (resPayload) => {
    if (submitting) return;
    submitting = true;
    setDisabled(true);
    try {
      await onResolve?.({ approvalId, ...resPayload });
      resolveState(resPayload);
    } catch {
      submitting = false;
      setDisabled(false);
    }
  };

  if (options.length > 0) {
    const optList = h('div', { className: 'ask-opt-list' });
    for (const opt of options) {
      const label = String(opt?.label || '').trim();
      if (!label) continue;
      const desc = String(opt?.description || '').trim();
      if (multiSelect) {
        const btn = h('button', {
          className: 'ask-opt-btn',
          type: 'button',
          'aria-pressed': 'false',
          onClick: () => {
            if (selected.has(label)) selected.delete(label);
            else selected.add(label);
            btn.classList.toggle('is-selected', selected.has(label));
            btn.setAttribute('aria-pressed', String(selected.has(label)));
          },
        },
          h('span', { className: 'ask-opt-label' }, label),
          desc ? h('span', { className: 'ask-opt-desc mx-small' }, desc) : null,
        );
        optList.append(btn);
      } else {
        const btn = h('button', {
          className: 'ask-opt-btn',
          type: 'button',
          onClick: () => {
            void submit({ approved: true, action: 'answer', selectedOptions: [label], answer: label });
          },
        },
          h('span', { className: 'ask-opt-label' }, label),
          desc ? h('span', { className: 'ask-opt-desc mx-small' }, desc) : null,
        );
        optList.append(btn);
      }
    }
    controls.append(optList);
  }

  const submitCurrent = () => {
    const text = freeInput ? freeInput.value.trim() : '';
    const sel = [...selected];
    if (!text && sel.length === 0) return;
    void submit({
      approved: true,
      action: 'answer',
      ...(sel.length ? { selectedOptions: sel } : {}),
      answer: text || sel.join(', '),
    });
  };

  if (allowFreeText) {
    const ph = String(ask.placeholder || (options.length ? 'Or type a custom answer...' : 'Type your answer...'));
    freeInput = h('input', {
      className: 'input ask-user-input',
      type: 'text',
      placeholder: ph,
      title: ph,
      'aria-label': question,
      onKeydown: (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          submitCurrent();
        }
      },
    });
    controls.append(freeInput);
  }

  const actions = h('div', { className: 'approval-actions' });
  if (allowFreeText || multiSelect) {
    actions.append(h('button', {
      className: 'btn btn-sm btn-primary',
      type: 'button',
      onClick: submitCurrent,
    }, multiSelect ? 'Submit selection' : 'Submit'));
  }
  actions.append(h('button', {
    className: 'btn btn-sm btn-ghost',
    type: 'button',
    onClick: () => { void submit({ approved: false, action: 'skip', reason: 'Skipped by user' }); },
  }, 'Skip'));
  controls.append(actions);

  const card = h('div', { className: 'approval-card ask-user-card' }, head, qEl, ctxEl, controls);
  return { el: card, approvalId, resolveState };
}
