/**
 * @fileoverview Shared DAG UI primitives (`PROVIDERS`, `mk`, `addOpts`) and compatibility
 * wrapper for legacy `renderNodeWorkbenchDrawer` callers delegating to full-viewport Node Harness (`ADR D14`).
 */
import { buildAutomationsPane } from './dag-automations-tab.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';

export const PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama'];

/** Creates a DOM element with optional className, textContent, inline styles, and properties. */
export const mk = (tag, cls, text, styles, props) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  if (styles) Object.assign(el.style, styles);
  return props ? Object.assign(el, props) : el;
};

/** Appends `[value, label]` option pairs into a `<select>` element. */
export const addOpts = (sel, items) => {
  for (const [v, l] of items) sel.appendChild(mk('option', null, l, null, { value: v }));
  return sel;
};

/**
 * Compatibility wrapper rendering a compact launcher into `panel` to open the full-viewport Node Harness.
 * @param {HTMLElement} panel Target container element.
 * @param {Record<string, any> | null} node Selected DAG node.
 * @param {string} handoffMd Optional cognitive handoff markdown.
 * @param {Record<string, any>} ctx Shell context.
 * @param {(() => Promise<void> | void) | undefined} onMutated Mutation callback.
 * @param {(() => void) | undefined} onClose Close callback.
 */
export function renderNodeWorkbenchDrawer(panel, node, handoffMd, ctx, onMutated, onClose) {
  panel.replaceChildren();
  if (!node) { panel.style.display = 'none'; return; }
  Object.assign(panel.style, { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px' });
  const d = node.data || {};
  const prov = d.provider || node.type?.replace('Node', '') || 'gemini';
  const head = mk('div', 'modal-head', null, { padding: '0 0 8px' });
  const titleWrap = mk('div', null, null, { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' });
  titleWrap.append(
    mk('strong', null, d.label || d.title || node.id, { fontSize: '13px', color: 'var(--mx-ink-1)' }),
    mk('span', `badge badge-${prov === 'ollama' ? 'local' : prov}`, prov),
    mk('span', 'badge', d.status || 'IDLE'),
  );
  const closeBtn = mk('button', 'modal-close', '×', null, { type: 'button', onclick: onClose });
  closeBtn.setAttribute('aria-label', 'Close workbench');
  head.append(titleWrap, closeBtn);

  const openBtn = mk('button', 'btn btn-primary', 'Open Full-Viewport Node Harness ⤢', null, {
    type: 'button',
    onclick: () => void ctx?.openNodeHarness?.(node.id),
  });
  panel.append(head, openBtn, buildAutomationsPane(node, ctx, onMutated));
  if (handoffMd) {
    const mdBox = mk('div', 'mem-md-body', null, { maxHeight: '160px', overflowY: 'auto', padding: '8px 10px', borderRadius: '8px', background: 'var(--mx-panel)', border: '1px solid color-mix(in srgb, var(--mx-ink-1) 8%, transparent)' });
    mdBox.append(renderSafeMarkdown(handoffMd));
    panel.appendChild(mdBox);
  }
}
