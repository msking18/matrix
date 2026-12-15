/**
 * @fileoverview Workspace & global Markdown rules CRUD manager with strict slug validation,
 * root containment guards, and read-only protection for plugin and legacy root rule files.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { ScannedRuleItem } from './customizations-scanner.ts';

/** Configuration overrides for {@link RulesManagerService}. */
export interface RulesManagerOptions {
  homeDir?: string;
  rulesGlobalDir?: string;
}

const SLUG_RE = /^[a-z0-9-]+$/;

function safeRealpath(target: string): string {
  const abs = resolve(target);
  try { return (realpathSync.native ?? realpathSync)(abs); } catch { return abs; }
}

function normPath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isWithinRoot(rootDir: string, candidate: string): boolean {
  const a = normPath(rootDir);
  const b = normPath(candidate);
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  return b.startsWith(prefix);
}

function validateSlug(slug: string): string {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid rule slug "${String(slug)}": must match /^[a-z0-9-]+$/.`);
  }
  return slug;
}

const countLines = (raw: string) => (raw.length === 0 ? 0 : raw.replace(/\r?\n$/, '').split(/\r?\n/).length);
const makePreview = (raw: string) => { const s = raw.replace(/\s+/g, ' ').trim(); return s.length <= 220 ? s : `${s.slice(0, 217)}...`; };

/** Manages creation, deletion, and safe reading of `.md` rule files across known roots. */
export class RulesManagerService {
  private workspaceDir: string;
  private readonly homeDir: string;
  private readonly rulesGlobalDir: string;

  constructor(workspaceDir: string, options?: RulesManagerOptions) {
    this.workspaceDir = workspaceDir?.trim() ? resolve(workspaceDir) : '';
    this.homeDir = resolve(options?.homeDir?.trim() || homedir());
    this.rulesGlobalDir = resolve(
      options?.rulesGlobalDir?.trim() || process.env.MATRIX_RULES_GLOBAL_DIR?.trim() || join(this.homeDir, '.matrix', 'rules'),
    );
  }

  /** Updates the active workspace directory when switching projects. */
  setWorkspaceDir(dir: string): void { this.workspaceDir = dir?.trim() ? resolve(dir) : ''; }

  /** Returns the resolved global rules directory path. */
  getRulesGlobalDir(): string { return this.rulesGlobalDir; }

  private scopeRoot(scope: 'workspace' | 'global'): string {
    if (scope !== 'workspace' && scope !== 'global') throw new Error(`Invalid rule scope "${String(scope)}".`);
    if (scope === 'workspace' && !this.workspaceDir) throw new Error('No active project workspace is open');
    return resolve(scope === 'workspace' ? join(this.workspaceDir, '.matrix', 'rules') : this.rulesGlobalDir);
  }

  /** Creates or updates a `<slug>.md` rule file in the workspace or global rules root. */
  upsertRule(input: { scope: 'workspace' | 'global'; slug: string; content: string }): ScannedRuleItem {
    const slug = validateSlug(input?.slug);
    const root = this.scopeRoot(input?.scope);
    const normalized = (typeof input?.content === 'string' ? input.content : '').replace(/\r\n/g, '\n').trim();
    if (!normalized) throw new Error('Rule content is required.');

    const rulePath = resolve(root, `${slug}.md`);
    if (!isWithinRoot(root, rulePath)) throw new Error('Rule path escapes target rule root directory.');

    mkdirSync(root, { recursive: true });
    writeFileSync(rulePath, `${normalized}\n`, 'utf8');
    return {
      scope: input.scope === 'global' ? 'USER_GLOBAL' : 'WORKSPACE',
      sourceName: `rules/${slug}.md`,
      slug,
      editable: true,
      path: rulePath,
      preview: makePreview(normalized),
      lineCount: countLines(normalized),
      content: normalized.slice(0, 24576),
    };
  }

  /** Deletes a workspace or global `<slug>.md` rule file by validated slug. */
  deleteRule(input: { scope: 'workspace' | 'global'; slug: string }): { deleted: boolean; rulePath: string } {
    const slug = validateSlug(input?.slug);
    const root = this.scopeRoot(input?.scope);
    const rulePath = resolve(root, `${slug}.md`);
    if (!isWithinRoot(root, rulePath)) throw new Error('Rule path escapes target rule root directory.');
    if (!existsSync(rulePath)) return { deleted: false, rulePath };
    unlinkSync(rulePath);
    return { deleted: true, rulePath };
  }

  /** Reads a `.md` rule file inside known rule roots, marking plugin/legacy root files read-only. */
  readRule(input: { rulePath: string }): { scope: string; sourceName: string; slug?: string; path: string; content: string; editable: boolean } {
    const rawPath = typeof input?.rulePath === 'string' ? input.rulePath.trim() : '';
    if (!rawPath) throw new Error('rulePath is required.');
    const resolved = resolve(rawPath);
    if (!resolved.toLowerCase().endsWith('.md')) throw new Error('Access denied: rulePath must point to a .md rule file.');

    const realTarget = safeRealpath(resolved);
    const pluginsDir = join(this.homeDir, '.gemini', 'config', 'plugins');
    const dirRoots: Array<{ root: string; scope: string; editable: boolean; prefixRules: boolean }> = [
      ...(this.workspaceDir ? [{ root: join(this.workspaceDir, '.matrix', 'rules'), scope: 'WORKSPACE', editable: true, prefixRules: true }] : []),
      { root: this.rulesGlobalDir, scope: 'USER_GLOBAL', editable: true, prefixRules: true },
      { root: pluginsDir, scope: 'PLUGIN', editable: false, prefixRules: false },
    ];
    const exactFiles: Array<{ file: string; scope: string; editable?: boolean }> = [
      { file: join(dirname(this.rulesGlobalDir), 'MATRIX.md'), scope: 'USER_GLOBAL', editable: true },
      ...(this.workspaceDir ? [
        { file: join(this.workspaceDir, 'AGENTS.md'), scope: 'WORKSPACE' },
        { file: join(this.workspaceDir, 'PROJECT_TRACKER.md'), scope: 'WORKSPACE' },
      ] : []),
    ];

    const dirMatch = dirRoots.find((r) => isWithinRoot(r.root, resolved) && isWithinRoot(safeRealpath(r.root), realTarget));
    const fileMatch = exactFiles.find((f) => normPath(f.file) === normPath(resolved) && normPath(safeRealpath(f.file)) === normPath(realTarget));
    if (!dirMatch && !fileMatch) throw new Error('Access denied: rulePath is outside known rule root directories.');
    if (!existsSync(resolved)) throw new Error(`Rule file not found: "${resolved}".`);

    const content = readFileSync(resolved, 'utf8');
    const fileName = basename(resolved);
    if (dirMatch) {
      const slug = dirMatch.prefixRules ? fileName.replace(/\.md$/i, '') : undefined;
      const sourceName = dirMatch.prefixRules
        ? `rules/${fileName}`
        : relative(pluginsDir, resolved).replace(/\\/g, '/').replace(/^([^/]+)\/rules\//, '$1/');
      return { scope: dirMatch.scope, sourceName, ...(slug ? { slug } : {}), path: resolved, content, editable: dirMatch.editable };
    }
    return { scope: fileMatch!.scope, sourceName: fileName, path: resolved, content, editable: Boolean(fileMatch!.editable) };
  }
}
