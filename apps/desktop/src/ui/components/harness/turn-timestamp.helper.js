/**
 * @fileoverview Compact, timezone-local conversation turn timestamp formatter and `<time>` element helpers.
 */
import { h } from '../core/dom.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Formats an ISO timestamp into a compact local label (`HH:MM` today, `Mon DD, HH:MM` same year,
 * `YYYY-MM-DD HH:MM` otherwise) plus a full `toLocaleString()` tooltip.
 */
export function formatTurnTimestamp(iso, now = new Date()) {
  if (!iso || typeof iso !== 'string') return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const label = sameDay
    ? hhmm
    : sameYear
      ? `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hhmm}`
      : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
  return { label, title: d.toLocaleString(), iso: d.toISOString() };
}

/** Updates an existing `<time>` element from an ISO string, hiding it if empty/invalid. */
export function updateTurnTimeEl(el, iso, now = new Date()) {
  if (!el) return;
  const fmt = formatTurnTimestamp(iso, now);
  if (!fmt) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.dateTime = fmt.iso;
  el.title = fmt.title;
  el.textContent = fmt.label;
}

/** Creates a `<time class="mx-meta-line mx-tabular harness-turn-time">` element. */
export function createTurnTimeEl(iso, now = new Date()) {
  const el = h('time', { className: 'mx-meta-line mx-tabular harness-turn-time' });
  updateTurnTimeEl(el, iso, now);
  return el;
}
