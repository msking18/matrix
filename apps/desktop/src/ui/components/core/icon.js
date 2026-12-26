// components/icon.js: the only way views create icons.
// Icons come from /assets/icons.svg (one sprite of <symbol id="mx-name">). Colour is inherited
// from CSS (stroke: currentColor), so icons never carry their own colour.
const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SPRITE = '/assets/icons.svg';
const SIZES = new Set([16, 20, 24]);

/**
 * @param {string} name   icon name without the "mx-" prefix, e.g. "graph"
 * @param {{size?: 16|20|24, label?: string}} [opts]
 *   label: accessible name. Omit for decorative icons next to visible text.
 *   Icon-only buttons must pass a label (or label the button itself).
 * @returns {SVGSVGElement}
 */
const mkSvg = (tag) => (typeof document.createElementNS === 'function' ? document.createElementNS(SVG_NS, tag) : document.createElement(tag));

export function icon(name, { size = 16, label } = {}) {
  if (!SIZES.has(size)) throw new Error(`icon size must be 16, 20 or 24, got ${size}`);
  const svg = mkSvg('svg');
  svg.setAttribute('class', 'mx-icon');
  svg.setAttribute('data-size', String(size));
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('focusable', 'false');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  const use = mkSvg('use');
  use.setAttribute('href', `${SPRITE}#mx-${name}`);
  if (typeof use.setAttributeNS === 'function') use.setAttributeNS(XLINK_NS, 'xlink:href', `${SPRITE}#mx-${name}`);
  svg.append(use);
  return svg;
}
