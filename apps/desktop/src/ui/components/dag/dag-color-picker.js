/** @fileoverview Muted theme-token color-pill picker for DAG group borders (`--mx-grp-1..6`). */
import { h } from '../core/dom.js';

export const GROUP_COLORS = [
  { id: 'slate', name: 'Slate', cssVar: '--mx-grp-1' },
  { id: 'sage', name: 'Sage', cssVar: '--mx-grp-2' },
  { id: 'ochre', name: 'Ochre', cssVar: '--mx-grp-3' },
  { id: 'plum', name: 'Plum', cssVar: '--mx-grp-4' },
  { id: 'teal', name: 'Teal', cssVar: '--mx-grp-5' },
  { id: 'terracotta', name: 'Terracotta', cssVar: '--mx-grp-6' },
];

const LEGACY_MAP = {
  amber: 'ochre',
  emerald: 'sage',
  cyan: 'teal',
  violet: 'plum',
  rose: 'terracotta',
};

function resolveGroupColor(value) {
  const id = LEGACY_MAP[value] || value;
  return GROUP_COLORS.find((c) => c.id === id) || GROUP_COLORS[0];
}

/** Builds a compact muted-swatch trigger opening a group border color popover. */
export function buildColorPillPicker({ value = 'slate', onChange }) {
  let cur = resolveGroupColor(value);

  const trig = h('button', {
    className: 'mx-grp-trig',
    type: 'button',
    title: `Group border: ${cur.name}`,
    vars: { 'mx-grp-swatch': `var(${cur.cssVar})` },
    onPointerdown: (ev) => ev.stopPropagation(),
  });

  const menu = h('div', { className: 'mx-grp-menu', hidden: true });
  const syncTrig = () => {
    trig.style.setProperty('--mx-grp-swatch', `var(${cur.cssVar})`);
    trig.title = `Group border: ${cur.name}`;
  };

  for (const c of GROUP_COLORS) {
    menu.append(h('button', {
      className: 'mx-grp-sw',
      type: 'button',
      title: c.name,
      'aria-label': c.name,
      vars: { 'mx-grp-swatch': `var(${c.cssVar})` },
      onPointerdown: (ev) => ev.stopPropagation(),
      onClick: (ev) => {
        ev.stopPropagation();
        cur = c;
        syncTrig();
        menu.hidden = true;
        onChange?.(c.id);
      },
    }));
  }

  const wrap = h('div', { className: 'mx-grp-picker' }, trig, menu);
  const closeDoc = (ev) => {
    if (!wrap.contains(ev.target)) {
      menu.hidden = true;
      document.removeEventListener('pointerdown', closeDoc);
    }
  };

  trig.addEventListener('click', (ev) => {
    ev.stopPropagation();
    menu.hidden = !menu.hidden;
    if (!menu.hidden) document.addEventListener('pointerdown', closeDoc);
    else document.removeEventListener('pointerdown', closeDoc);
  });

  return {
    el: wrap,
    getValue: () => cur.id,
    setValue: (id) => { cur = resolveGroupColor(id); syncTrig(); },
  };
}
