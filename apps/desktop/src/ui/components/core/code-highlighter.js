/** @fileoverview Lightweight, zero-dependency, CSP-safe syntax highlighter and file-extension theme mapper. */

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'default', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements',
  'interface', 'type', 'enum', 'import', 'export', 'from', 'as', 'async', 'await', 'yield', 'typeof',
  'instanceof', 'in', 'of', 'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'static',
  'public', 'private', 'protected', 'readonly', 'def', 'elif', 'lambda', 'with', 'pass', 'None', 'True',
  'False', 'fn', 'pub', 'mut', 'struct', 'impl', 'match', 'use', 'mod', 'package', 'func', 'go', 'defer',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'JOIN', 'AND', 'OR',
]);

const EXT_CLASS_MAP = {
  ts: 'file-pill--code', tsx: 'file-pill--code', js: 'file-pill--code', jsx: 'file-pill--code',
  mjs: 'file-pill--code', cjs: 'file-pill--code', mts: 'file-pill--code',
  css: 'file-pill--style', scss: 'file-pill--style', html: 'file-pill--style', svg: 'file-pill--style',
  json: 'file-pill--config', yml: 'file-pill--config', yaml: 'file-pill--config', toml: 'file-pill--config',
  md: 'file-pill--doc', txt: 'file-pill--doc', rst: 'file-pill--doc',
  py: 'file-pill--script', rs: 'file-pill--script', go: 'file-pill--script', sh: 'file-pill--script',
  sql: 'file-pill--data', prisma: 'file-pill--data', graphql: 'file-pill--data',
};

const TOKEN_RE = /(\/\/.*$|#.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*\()|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

const mkSpan = (cls, text) => {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  return s;
};

/** Returns a theme-aware CSS modifier class for a file path based on its extension. */
export function fileExtColorClass(filePath) {
  const clean = String(filePath || '').split(/[#:]/)[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return 'file-pill--default';
  const ext = clean.slice(dot + 1).toLowerCase();
  return EXT_CLASS_MAP[ext] || 'file-pill--default';
}

const appendTo = (parent, node) => (typeof parent.appendChild === 'function' ? parent.appendChild(node) : parent.append(node));

/** Tokenizes a single line of source code into CSP-safe `<span class="syn-*">` DOM nodes. */
export function highlightCodeLine(line, lang) {
  const src = String(line ?? '');
  const frag = document.createDocumentFragment();
  if (!src) {
    appendTo(frag, document.createTextNode(' '));
    return frag;
  }
  const isCommentLang = !lang || !/^(md|markdown|text|txt)$/i.test(lang);
  if (!isCommentLang) {
    appendTo(frag, document.createTextNode(src));
    return frag;
  }
  TOKEN_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = TOKEN_RE.exec(src)) !== null) {
    if (m.index > last) appendTo(frag, document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && /^(py|python|sh|bash|zsh|yaml|yml|toml|sql)?$/i.test(lang || ''))) {
      appendTo(frag, mkSpan('syn-cmt', tok));
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      appendTo(frag, mkSpan('syn-str', tok));
    } else if (/^\d/.test(tok)) {
      appendTo(frag, mkSpan('syn-num', tok));
    } else if (KEYWORDS.has(tok)) {
      appendTo(frag, mkSpan('syn-kw', tok));
    } else if (src[m.index + tok.length] === '(' || /^\s*\(/.test(src.slice(m.index + tok.length, m.index + tok.length + 2))) {
      appendTo(frag, mkSpan('syn-fn', tok));
    } else if (/^[A-Z]/.test(tok)) {
      appendTo(frag, mkSpan('syn-type', tok));
    } else {
      appendTo(frag, document.createTextNode(tok));
    }
    last = m.index + tok.length;
  }
  if (last < src.length) appendTo(frag, document.createTextNode(src.slice(last)));
  return frag;
}
