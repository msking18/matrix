/**
 * @fileoverview Progressive skill frontmatter parsing, compact prefix catalog
 * generation, and lazy on-demand skill activation (`F-07` / `SKILL.md` standard).
 */

import path from 'node:path';

/** Lightweight metadata entry exposed in the static prefix catalog. */
export interface SkillCatalogEntry {
  /** Unique skill identifier declared in YAML frontmatter. */
  name: string;
  /** Concise skill trigger summary declared in YAML frontmatter. */
  description: string;
  /** Path to the `SKILL.md` manifest. */
  skillPath: string;
  /** Parent directory containing the skill and optional resource folders. */
  rootDir: string;
}

/** Fully hydrated skill payload loaded only when activated on demand. */
export interface HydratedSkill {
  /** Catalog metadata for the activated skill. */
  entry: SkillCatalogEntry;
  /** Full Markdown instructions excluding the YAML frontmatter block. */
  bodyMarkdown: string;
  /** Mounted `scripts/`, `references/`, and `resources/` directories. */
  allowedResourceDirs: string[];
}

interface ParsedSkillDocument {
  entry: SkillCatalogEntry;
  bodyMarkdown: string;
}

const RESOURCE_SUBDIRS = ['scripts', 'references', 'resources'] as const;

function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!match) {
    throw new Error('Invalid SKILL.md format: missing YAML frontmatter block.');
  }
  return { frontmatter: match[1] ?? '', body: (match[2] ?? '').trim() };
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSkillDocument(markdown: string, skillPath: string): ParsedSkillDocument {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const fields = new Map<string, string>();
  let currentKey: string | null = null;

  for (const line of frontmatter.split('\n')) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) {
      currentKey = kv[1];
      const val = unquoteYamlValue(kv[2]);
      fields.set(currentKey, /^[|>][+-]?\d*$/.test(val) ? '' : val);
    } else if (currentKey && /^\s+/.test(line)) {
      const prev = fields.get(currentKey) ?? '';
      const next = line.trim();
      fields.set(currentKey, prev ? `${prev} ${next}` : next);
    }
  }

  const name = fields.get('name')?.trim();
  const description = fields.get('description')?.trim();
  if (!name || !description) {
    throw new Error(`Invalid SKILL.md at "${skillPath}": "name" and "description" are required.`);
  }

  return {
    entry: { name, description, skillPath, rootDir: path.dirname(skillPath) },
    bodyMarkdown: body,
  };
}

/**
 * Extracts YAML `name` and `description` frontmatter from a `SKILL.md` document
 * without loading full skill instructions into the prompt prefix.
 */
export function parseSkillFrontmatter(markdown: string, skillPath: string): SkillCatalogEntry {
  return parseSkillDocument(markdown, skillPath).entry;
}

/**
 * Registry that caches compact skill descriptors for static prompt prefixes and
 * mounts full instructions + resource directories lazily upon activation.
 */
export class SkillRegistry {
  private readonly skills = new Map<string, ParsedSkillDocument>();

  /** Registers a skill from its raw `SKILL.md` Markdown content. */
  registerFromMarkdown(skillPath: string, rawMarkdown: string): SkillCatalogEntry {
    const parsed = parseSkillDocument(rawMarkdown, skillPath);
    this.skills.set(parsed.entry.name, parsed);
    return { ...parsed.entry };
  }

  /** Returns all registered catalog entries sorted deterministically by name. */
  listCatalog(): SkillCatalogEntry[] {
    return [...this.skills.values()]
      .map((doc) => ({ ...doc.entry }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Builds a compact deterministic catalog string suitable for static prefix caching. */
  buildCompactCatalogPrompt(): string {
    const entries = this.listCatalog();
    if (entries.length === 0) {
      return '';
    }
    const lines = entries.map((e) => `- ${e.name} (${e.skillPath}): ${e.description}`);
    return `### AVAILABLE SKILLS\n${lines.join('\n')}`;
  }

  /** Lazily hydrates full skill instructions and mounts its allowed resource directories. */
  activateSkill(name: string): HydratedSkill {
    const doc = this.skills.get(name);
    if (!doc) {
      throw new Error(`Unknown skill "${name}".`);
    }
    const allowedResourceDirs = RESOURCE_SUBDIRS.map((dir) => path.join(doc.entry.rootDir, dir));
    return {
      entry: { ...doc.entry },
      bodyMarkdown: doc.bodyMarkdown,
      allowedResourceDirs,
    };
  }
}
