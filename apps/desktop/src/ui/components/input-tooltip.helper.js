/** @fileoverview Delegated hover/focus tooltip helper for truncated input values and placeholders (secret-safe). */
const SKIP_TYPES = new Set(['password', 'hidden', 'checkbox', 'radio', 'range', 'file', 'color', 'button', 'submit', 'reset']);
const SENSITIVE_ATTR_RE = /secret|token|api[-_]?key|password|passphrase/i;
const SENSITIVE_AC_RE = /password|secret|token|cc-/i;

function isSensitiveInput(el) {
  const type = String(el.type || '').toLowerCase();
  if (SKIP_TYPES.has(type)) return true;
  if (el.dataset?.noAutoTooltip === 'true') return true;
  if (SENSITIVE_AC_RE.test(String(el.getAttribute?.('autocomplete') || ''))) return true;
  const nameOrId = `${el.name || ''} ${el.id || ''}`;
  return SENSITIVE_ATTR_RE.test(nameOrId);
}

function syncTooltip(ev) {
  const el = ev?.target;
  if (!el || typeof el.tagName !== 'string') return;
  const tag = el.tagName.toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
  if (isSensitiveInput(el)) return;
  if (el.hasAttribute('title') && el.dataset?.mxAutoTitle !== '1') return;

  const val = typeof el.value === 'string' ? el.value : '';
  if (val && tag === 'INPUT' && el.scrollWidth > el.clientWidth + 1) {
    el.title = val.slice(0, 400);
    el.dataset.mxAutoTitle = '1';
  } else if (!val && el.placeholder) {
    el.title = String(el.placeholder);
    el.dataset.mxAutoTitle = '1';
  } else if (el.dataset?.mxAutoTitle === '1') {
    el.removeAttribute('title');
    delete el.dataset.mxAutoTitle;
  }
}

/** Attaches delegated `mouseover` and `focusin` listeners that populate hover tooltips on inputs/textareas. */
export function bindAutoInputTooltips(root = document) {
  if (!root || typeof root.addEventListener !== 'function') return () => {};
  root.addEventListener('mouseover', syncTooltip, true);
  root.addEventListener('focusin', syncTooltip, true);
  return () => {
    root.removeEventListener('mouseover', syncTooltip, true);
    root.removeEventListener('focusin', syncTooltip, true);
  };
}
