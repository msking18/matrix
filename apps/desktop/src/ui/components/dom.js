/** @fileoverview Pure CSP-safe DOM element factory (`h`) for Matrix v3 UI components. */

/**
 * Creates a DOM element without `innerHTML`.
 * Supports `className`, `dataset`, `style` custom properties (`--*` only),
 * `on*` event listeners, boolean attributes, and nested child arrays/nodes/strings.
 */
export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className' || k === 'class') { el.className = String(v); continue; }
      if (k === 'textContent' || k === 'text') { el.textContent = String(v); continue; }
      if (k === 'dataset' && typeof v === 'object') {
        if (!el.dataset) el.dataset = {};
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
        }
        continue;
      }
      if (k === 'vars' && typeof v === 'object') {
        for (const [vk, vv] of Object.entries(v)) {
          if (vv !== undefined && vv !== null) {
            const prop = vk.startsWith('--') ? vk : `--${vk}`;
            if (typeof el.style?.setProperty === 'function') el.style.setProperty(prop, String(vv));
            else if (el.style) el.style[prop] = String(vv);
          }
        }
        continue;
      }
      if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
        continue;
      }
      if (v === true) {
        if (typeof el.setAttribute === 'function') el.setAttribute(k, '');
        else el[k] = true;
        continue;
      }
      if (k in el && typeof el[k] !== 'function' && !k.includes('-') && !k.startsWith('aria')) {
        try { el[k] = v; continue; } catch { /* fall through to setAttribute */ }
      }
      if (typeof el.setAttribute === 'function') el.setAttribute(k, String(v));
      else el[k] = v;
    }
  }
  const appendChild = (c) => {
    if (c === undefined || c === null || c === false) return;
    if (Array.isArray(c)) { for (const item of c) appendChild(item); return; }
    const isDomNode = (typeof Node !== 'undefined' && c instanceof Node) || (typeof c === 'object' && c !== null && (typeof c.nodeType === 'number' || typeof c.tagName === 'string'));
    el.append(isDomNode ? c : String(c));
  };
  appendChild(children);
  return el;
}
