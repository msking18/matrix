/** @fileoverview Floating menu offering In-Built Browser, External Browser, or Copy URL actions. */

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

let activeCleanup = null;

function formatHostHint(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const shortPath = u.pathname && u.pathname !== '/' ? u.pathname : '';
    const text = `${u.host}${shortPath}`;
    return text.length > 42 ? `${text.slice(0, 39)}...` : text;
  } catch {
    return rawUrl.length > 42 ? `${rawUrl.slice(0, 39)}...` : rawUrl;
  }
}

/** Opens a compact URL action popover anchored to `anchorEl` (closes on outside click / Esc / scroll). */
export function openUrlActionPopover({ url, anchorEl, onOpenInBuilt, onOpenExternal, onCopy } = {}) {
  const targetUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) return null;
  activeCleanup?.();

  const pop = mk('div', 'mx-url-popover', null, { role: 'menu', 'aria-label': 'Open URL options' });
  pop.append(mk('div', 'mx-url-popover-head mono', formatHostHint(targetUrl), { title: targetUrl }));

  const cleanup = () => {
    window.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('scroll', cleanup, true);
    pop.remove();
    if (activeCleanup === cleanup) activeCleanup = null;
  };
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); cleanup(); } };
  const onOutside = (ev) => { if (!pop.contains(ev.target) && ev.target !== anchorEl) cleanup(); };

  const addAction = (label, iconTxt, handler) => {
    const btn = mk('button', 'mx-url-popover-item', null, { type: 'button', role: 'menuitem' });
    btn.append(mk('span', 'mx-url-popover-icon', iconTxt), mk('span', null, label));
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
      handler?.(targetUrl);
    });
    pop.append(btn);
  };

  addAction('Open in In-Built Browser', '◫', onOpenInBuilt);
  addAction('Open in External Browser', '↗', onOpenExternal);
  addAction('Copy URL', '⧉', onCopy);

  document.body.appendChild(pop);
  const rect = anchorEl?.getBoundingClientRect?.() || { left: 40, bottom: 40, top: 40 };
  const popW = pop.offsetWidth || 228;
  const popH = pop.offsetHeight || 128;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const left = Math.max(8, Math.min(rect.left, vw - popW - 8));
  const top = rect.bottom + popH + 8 > vh ? Math.max(8, rect.top - popH - 6) : Math.max(8, rect.bottom + 4);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  activeCleanup = cleanup;
  setTimeout(() => {
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('scroll', cleanup, true);
  }, 0);
  return { el: pop, close: cleanup };
}
