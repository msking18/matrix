/**
 * @fileoverview Workspace & global `SKILL.md` CRUD manager with strict slug validation,
 * root containment guards, YAML frontmatter verification, and read-only plugin protection.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { parseSkillFrontmatter, SkillRegistry } from '../../../../../packages/matrix-core/src/index.ts';
import type { SkillReadResult, SkillUpsertInput } from '../../ipc/harness-contracts.ts';
import type { ScannedSkillItem } from './customizations-scanner.ts';

/** Configuration overrides for {@link SkillsManagerService}. */
export interface SkillsManagerOptions {
  homeDir?: string;
  skillsGlobalDir?: string;
}

const SLUG_RE = /^[a-z0-9-]+$/;

function safeRealpath(target: string): string {
  const abs = resolve(target);
  try { return (realpathSync.native ?? realpathSync)(abs); } catch { return abs; }
}

function isWithinRoot(rootDir: string, candidate: string): boolean {
  const normRoot = resolve(rootDir);
  const normCand = resolve(candidate);
  const a = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const b = process.platform === 'win32' ? normCand.toLowerCase() : normCand;
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  return b.startsWith(prefix);
}

function validateSlug(slug: string): string {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid skill slug "${String(slug)}": must match /^[a-z0-9-]+$/.`);
  }
  return slug;
}

/** Manages creation, deletion, and safe reading of `SKILL.md` manifests across known roots. */
export class SkillsManagerService {
  private workspaceDir: string;
  private readonly homeDir: string;
  private readonly skillsGlobalDir: string;

  constructor(workspaceDir: string, options?: SkillsManagerOptions) {
    this.workspaceDir = workspaceDir?.trim() ? resolve(workspaceDir) : '';
    this.homeDir = resolve(options?.homeDir?.trim() || homedir());
    this.skillsGlobalDir = resolve(
      options?.skillsGlobalDir?.trim() || process.env.MATRIX_SKILLS_GLOBAL_DIR?.trim() || join(this.homeDir, '.matrix', 'skills'),
    );
  }

  /** Updates the active workspace directory when switching projects. */
  setWorkspaceDir(dir: string): void { this.workspaceDir = dir?.trim() ? resolve(dir) : ''; }

  /** Returns the resolved global skills directory path. */
  getSkillsGlobalDir(): string { return this.skillsGlobalDir; }

  private scopeRoot(scope: 'workspace' | 'global'): string {
    if (scope !== 'workspace' && scope !== 'global') throw new Error(`Invalid skill scope "${String(scope)}".`);
    if (scope === 'workspace' && !this.workspaceDir) throw new Error('No active project workspace is open');
    return resolve(scope === 'workspace' ? join(this.workspaceDir, '.matrix', 'skills') : this.skillsGlobalDir);
  }

  /** Creates or updates a `SKILL.md` file in workspace or global skills root with YAML validation. */
  upsertSkill(input: SkillUpsertInput): ScannedSkillItem {
    const slug = validateSlug(input?.slug);
    const root = this.scopeRoot(input?.scope);
    const description = typeof input?.description === 'string' ? input.description.trim() : '';
    if (!description) throw new Error('Skill description is required.');
    const safeName = ((typeof input?.name === 'string' ? input.name.trim() : '') || slug).replace(/[\r\n]+/g, ' ').trim();
    const body = (typeof input?.body === 'string' ? input.body : '').replace(/\r\n/g, '\n').trim();
    const markdown = `---\nname: ${safeName}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;

    const skillDir = resolve(root, slug);
    const skillPath = resolve(skillDir, 'SKILL.md');
    if (!isWithinRoot(root, skillDir) || !isWithinRoot(root, skillPath)) {
      throw new Error('Skill path escapes target skill root directory.');
    }

    const entry = parseSkillFrontmatter(markdown, skillPath);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(skillPath, markdown, 'utf8');
    return { name: entry.name, description: entry.description, skillPath, source: input.scope };
  }

  /** Deletes a workspace or global skill directory by validated slug. */
  deleteSkill(input: { scope: 'workspace' | 'global'; slug: string }): { deleted: boolean; skillPath: string } {
    const slug = validateSlug(input?.slug);
    const root = this.scopeRoot(input?.scope);
    const skillDir = resolve(root, slug);
    const skillPath = resolve(skillDir, 'SKILL.md');
    if (!isWithinRoot(root, skillDir) || !isWithinRoot(root, skillPath)) {
      throw new Error('Skill path escapes target skill root directory.');
    }
    if (!existsSync(skillDir)) return { deleted: false, skillPath };
    rmSync(skillDir, { recursive: true, force: true });
    return { deleted: true, skillPath };
  }

  /** Reads and parses a `SKILL.md` inside known roots, marking plugin/builtin skills read-only. */
  readSkill(input: { skillPath: string }): SkillReadResult {
    const rawPath = typeof input?.skillPath === 'string' ? input.skillPath.trim() : '';
    if (!rawPath) throw new Error('skillPath is required.');
    const resolved = resolve(rawPath);
    if (basename(resolved) !== 'SKILL.md') throw new Error('Access denied: skillPath must point to a SKILL.md manifest.');

    const roots: Array<{ root: string; source: ScannedSkillItem['source']; editable: boolean }> = [
      ...(this.workspaceDir ? [{ root: join(this.workspaceDir, '.matrix', 'skills'), source: 'workspace' as const, editable: true }] : []),
      ...(this.workspaceDir ? [{ root: join(this.workspaceDir, '.matrix', 'plugins'), source: 'plugin' as const, editable: false }] : []),
      { root: this.skillsGlobalDir, source: 'global', editable: true },
      { root: join(this.homeDir, '.matrix', 'plugins'), source: 'plugin', editable: false },
      { root: join(this.homeDir, '.gemini', 'config', 'skills'), source: 'global', editable: false },
      { root: join(this.homeDir, '.gemini', 'config', 'plugins'), source: 'plugin', editable: false },
      { root: join(this.homeDir, '.matrix', 'builtin-skills'), source: 'builtin', editable: false },
    ];
    const realTarget = safeRealpath(resolved);
    const matched = roots.find((r) => isWithinRoot(r.root, resolved) && isWithinRoot(safeRealpath(r.root), realTarget));
    if (!matched) throw new Error('Access denied: skillPath is outside known skill root directories.');
    if (!existsSync(resolved)) throw new Error(`Skill manifest not found: "${resolved}".`);

    const reg = new SkillRegistry();
    const entry = reg.registerFromMarkdown(resolved, readFileSync(resolved, 'utf8'));
    const hydrated = reg.activateSkill(entry.name);
    return {
      name: entry.name, description: entry.description, body: hydrated.bodyMarkdown,
      skillPath: resolved, source: matched.source, editable: matched.editable,
    };
  }
}
