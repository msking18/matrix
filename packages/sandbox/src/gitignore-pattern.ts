/**
 * @fileoverview Pure zero-dependency `.gitignore` rule compiler and matcher.
 * Implements gitignore syntax: comments, escaping, trailing whitespace, negation,
 * directory-only trailing `/`, anchored vs basename patterns, and globs.
 */

/** Single compiled rule parsed from a `.gitignore` or `.git/info/exclude` file. */
export interface CompiledGitignoreRule {
  raw: string;
  baseDir: string;
  negated: boolean;
  directoryOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

const REGEX_SPECIAL_RE = /[.*+?^${}()|[\]\\]/;

/** Normalizes a workspace-relative path to POSIX form without leading/trailing slashes. */
export function normalizeRelPath(relPath: string): string {
  let norm = relPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (norm.startsWith('./')) norm = norm.slice(2);
  while (norm.startsWith('/')) norm = norm.slice(1);
  while (norm.endsWith('/')) norm = norm.slice(0, -1);
  return norm === '.' ? '' : norm;
}

function stripTrailingUnescapedWhitespace(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    let bs = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i--) bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function escapeRegexChar(ch: string): string {
  return REGEX_SPECIAL_RE.test(ch) ? `\\${ch}` : ch;
}

function parseCharClass(pattern: string, start: number): { regex: string; nextIndex: number } | null {
  let i = start + 1;
  const negated = i < pattern.length && (pattern[i] === '!' || pattern[i] === '^');
  if (negated) i++;
  let body = '';
  if (i < pattern.length && pattern[i] === ']') {
    body += '\\]';
    i++;
  }
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      body += `\\${pattern[i + 1]}`;
      i += 2;
    } else if (ch === ']') {
      return { regex: negated ? `[^/${body}]` : `(?!/)[${body}]`, nextIndex: i + 1 };
    } else {
      body += ch;
      i++;
    }
  }
  return null;
}

function globToRegexBody(pattern: string): string {
  if (pattern === '**') return '.*';
  let out = '';
  for (let i = 0; i < pattern.length; ) {
    if (i === 0 && pattern.startsWith('**/')) {
      out += '(?:.+/)?';
      i += 3;
      while (pattern.slice(i, i + 3) === '**/') i += 3;
    } else if (pattern.slice(i, i + 4) === '/**/') {
      out += '(?:/|/.+/)';
      i += 4;
      while (pattern.slice(i, i + 3) === '**/') i += 3;
    } else if (pattern.slice(i) === '/**') {
      out += '/.+';
      i += 3;
    } else if (pattern[i] === '\\') {
      out += i + 1 < pattern.length ? escapeRegexChar(pattern[i + 1]) : '\\\\';
      i += i + 1 < pattern.length ? 2 : 1;
    } else if (pattern[i] === '*') {
      while (pattern[i + 1] === '*') i++;
      out += '[^/]*';
      i++;
    } else if (pattern[i] === '?') {
      out += '[^/]';
      i++;
    } else if (pattern[i] === '[') {
      const cls = parseCharClass(pattern, i);
      out += cls ? cls.regex : '\\[';
      i = cls ? cls.nextIndex : i + 1;
    } else {
      out += escapeRegexChar(pattern[i]);
      i++;
    }
  }
  return out;
}

/** Compiles a single `.gitignore` line relative to `baseDir` (`''` for repository root). */
export function compileGitignoreRule(rawLine: string, baseDir = ''): CompiledGitignoreRule | null {
  let line = stripTrailingUnescapedWhitespace(rawLine.replace(/\r$/, ''));
  if (!line || line.startsWith('#')) return null;

  const negated = line.startsWith('!');
  if (negated) line = line.slice(1);
  if (!line) return null;

  const directoryOnly = line.endsWith('/');
  if (directoryOnly) line = line.slice(0, -1);
  if (!line) return null;

  const anchored = line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;

  const body = globToRegexBody(line);
  const regex = anchored ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`);
  return { raw: rawLine, baseDir: normalizeRelPath(baseDir), negated, directoryOnly, anchored, regex };
}

/** Parses full `.gitignore` file contents into an ordered array of compiled rules. */
export function parseGitignoreContent(content: string, baseDir = ''): CompiledGitignoreRule[] {
  const rules: CompiledGitignoreRule[] = [];
  for (const line of content.split('\n')) {
    const compiled = compileGitignoreRule(line, baseDir);
    if (compiled) rules.push(compiled);
  }
  return rules;
}

/** Tests whether a single compiled rule matches a workspace-relative path. */
export function matchesGitignoreRule(rule: CompiledGitignoreRule, relPath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;
  if (rule.baseDir) {
    const prefix = `${rule.baseDir}/`;
    if (!norm.startsWith(prefix)) return false;
    return rule.regex.test(norm.slice(prefix.length));
  }
  return rule.regex.test(norm);
}
