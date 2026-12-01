/** @fileoverview Compact color-pill dropdown picker with color-name tooltips for DAG groups. */

export const GROUP_COLORS = [
  { id: 'amber', name: 'Amber', hex: '#F59E0B' },
  { id: 'emerald', name: 'Emerald', hex: '#34D399' },
  { id: 'cyan', name: 'Cyan', hex: '#38BDF8' },
  { id: 'violet', name: 'Violet', hex: '#C084FC' },
  { id: 'rose', name: 'Rose', hex: '#F472B6' },
];

/** Builds a compact colored-pill trigger that opens a swatch popover with color-name tooltips. */
export function buildColorPillPicker({ value = 'amber', onChange }) {
  let cur = GROUP_COLORS.find((c) => c.id === value) || GROUP_COLORS[0];
  const wrap = document.createElement('div');
  Object.assign(wrap.style, { position: 'relative', display: 'inline-flex', alignItems: 'center' });

  const trig = document.createElement('button');
  trig.type = 'button';
  Object.assign(trig.style, {
    width: '18px', height: '12px', borderRadius: '999px', padding: '0', cursor: 'pointer',
    border: '1px solid rgba(255,255,255,0.45)', background: cur.hex, flexShrink: '0',
  });

  const menu = document.createElement('div');
  Object.assign(menu.style, {
    position: 'absolute', left: '0', bottom: 'calc(100% + 6px)', zIndex: '40',
    display: 'none', alignItems: 'center', gap: '5px', padding: '5px 7px', borderRadius: '999px',
    background: 'rgba(15, 14, 13, 0.98)', border: '1px solid rgba(255,255,255,0.18)',
    boxShadow: '0 8px 20px rgba(0,0,0,0.65)',
  });

  const syncTrig = () => { trig.style.background = cur.hex; trig.title = `Group color: ${cur.name}`; };
  syncTrig();

  for (const c of GROUP_COLORS) {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.title = c.name;
    sw.setAttribute('aria-label', c.name);
    Object.assign(sw.style, {
      width: '16px', height: '11px', borderRadius: '999px', padding: '0', cursor: 'pointer',
      border: '1px solid rgba(255,255,255,0.4)', background: c.hex,
    });
    sw.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    sw.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cur = c; syncTrig(); menu.style.display = 'none';
      onChange?.(c.id);
    });
    menu.append(sw);
  }

  const closeDoc = (ev) => { if (!wrap.contains(ev.target)) { menu.style.display = 'none'; document.removeEventListener('pointerdown', closeDoc); } };
  trig.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  trig.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const open = menu.style.display === 'none';
    menu.style.display = open ? 'inline-flex' : 'none';
    if (open) document.addEventListener('pointerdown', closeDoc);
    else document.removeEventListener('pointerdown', closeDoc);
  });

  wrap.append(trig, menu);
  return { el: wrap, getValue: () => cur.id, setValue: (id) => { cur = GROUP_COLORS.find((c) => c.id === id) || GROUP_COLORS[0]; syncTrig(); } };
}
