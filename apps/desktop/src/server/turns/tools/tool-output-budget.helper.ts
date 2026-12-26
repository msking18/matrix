/**
 * @fileoverview Deterministic output budgets for noisy agent tools (`run_shell`,
 * `read_file`, `load_skill`, `list_capabilities`, and `search_memory`).
 */

const SHELL_TEXT_FIELDS = ['output', 'stdout', 'stderr'] as const;

function truncateHeadTail(text: string, budget: number): { text: string; omitted: number } {
  if (text.length <= budget) return { text, omitted: 0 };
  const safeBudget = Math.max(0, budget);
  const maxNotice = 40;
  if (safeBudget <= maxNotice + 20) {
    return { text: text.slice(0, safeBudget), omitted: text.length - safeBudget };
  }
  const headLen = Math.floor((safeBudget - maxNotice) * 0.6);
  const tailLen = Math.max(0, safeBudget - maxNotice - headLen);
  const omitted = text.length - headLen - tailLen;
  return {
    text: `${text.slice(0, headLen)}\n…[${omitted} chars omitted]…\n${text.slice(text.length - tailLen)}`,
    omitted,
  };
}

/** Caps `run_shell` JSON `output`, `stdout`, and `stderr` fields so combined shell text stays <= `maxChars`. */
export function capShellJsonOutput(rawJson: string, maxChars = 12_000): string {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rawJson.length <= maxChars ? rawJson : `${rawJson.slice(0, maxChars)}\n…[truncated ${rawJson.length - maxChars} chars]`;
    }
    const obj = parsed as Record<string, unknown>;
    const active = SHELL_TEXT_FIELDS
      .filter((k) => typeof obj[k] === 'string' && (obj[k] as string).length > 0)
      .map((key) => ({ key, text: obj[key] as string }));
    const totalLen = active.reduce((sum, f) => sum + f.text.length, 0);
    if (totalLen <= maxChars) return rawJson;

    const sorted = [...active].sort((a, b) => a.text.length - b.text.length);
    const budgets = new Map<string, number>();
    let remaining = maxChars;
    for (let i = 0; i < sorted.length; i++) {
      const f = sorted[i]!;
      const fair = Math.floor(remaining / (sorted.length - i));
      const alloc = Math.min(f.text.length, fair);
      budgets.set(f.key, alloc);
      remaining -= alloc;
    }

    const updated: Record<string, unknown> = { ...obj };
    let truncatedChars = 0;
    for (const f of active) {
      const capped = truncateHeadTail(f.text, budgets.get(f.key) ?? 0);
      updated[f.key] = capped.text;
      truncatedChars += capped.omitted;
    }
    return JSON.stringify({ ...updated, truncatedChars });
  } catch {
    return rawJson.length <= maxChars ? rawJson : `${rawJson.slice(0, maxChars)}\n…[truncated ${rawJson.length - maxChars} chars]`;
  }
}

/** Formats numbered `read_file` lines with header, range validation, and per-line/cumulative caps. */
export function formatBoundedReadFile(
  lines: string[], start: number, end: number, totalLines?: number, maxLineChars = 500, maxTotalChars = 20_000,
): string {
  if (lines.length === 0) return '(empty file)';
  if (start > lines.length) return `(startLine ${start} exceeds file length of ${lines.length} lines)`;
  const safeStart = Math.max(1, start);
  const clampedEnd = Math.min(end, lines.length);
  if (safeStart > clampedEnd) return '(empty file)';
  const totalCount = totalLines ?? lines.length;
  const header = `[Lines ${safeStart}-${clampedEnd} of ${totalCount} total]`;
  const out: string[] = [header];
  let total = header.length + 1;
  for (let idx = safeStart - 1; idx < clampedEnd; idx++) {
    const raw = lines[idx] ?? '';
    const line = raw.length > maxLineChars ? `${raw.slice(0, maxLineChars)}…[line truncated ${raw.length - maxLineChars} chars]` : raw;
    const entry = `${idx + 1}: ${line}`;
    if (total + entry.length > maxTotalChars && out.length > 1) {
      out.push(`…[truncated at line ${idx + 1}/${clampedEnd} (${maxTotalChars} char limit); pass startLine=${idx + 1} to continue]`);
      break;
    }
    out.push(entry);
    total += entry.length + 1;
  }
  return out.join('\n');
}

/** Caps `load_skill` markdown output so giant skill manifests don't bloat multi-step loops. */
export function capSkillBody(markdown: string, maxChars = 24_000, skillPath?: string): string {
  if (markdown.length <= maxChars) return markdown;
  const omitted = markdown.length - maxChars;
  const hint = skillPath
    ? `; call read_file("${skillPath}") if you need the remaining sections`
    : '';
  return `${markdown.slice(0, maxChars).trimEnd()}\n\n…[skill truncated ${omitted} chars for token budget${hint}]`;
}

/** Builds a filtered, description-capped JSON payload for `list_capabilities`. */
export function buildCompactCapabilitiesJson(params: {
  mode: 'project' | 'quick_chat'; tools: string[];
  skills: Array<{ name: string; description: string; source: string }>;
  mcpServers: Array<{ serverId: string; transport: string; pinnedTools: string[] }>;
  query?: string; limit?: number;
}): string {
  const q = params.query?.trim().toLowerCase() ?? '';
  const lim = Math.min(100, Math.max(1, Number(params.limit ?? 25) || 25));
  const filtered = q
    ? params.skills.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
    : params.skills;
  const skills = filtered.slice(0, lim).map((s) => ({
    name: s.name, source: s.source,
    description: s.description.length > 120 ? `${s.description.slice(0, 117)}...` : s.description,
  }));
  return JSON.stringify({
    mode: params.mode, tools: params.tools,
    totalSkills: filtered.length, omittedSkills: Math.max(0, filtered.length - skills.length),
    skills, mcpServers: params.mcpServers,
  });
}

function capMemoryNodes(nodes: unknown[], maxChars = 600): unknown[] {
  return nodes.slice(0, 10).map((n) => {
    if (!n || typeof n !== 'object') return n;
    const rec = n as Record<string, unknown>;
    const summary = typeof rec.summary === 'string' && rec.summary.length > maxChars ? `${rec.summary.slice(0, maxChars)}…` : rec.summary;
    const content = typeof rec.content === 'string' && rec.content.length > maxChars ? `${rec.content.slice(0, maxChars)}…` : rec.content;
    return { ...rec, ...(summary !== undefined ? { summary } : {}), ...(content !== undefined ? { content } : {}) };
  });
}

/** Deduplicates `search_memory` output when `projectSummary` already covers an empty-query browse. */
export function buildBoundedMemoryJson(params: {
  projectInitialized: boolean; globalAvailable: boolean; hasQuery: boolean;
  projectSummary: Array<Record<string, unknown>>; projectNodes: unknown[]; globalNodes: unknown[]; deadEnds: unknown[];
}): string {
  const projectNodes = !params.hasQuery && params.projectSummary.length > 0 ? [] : capMemoryNodes(params.projectNodes);
  return JSON.stringify({
    projectInitialized: params.projectInitialized, globalAvailable: params.globalAvailable,
    projectSummary: params.projectSummary, projectNodes,
    globalNodes: capMemoryNodes(params.globalNodes), deadEnds: params.deadEnds.slice(0, 10),
  });
}
