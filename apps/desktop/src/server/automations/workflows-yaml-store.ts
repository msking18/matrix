/**
 * @fileoverview YAML persistence for global (`~/.matrix/{macros,automations}/*.yaml`)
 * and workspace (`<ws>/.matrix/{macros,automations}/*.yaml`) workflows, plus legacy
 * `automations.json` -> `.bak` auto-migration.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WorkflowDefinition } from '../../../../../packages/shared-types/src/index.ts';
import { parseWorkflowYaml, serializeWorkflowYaml } from './yaml-lite.helper.ts';

interface LegacyAutomationEntry {
  id: string;
  title: string;
  kind: 'SUB_AGENT' | 'MACRO';
  description?: string;
  commandOrPrompt: string;
  role?: 'planner' | 'coder' | 'reviewer';
  provider?: string;
  modelId?: string;
  createdAt?: string;
}

/** Manages YAML-backed workflows across global and workspace directories. */
export class WorkflowsYamlStore {
  private readonly globalRoot: string;
  private workspaceDir: string;

  constructor(opts: { homeDir?: string; globalRoot?: string; workspaceDir?: string } = {}) {
    this.globalRoot = resolve(opts.globalRoot ?? join(opts.homeDir ?? homedir(), '.matrix'));
    this.workspaceDir = opts.workspaceDir ? resolve(opts.workspaceDir) : '';
  }

  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir ? resolve(dir) : '';
  }

  private dirFor(scope: 'global' | 'workspace', kind: 'macro' | 'automation'): string {
    const base = scope === 'global' ? this.globalRoot : join(this.workspaceDir, '.matrix');
    return join(base, kind === 'macro' ? 'macros' : 'automations');
  }

  /** Migrates legacy `<ws>/.matrix/automations.json` to YAML files and archives `.json.bak`. */
  migrateLegacyJsonIfPresent(): number {
    if (!this.workspaceDir) return 0;
    const legacyPath = join(this.workspaceDir, '.matrix', 'automations.json');
    if (!existsSync(legacyPath)) return 0;

    let count = 0;
    try {
      const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as LegacyAutomationEntry[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const isMacro = item.kind === 'MACRO';
          const now = new Date().toISOString();
          const wf: WorkflowDefinition = {
            id: item.id,
            name: item.title,
            kind: isMacro ? 'macro' : 'automation',
            scope: 'workspace',
            description: item.description ?? '',
            isolation: isMacro ? 'shared' : 'read-only',
            maxBudgetUsd: isMacro ? 0 : 0.5,
            maxSteps: 5,
            createdAt: item.createdAt ?? now,
            updatedAt: now,
            steps: [
              isMacro
                ? { id: 'step-1', kind: 'shell', command: item.commandOrPrompt, when: 'always' }
                : { id: 'step-1', kind: 'subagent', prompt: item.commandOrPrompt, role: item.role ?? 'coder', provider: item.provider as never, modelId: item.modelId, when: 'always' },
            ],
          };
          this.saveWorkflow(wf);
          count += 1;
        }
      }
      renameSync(legacyPath, `${legacyPath}.bak`);
    } catch { /* ignore malformed legacy file */ }
    return count;
  }

  /** Saves a workflow definition to its scoped YAML file. */
  saveWorkflow(wf: WorkflowDefinition): WorkflowDefinition {
    if (wf.scope === 'workspace' && !this.workspaceDir) {
      throw new Error('Cannot save workspace workflow without active workspaceDir');
    }
    const dir = this.dirFor(wf.scope, wf.kind);
    mkdirSync(dir, { recursive: true });
    const safeFile = wf.id.replace(/[^a-zA-Z0-9._-]+/g, '-');
    writeFileSync(join(dir, `${safeFile}.yaml`), serializeWorkflowYaml(wf), 'utf8');
    return wf;
  }

  /** Lists all workflows from workspace (and optional global) YAML directories. */
  listWorkflows(includeGlobal = true): WorkflowDefinition[] {
    this.migrateLegacyJsonIfPresent();
    const out: WorkflowDefinition[] = [];
    const scan = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile() || (!f.name.endsWith('.yaml') && !f.name.endsWith('.yml'))) continue;
        try { out.push(parseWorkflowYaml(readFileSync(join(dir, f.name), 'utf8'))); } catch { /* ignore */ }
      }
    };
    if (this.workspaceDir) {
      scan(this.dirFor('workspace', 'macro'));
      scan(this.dirFor('workspace', 'automation'));
    }
    if (includeGlobal) {
      scan(this.dirFor('global', 'macro'));
      scan(this.dirFor('global', 'automation'));
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getWorkflow(id: string): WorkflowDefinition | null {
    const slug = id.trim().toLowerCase();
    const norm = (s: string) => s.toLowerCase().replace(/^(?:tpl|auto)-/, '').replace(/^start-/, '').replace(/[^a-z0-9]+/g, '-');
    const target = norm(slug);
    return this.listWorkflows(true).find(
      (w) => w.id.toLowerCase() === slug || w.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') === slug || norm(w.id) === target,
    ) ?? null;
  }

  deleteWorkflow(id: string): boolean {
    const wf = this.getWorkflow(id);
    if (!wf) return false;
    const dir = this.dirFor(wf.scope, wf.kind);
    const safeFile = wf.id.replace(/[^a-zA-Z0-9._-]+/g, '-');
    const target = join(dir, `${safeFile}.yaml`);
    if (!existsSync(target)) return false;
    rmSync(target, { force: true });
    return true;
  }
}
