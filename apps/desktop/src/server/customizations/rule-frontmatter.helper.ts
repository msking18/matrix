/**
 * @fileoverview Optional YAML frontmatter parser and scope matcher for Matrix Markdown rules.
 * Supports `alwaysApply`, `globs`, `modes`, and `description` while remaining 100% compatible
 * with plain `.md` rule files.
 */

export interface RuleFrontmatter {
  alwaysApply: boolean;
  globs: string[];
  modes: string[];
  description: string;
}

export interface ScopedRuleLike {
  scope: string;
  sourceName: string;
  path?: string;
  content?: string;
  body?: string;
  preview?: string;
  frontmatter?: RuleFrontmatter;
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((s) => unquote(s)).filter(Boolean);
}

/** Parses optional leading YAML frontmatter from a Markdown rule file. */
export function parseRuleFrontmatter(raw: string): { frontmatter: RuleFrontmatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) {
    return {
      frontmatter: { alwaysApply: true, globs: [], modes: [], description: '' },
      body: raw,
    };
  }
  const yaml = match[1]!;
  const body = raw.slice(match[0].length);
  let explicitAlwaysApply: boolean | undefined;
  let globs: string[] = [];
  let modes: string[] = [];
  let description = '';
  let activeListKey: 'globs' | 'modes' | null = null;

  for (const line of yaml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (activeListKey && trimmed.startsWith('- ')) {
      const item = unquote(trimmed.slice(2));
      if (item) {
        if (activeListKey === 'globs') globs.push(item);
        else modes.push(item);
      }
      continue;
    }
    activeListKey = null;
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!;
    const val = kv[2]!.trim();
    if (key === 'alwaysApply') {
      if (val === 'true') explicitAlwaysApply = true;
      else if (val === 'false') explicitAlwaysApply = false;
    } else if (key === 'description') {
      description = unquote(val);
    } else if (key === 'globs') {
      if (val.startsWith('[') && val.endsWith(']')) globs = parseInlineArray(val);
      else if (val) globs = [unquote(val)];
      else activeListKey = 'globs';
    } else if (key === 'modes') {
      if (val.startsWith('[') && val.endsWith(']')) modes = parseInlineArray(val);
      else if (val) modes = [unquote(val)];
      else activeListKey = 'modes';
    }
  }

  const alwaysApply = explicitAlwaysApply !== undefined
    ? explicitAlwaysApply
    : (globs.length === 0 && description.length === 0);

  return {
    frontmatter: { alwaysApply, globs, modes, description },
    body,
  };
}

function ruleGlobToRegex(glob: string): RegExp {
  const norm = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let re = norm.includes('/') ? '^' : '(?:^|/)';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === '*' && norm[i + 1] === '*') {
      i++;
      if (norm[i + 1] === '/') { i++; re += '(?:.*/)?'; }
      else re += '.*';
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '(?:$|/)';
  return new RegExp(re, 'i');
}

/** Determines how a rule applies to the current turn mode and active file/folder paths. */
export function matchesRuleScope(
  frontmatter: RuleFrontmatter | undefined,
  ctx: { mode: string; activePaths?: readonly string[] },
): 'always' | 'glob_match' | 'on_demand' | 'excluded' {
  if (frontmatter?.modes?.length && !frontmatter.modes.includes(ctx.mode)) {
    return 'excluded';
  }
  if (!frontmatter || frontmatter.alwaysApply) {
    return 'always';
  }
  if (frontmatter.globs.length > 0 && ctx.activePaths?.length) {
    const regexes = frontmatter.globs.map(ruleGlobToRegex);
    const normPaths = ctx.activePaths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (normPaths.some((p) => regexes.some((re) => re.test(p)))) {
      return 'glob_match';
    }
  }
  if (frontmatter.description) {
    return 'on_demand';
  }
  return 'excluded';
}

/** Formats scoped rules into system prompt context without 800-char/12-rule silent truncation. */
export function formatScopedRulesContext(
  rules: readonly ScopedRuleLike[],
  opts: { mode: string; activePaths?: readonly string[]; maxChars?: number },
): string {
  const maxChars = Math.max(200, opts.maxChars ?? 12000);
  const parts: string[] = [];
  const onDemand: ScopedRuleLike[] = [];
  let total = 0;

  for (const r of rules) {
    const scopeResult = matchesRuleScope(r.frontmatter, { mode: opts.mode, activePaths: opts.activePaths });
    if (scopeResult === 'excluded') continue;
    if (scopeResult === 'on_demand') {
      onDemand.push(r);
      continue;
    }
    const rawBody = (r.body ?? r.content ?? r.preview ?? '').trim();
    if (!rawBody) continue;
    const header = `[${r.scope}:${r.sourceName}]\n`;
    const remaining = maxChars - total;
    if (remaining <= header.length + 20 && parts.length > 0) break;
    const allowedBody = Math.max(100, remaining - header.length);
    const body = rawBody.length > allowedBody ? rawBody.slice(0, allowedBody) : rawBody;
    const entry = `${header}${body}`;
    parts.push(entry);
    total += entry.length + 2;
  }

  if (onDemand.length > 0 && total + 80 < maxChars) {
    const lines = ['On-Demand Rules (read with read_file if relevant):'];
    for (const r of onDemand) {
      const loc = r.path ? ` (${r.path})` : '';
      const line = `- [${r.scope}:${r.sourceName}]${loc}: ${r.frontmatter?.description ?? ''}`;
      if (total + lines.join('\n').length + line.length + 4 > maxChars) break;
      lines.push(line);
    }
    if (lines.length > 1) parts.push(lines.join('\n'));
  }

  return parts.join('\n\n');
}
