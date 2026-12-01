/** @fileoverview CSP-safe inline Markdown parser and plain-text preview stripper. */

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

const FMT_RE = /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|(?<!\*)\*(?!\s)[^*\n]+?(?<!\s)\*(?!\*)|(?<![A-Za-z0-9_])_(?!\s)[^_\n]+?(?<!\s)_(?![A-Za-z0-9_]))/g;
const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;
const DOUBLE_CODE_RE = /``([^`\n]+(?:`[^`\n]+)*)``/g;
const SINGLE_CODE_RE = /`([^`\n]+)`/g;
const SAFE_URL_RE = /^https?:\/\//i;
const SENTINEL_SPLIT_RE = /\uE000CODE(\d+)\uE001/g;

function extractInlineCode(raw) {
  const codes = [];
  const stash = (code) => {
    const idx = codes.length;
    codes.push(code);
    return `\uE000CODE${idx}\uE001`;
  };
  const masked = raw
    .replace(DOUBLE_CODE_RE, (_m, inner) => stash(inner))
    .replace(SINGLE_CODE_RE, (_m, inner) => stash(inner));
  return { masked, codes };
}

function appendLeafWithCode(target, text, codes) {
  if (!text) return;
  SENTINEL_SPLIT_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = SENTINEL_SPLIT_RE.exec(text)) !== null) {
    if (m.index > last) target.append(document.createTextNode(text.slice(last, m.index)));
    const code = codes[Number(m[1])];
    if (code !== undefined) target.append(mk('code', 'md-inline-code', code));
    last = m.index + m[0].length;
  }
  if (last < text.length) target.append(document.createTextNode(text.slice(last)));
}

function appendFormatted(target, text, codes) {
  if (!text) return;
  const fmtRe = new RegExp(FMT_RE.source, 'g');
  let last = 0;
  let m;
  while ((m = fmtRe.exec(text)) !== null) {
    if (m.index > last) appendLeafWithCode(target, text.slice(last, m.index), codes);
    const tok = m[0];
    if (tok.startsWith('***') && tok.endsWith('***')) {
      const strong = mk('strong');
      const em = mk('em');
      appendFormatted(em, tok.slice(3, -3), codes);
      strong.append(em);
      target.append(strong);
    } else {
      let tag = 'em';
      let inner = tok.slice(1, -1);
      if (tok.startsWith('**') || tok.startsWith('__')) { tag = 'strong'; inner = tok.slice(2, -2); }
      else if (tok.startsWith('~~')) { tag = 'del'; inner = tok.slice(2, -2); }
      const el = mk(tag);
      appendFormatted(el, inner, codes);
      target.append(el);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) appendLeafWithCode(target, text.slice(last), codes);
}

function appendLinksAndFormatted(target, text, codes) {
  if (!text) return;
  LINK_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = LINK_RE.exec(text)) !== null) {
    if (m.index > last) appendFormatted(target, text.slice(last, m.index), codes);
    const [, label, url] = m;
    if (SAFE_URL_RE.test(url)) {
      const a = mk('a', 'md-link', null, { href: url, target: '_blank', rel: 'noopener noreferrer' });
      appendFormatted(a, label, codes);
      target.append(a);
    } else {
      appendLeafWithCode(target, m[0], codes);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) appendFormatted(target, text.slice(last), codes);
}

/**
 * Parses inline Markdown into pure DOM nodes inside `targetEl` (zero `innerHTML`).
 * @param {HTMLElement} targetEl Destination element.
 * @param {string} rawText Raw inline markdown string.
 */
export function renderInlineMarkdown(targetEl, rawText) {
  const raw = String(rawText ?? '');
  if (!raw) return;
  const { masked, codes } = extractInlineCode(raw);
  appendLinksAndFormatted(targetEl, masked, codes);
}

/**
 * Strips Markdown syntax into clean single-line prose for card previews.
 * @param {string} text Raw markdown string.
 * @param {number} [maxLen=150] Maximum preview length.
 * @returns {string} Plain-text truncated preview.
 */
export function stripMarkdownPreview(text, maxLen = 150) {
  const clean = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*(?:>|\d+\.|[-*])\s+/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}
