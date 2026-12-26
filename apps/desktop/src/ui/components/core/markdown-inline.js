/** @fileoverview CSP-safe inline Markdown parser and plain-text preview stripper. */
import { fileExtColorClass } from './code-highlighter.js';

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

const FMT_RE = /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|(?<!\*)\*(?!\s)[^*\n]+?(?<!\s)\*(?!\*)|(?<![A-Za-z0-9_])_(?!\s)[^_\n]+?(?<!\s)_(?![A-Za-z0-9_]))/g;
const LINK_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const PLAIN_IMAGE_RE = /(?<![A-Za-z0-9_./\\:-])(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg)(?![A-Za-z0-9_.-])/gi;
const DOUBLE_CODE_RE = /``([^`\n]+(?:`[^`\n]+)*)``/g;
const SINGLE_CODE_RE = /`([^`\n]+)`/g;
const SAFE_URL_RE = /^https?:\/\//i;
const FILE_URL_RE = /^file:\/\/\/?/i;
const FILE_REF_RE = /^(?:[A-Za-z]:[\\/]|[\\/])?(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|html|json|md|py|rs|go|sql|yml|yaml|toml|sh|txt|svg|png|jpg|jpeg|webp|gif|bmp|ico|avif|prisma|graphql)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)?$/i;
const IMAGE_FILE_RE = /\.(?:png|jpg|jpeg|webp|gif|bmp|ico|avif|svg)$/i;
const SENTINEL_SPLIT_RE = /\uE000CODE(\d+)\uE001/g;

function parseFileTarget(raw) {
  let clean = String(raw || '').trim();
  if (FILE_URL_RE.test(clean)) {
    clean = clean.replace(/^file:\/\/\/?/i, '');
    try { clean = decodeURIComponent(clean); } catch { /* keep raw */ }
  }
  const m = clean.match(FILE_REF_RE);
  if (!m) return null;
  const startLine = Number(m[1] || m[3] || 0) || undefined;
  const endLine = Number(m[2] || m[4] || 0) || startLine;
  const filePath = clean.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/i, '').replace(/\\/g, '/');
  return { filePath, startLine, endLine };
}

function makeFilePill(label, target, mdOpts) {
  const touch = mdOpts?.fileTouches?.getTouch?.(target.filePath) || null;
  const isAbsLabel = /^(?:[A-Za-z]:[\\/]|\/)/.test(String(label || ''));
  const displayLabel = isAbsLabel ? (target.filePath.split('/').pop() || label) : label;
  const btn = mk('button', `md-file-pill ${fileExtColorClass(target.filePath)}`, displayLabel, { type: 'button', title: target.filePath });
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const range = target.startLine
      ? { startLine: target.startLine, endLine: target.endLine, ranges: touch?.ranges }
      : (touch?.ranges?.length ? { startLine: touch.ranges[0].startLine, endLine: touch.ranges[0].endLine, ranges: touch.ranges } : undefined);
    mdOpts?.onOpenFile?.(touch?.filePath || target.filePath, touch?.diffText || '', range);
  });
  return btn;
}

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

function makeSafeLink(url, mdOpts) {
  const a = mk('a', 'md-link', null, { href: url, target: '_blank', rel: 'noopener noreferrer', title: url });
  if (typeof mdOpts?.onOpenUrl === 'function') {
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      mdOpts.onOpenUrl(url, a, ev);
    });
  }
  return a;
}

function trimTrailingUrlPunct(raw) {
  let url = raw;
  let trail = '';
  while (url.length > 0) {
    const ch = url.at(-1);
    if (/[.,;:!?]/.test(ch)) { trail = ch + trail; url = url.slice(0, -1); continue; }
    if (ch === ']' || (ch === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0))) {
      trail = ch + trail; url = url.slice(0, -1); continue;
    }
    break;
  }
  return { url, trail };
}

function appendPlainTextWithImages(target, text, mdOpts) {
  if (!text) return;
  if (typeof mdOpts?.onOpenFile !== 'function') { target.append(document.createTextNode(text)); return; }
  PLAIN_IMAGE_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = PLAIN_IMAGE_RE.exec(text)) !== null) {
    if (m.index > last) target.append(document.createTextNode(text.slice(last, m.index)));
    const imgText = m[0];
    target.append(makeFilePill(imgText, { filePath: imgText.replace(/\\/g, '/') }, mdOpts));
    last = m.index + imgText.length;
  }
  if (last < text.length) target.append(document.createTextNode(text.slice(last)));
}

function appendTextWithBareUrls(target, text, mdOpts) {
  if (!text) return;
  BARE_URL_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = BARE_URL_RE.exec(text)) !== null) {
    if (m.index > last) appendPlainTextWithImages(target, text.slice(last, m.index), mdOpts);
    const { url, trail } = trimTrailingUrlPunct(m[0]);
    if (SAFE_URL_RE.test(url)) {
      const a = makeSafeLink(url, mdOpts);
      a.textContent = url;
      target.append(a);
    } else {
      target.append(document.createTextNode(m[0]));
    }
    if (trail) target.append(document.createTextNode(trail));
    last = m.index + m[0].length;
  }
  if (last < text.length) appendPlainTextWithImages(target, text.slice(last), mdOpts);
}

function appendLeafWithCode(target, text, codes, mdOpts, allowBareUrls = true) {
  if (!text) return;
  SENTINEL_SPLIT_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = SENTINEL_SPLIT_RE.exec(text)) !== null) {
    if (m.index > last) {
      const seg = text.slice(last, m.index);
      if (allowBareUrls) appendTextWithBareUrls(target, seg, mdOpts);
      else target.append(document.createTextNode(seg));
    }
    const code = codes[Number(m[1])];
    if (code !== undefined) {
      const fTarget = mdOpts?.onOpenFile ? parseFileTarget(code) : null;
      const isKnownOrPath = Boolean(fTarget && (fTarget.filePath.includes('/') || IMAGE_FILE_RE.test(fTarget.filePath) || mdOpts?.fileTouches?.getTouch?.(fTarget.filePath)));
      if (isKnownOrPath) target.append(makeFilePill(code, fTarget, mdOpts));
      else target.append(mk('code', 'md-inline-code', code));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    const seg = text.slice(last);
    if (allowBareUrls) appendTextWithBareUrls(target, seg, mdOpts);
    else target.append(document.createTextNode(seg));
  }
}

function appendFormatted(target, text, codes, mdOpts, allowBareUrls = true) {
  if (!text) return;
  const fmtRe = new RegExp(FMT_RE.source, 'g');
  let last = 0;
  let m;
  while ((m = fmtRe.exec(text)) !== null) {
    if (m.index > last) appendLeafWithCode(target, text.slice(last, m.index), codes, mdOpts, allowBareUrls);
    const tok = m[0];
    if (tok.startsWith('***') && tok.endsWith('***')) {
      const strong = mk('strong');
      const em = mk('em');
      appendFormatted(em, tok.slice(3, -3), codes, mdOpts, allowBareUrls);
      strong.append(em);
      target.append(strong);
    } else {
      let tag = 'em';
      let inner = tok.slice(1, -1);
      if (tok.startsWith('**') || tok.startsWith('__')) { tag = 'strong'; inner = tok.slice(2, -2); }
      else if (tok.startsWith('~~')) { tag = 'del'; inner = tok.slice(2, -2); }
      const el = mk(tag);
      appendFormatted(el, inner, codes, mdOpts, allowBareUrls);
      target.append(el);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) appendLeafWithCode(target, text.slice(last), codes, mdOpts, allowBareUrls);
}

function appendLinksAndFormatted(target, text, codes, mdOpts) {
  if (!text) return;
  LINK_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = LINK_RE.exec(text)) !== null) {
    if (m.index > last) appendFormatted(target, text.slice(last, m.index), codes, mdOpts, true);
    const [, bang, label, url] = m;
    const isImg = bang === '!';
    if (SAFE_URL_RE.test(url)) {
      const a = makeSafeLink(url, mdOpts);
      appendFormatted(a, label || url, codes, mdOpts, false);
      target.append(a);
    } else {
      const fTarget = mdOpts?.onOpenFile ? parseFileTarget(url) : null;
      if (fTarget) target.append(makeFilePill(label || fTarget.filePath.split('/').pop() || (isImg ? 'image' : url), fTarget, mdOpts));
      else appendLeafWithCode(target, m[0], codes, mdOpts, false);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) appendFormatted(target, text.slice(last), codes, mdOpts, true);
}

/**
 * Parses inline Markdown into pure DOM nodes inside `targetEl` (zero `innerHTML`).
 * @param {HTMLElement} targetEl Destination element.
 * @param {string} rawText Raw inline markdown string.
 * @param {{ onOpenFile?: Function; fileTouches?: { getTouch(path: string): any } }} [mdOpts] Optional file-pill options.
 */
export function renderInlineMarkdown(targetEl, rawText, mdOpts) {
  const raw = String(rawText ?? '');
  if (!raw) return;
  const { masked, codes } = extractInlineCode(raw);
  appendLinksAndFormatted(targetEl, masked, codes, mdOpts);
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
