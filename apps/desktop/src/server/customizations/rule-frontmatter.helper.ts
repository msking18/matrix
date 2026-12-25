/**
 * @fileoverview Optional YAML frontmatter parser and scope matcher for Matrix Markdown rules.
 * Supports `alwaysApply`, `globs`, `modes`, and `description` while remaining 100% compatible
 * with plain `.md` rule files.
 */

export interface RuleFrontmatter {
  alwaysApply: boolean;
  globs: string[];
  modes: string[];
  skills?: string[];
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
      frontmatter: { alwaysApply: true, globs: [], modes: [], skills: [], description: '' },
      body: raw,
    };
  }
  const yaml = match[1]!;
  const body = raw.slice(match[0].length);
  let explicitAlwaysApply: boolean | undefined;
  let globs: string[] = [];
  let modes: string[] = [];
  let skills: string[] = [];
  let description = '';
  let activeListKey: 'globs' | 'modes' | 'skills' | null = null;

  for (const line of yaml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (activeListKey && trimmed.startsWith('- ')) {
      const item = unquote(trimmed.slice(2));
      if (item) {
        if (activeListKey === 'globs') globs.push(item);
        else if (activeListKey === 'modes') modes.push(item);
        else skills.push(item);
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
    } else if (key === 'skills') {
      if (val.startsWith('[') && val.endsWith(']')) skills = parseInlineArray(val);
      else if (val) skills = [unquote(val)];
      else activeListKey = 'skills';
    }
  }

  const alwaysApply = explicitAlwaysApply !== undefined
    ? explicitAlwaysApply
    : (globs.length === 0 && description.length === 0);

  return {
    frontmatter: { alwaysApply, globs, modes, skills, description },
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
  if (frontmatter.description || frontmatter.globs.length > 0) {
    return 'on_demand';
  }
  return 'excluded';
}

/** Formats scoped rules into system prompt context without 800-char/12-rule silent truncation. */
function formatRuleList(rules: readonly ScopedRuleLike[], budget: number): string[] {
  const parts: string[] = [];
  let total = 0;
  for (const r of rules) {
    const rawBody = (r.body ?? r.content ?? r.preview ?? '').trim();
    if (!rawBody) continue;
    const header = `[${r.scope}:${r.sourceName}]\n`;
    const remaining = budget - total;
    if (remaining <= header.length + 20 && parts.length > 0) break;
    const allowedBody = Math.max(100, remaining - header.length);
    const body = rawBody.length > allowedBody ? rawBody.slice(0, allowedBody) : rawBody;
    const entry = `${header}${body}`;
    parts.push(entry);
    total += entry.length + 2;
  }
  return parts;
}

const fullRuleListLen = (rules: readonly ScopedRuleLike[]): number =>
  rules.reduce((sum, r) => {
    const rawBody = (r.body ?? r.content ?? r.preview ?? '').trim();
    return rawBody ? sum + `[${r.scope}:${r.sourceName}]\n`.length + rawBody.length + 2 : sum;
  }, 0);

/** Formats scoped rules with reserved budgets for `WORKSPACE` and `On-Demand Rules`. */
export function formatScopedRulesContext(
  rules: readonly ScopedRuleLike[],
  opts: { mode: string; activePaths?: readonly string[]; maxChars?: number },
): string {
  const maxChars = Math.max(200, opts.maxChars ?? 24000);
  const otherActive: ScopedRuleLike[] = [];
  const wsActive: ScopedRuleLike[] = [];
  const onDemand: ScopedRuleLike[] = [];
  for (const r of rules) {
    const scopeResult = matchesRuleScope(r.frontmatter, { mode: opts.mode, activePaths: opts.activePaths });
    if (scopeResult === 'excluded') continue;
    if (scopeResult === 'on_demand') { onDemand.push(r); continue; }
    if (r.scope === 'WORKSPACE') wsActive.push(r);
    else otherActive.push(r);
  }
  let onDemandText = '';
  if (onDemand.length > 0) {
    const odBudget = Math.min(2400, Math.floor(maxChars * 0.2));
    const lines = ['On-Demand Rules (read with read_file if relevant):'];
    for (const r of onDemand) {
      const loc = r.path ? ` (${r.path})` : '';
      const globHint = r.frontmatter?.globs?.length ? ` [globs: ${r.frontmatter.globs.join(', ')}]` : '';
      const desc = r.frontmatter?.description?.trim() || 'Apply when working on matching files.';
      const line = `- [${r.scope}:${r.sourceName}]${loc}${globHint}: ${desc}`;
      if (lines.join('\n').length + line.length + 1 > odBudget && lines.length > 1) break;
      lines.push(line);
    }
    if (lines.length > 1) onDemandText = lines.join('\n');
  }
  const activeBudget = Math.max(200, maxChars - (onDemandText ? onDemandText.length + 2 : 0));
  const otherFullLen = fullRuleListLen(otherActive);
  const wsFullLen = fullRuleListLen(wsActive);
  let otherParts: string[];
  let wsParts: string[];
  if (wsFullLen + otherFullLen <= activeBudget) {
    otherParts = formatRuleList(otherActive, activeBudget);
    wsParts = formatRuleList(wsActive, activeBudget);
  } else {
    const wsMin = Math.max(Math.min(4000, Math.floor(activeBudget * 0.5)), Math.floor(activeBudget * 0.45));
    const wsBudget = Math.min(wsFullLen, wsMin);
    const otherBudget = Math.max(100, activeBudget - wsBudget);
    otherParts = formatRuleList(otherActive, otherBudget);
    wsParts = formatRuleList(wsActive, wsBudget);
  }
  const out = [...otherParts, ...wsParts];
  if (onDemandText) out.push(onDemandText);
  return out.join('\n\n');
}

/** Formats only rules whose `globs` match `activePaths` (for prefix-cache-safe `<turn_context>` injection). */
export function formatMatchedGlobRulesContext(
  rules: readonly ScopedRuleLike[],
  opts: { mode: string; activePaths?: readonly string[]; maxChars?: number },
): string {
  const matched = rules.filter((r) => matchesRuleScope(r.frontmatter, { mode: opts.mode, activePaths: opts.activePaths }) === 'glob_match');
  if (matched.length === 0) return '';
  return formatRuleList(matched, Math.max(200, opts.maxChars ?? 6000)).join('\n\n');
}

/** Collects deduplicated skill names declared in frontmatter of active (`always`/`glob_match`) rules. */
export function collectTriggeredRuleSkills(
  rules: readonly ScopedRuleLike[],
  ctx: { mode: string; activePaths?: readonly string[] },
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rules) {
    const scopeResult = matchesRuleScope(r.frontmatter, ctx);
    if (scopeResult !== 'always' && scopeResult !== 'glob_match') continue;
    for (const raw of r.frontmatter?.skills ?? []) {
      const name = raw.trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
  }
  return out;
}
