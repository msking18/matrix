/** @fileoverview Centralized keyboard shortcut registry, chord parsing/matching, and conflict detection. */

export const DEFAULT_SHORTCUTS = Object.freeze({
  palette: 'Ctrl+K',
  sidebar: 'Ctrl+B',
  terminal: 'Ctrl+`',
  settings: 'Ctrl+,',
  launchpad: 'Ctrl+0',
  chats: 'Ctrl+Shift+C',
  dag: 'Ctrl+1',
  provenance: 'Ctrl+2',
  finops: 'Ctrl+3',
  vault: 'Ctrl+4',
  swarms: 'Ctrl+5',
  automations: 'Ctrl+6',
  keys: 'Ctrl+7',
  navBack: 'Alt+Left',
  navForward: 'Alt+Right',
});

export const SHORTCUT_META = Object.freeze([
  ['palette', 'Command Palette'],
  ['sidebar', 'Toggle Conversations Panel'],
  ['terminal', 'Toggle Terminal Dock'],
  ['launchpad', 'Home & Projects'],
  ['chats', 'Active Chats'],
  ['dag', 'Conversation Graph'],
  ['provenance', 'Code Provenance'],
  ['finops', 'Usage & Hardware'],
  ['vault', 'Tools & MCP'],
  ['swarms', 'Swarms'],
  ['automations', 'Automations'],
  ['keys', 'Keys'],
  ['settings', 'Settings'],
  ['navBack', 'Navigate Back'],
  ['navForward', 'Navigate Forward'],
]);

const MOD_ALIASES = new Map([
  ['ctrl', 'Ctrl'], ['control', 'Ctrl'], ['cmd', 'Ctrl'], ['meta', 'Ctrl'], ['cmdorctrl', 'Ctrl'],
  ['alt', 'Alt'], ['option', 'Alt'], ['shift', 'Shift'],
]);

function normalizeKeyToken(raw) {
  const k = String(raw || '').trim();
  if (!k) return '';
  if (k === ' ') return 'Space';
  const lower = k.toLowerCase();
  if (lower === 'spacebar' || lower === 'space') return 'Space';
  if (lower === 'esc' || lower === 'escape') return 'Escape';
  if (lower === 'left' || lower === 'arrowleft') return 'ArrowLeft';
  if (lower === 'right' || lower === 'arrowright') return 'ArrowRight';
  if (/^f([1-9]|1[0-2])$/i.test(k)) return k.toUpperCase();
  if (k.length === 1) return /[a-z]/i.test(k) ? k.toUpperCase() : k;
  return k[0].toUpperCase() + k.slice(1);
}

/** Normalizes a shortcut chord string (e.g. `ctrl + shift + k` → `Ctrl+Shift+K`). */
export function normalizeChord(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const parts = text.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  const mods = new Set();
  let key = '';
  for (const part of parts) {
    const mod = MOD_ALIASES.get(part.toLowerCase());
    if (mod) mods.add(mod);
    else key = normalizeKeyToken(part);
  }
  if (!key) return '';
  const ordered = ['Ctrl', 'Alt', 'Shift'].filter((m) => mods.has(m));
  return [...ordered, key].join('+');
}

/** Formats a live `KeyboardEvent` into a normalized chord, or `''` for bare/invalid keys. */
export function formatKeyEventChord(ev) {
  if (!ev || !ev.key) return '';
  const lower = String(ev.key).toLowerCase();
  if (lower === 'control' || lower === 'shift' || lower === 'alt' || lower === 'meta') return '';
  const key = normalizeKeyToken(ev.key);
  const isFn = /^F([1-9]|1[0-2])$/.test(key);
  const hasPrimaryMod = Boolean(ev.ctrlKey || ev.metaKey || ev.altKey);
  if (!hasPrimaryMod && !isFn) return '';
  const parts = [];
  if (ev.ctrlKey || ev.metaKey) parts.push('Ctrl');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

/** Returns true when a `KeyboardEvent` matches the configured shortcut chord. */
export function matchesShortcut(ev, chord) {
  const norm = normalizeChord(chord);
  if (!ev || !norm) return false;
  const parts = norm.split('+');
  const key = parts.pop();
  const needCtrl = parts.includes('Ctrl');
  const needAlt = parts.includes('Alt');
  const needShift = parts.includes('Shift');
  if (Boolean(ev.ctrlKey || ev.metaKey) !== needCtrl) return false;
  if (Boolean(ev.altKey) !== needAlt) return false;
  if (Boolean(ev.shiftKey) !== needShift) return false;
  return normalizeKeyToken(ev.key) === key;
}

/** Merges `DEFAULT_SHORTCUTS` with normalized user overrides from `settings.shortcuts`. */
export function resolveShortcuts(settings) {
  const out = { ...DEFAULT_SHORTCUTS };
  const overrides = settings?.shortcuts;
  if (overrides && typeof overrides === 'object') {
    for (const [id, raw] of Object.entries(overrides)) {
      if (!(id in DEFAULT_SHORTCUTS)) continue;
      const norm = normalizeChord(raw);
      if (norm) out[id] = norm;
    }
  }
  return out;
}

/** Maps each action ID that collides with another action to the list of conflicting IDs. */
export function findShortcutConflicts(shortcuts) {
  const byChord = new Map();
  for (const [id] of SHORTCUT_META) {
    const norm = normalizeChord(shortcuts?.[id]);
    if (!norm) continue;
    const list = byChord.get(norm) || [];
    list.push(id);
    byChord.set(norm, list);
  }
  const conflicts = {};
  for (const list of byChord.values()) {
    if (list.length < 2) continue;
    for (const id of list) conflicts[id] = list.filter((other) => other !== id);
  }
  return conflicts;
}
