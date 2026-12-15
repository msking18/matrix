/**
 * @fileoverview Scans workspace/global/plugin skills, hierarchical rules,
 * SHA-256 pinned MCP server catalogs, and `.ag-memory-mcp` dual-scope memory state.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { listAllProjectMemories, searchDualScopeMemory } from '../../../../../packages/memory-bridge/src/index.ts';
import { HierarchicalRuleEngine, parseSkillFrontmatter, type RuleScope } from '../../../../../packages/matrix-core/src/index.ts';
import type { DualScopeMemoryResult, DualScopeMemorySearchInput } from '../../ipc/harness-contracts.ts';
import { McpRegistryService, type McpServerCatalogItem } from './mcp-registry-service.ts';
import { syncBuiltinMatrixSkills } from './matrix-skills-sync.helper.ts';
import { parseRuleFrontmatter, type RuleFrontmatter } from './rule-frontmatter.helper.ts';
import type { PluginManagerService } from '../plugins/plugin-manager-service.ts';
import { makeRuleKey, makeSkillKey, type WorkspaceSettings } from '../workspace/workspace-settings-store.ts';

export type { McpServerCatalogItem };
/** Discovered skill entry extracted from `SKILL.md` YAML frontmatter. */
export interface ScannedSkillItem { name: string; description: string; skillPath: string; source: 'global' | 'plugin' | 'builtin' | 'workspace'; enabled?: boolean; }
/** Discovered hierarchical rule file ordered by `HierarchicalRuleEngine`. */
export interface ScannedRuleItem { scope: RuleScope; sourceName: string; path: string; preview: string; lineCount: number; content?: string; body?: string; frontmatter?: RuleFrontmatter; editable?: boolean; slug?: string; enabled?: boolean; }
/** Architectural memory node displayed in the Customizations Memory Inspector. */
export interface MemoryNodeView { id: string; slug?: string; category: string; title: string; summary: string; tags: string[]; files: string[]; updatedAt: string; }
/** Anti-loop dead-end record inspectable and reopenable from the control plane. */
export interface DeadEndView { id: string; errorPattern: string; attemptedSolution: string; rootCause: string; files: string[]; kind: string; status: 'ACTIVE' | 'REOPENED'; createdAt: string; }
/** Full customization catalog snapshot served to the Matrix UI. */
export interface CustomizationsCatalogPayload {
  skills: ScannedSkillItem[]; rules: ScannedRuleItem[]; mcpServers: McpServerCatalogItem[];
  memory: { initialized: boolean; architectureNodes: MemoryNodeView[]; recentSessions: Array<{ id: string; title: string; summary: string; createdAt: string }>; deadEnds: DeadEndView[] };
}
/** Configuration overrides for {@link CustomizationsScanner}. */
export interface CustomizationsScannerOptions {
  homeDir?: string; mcpRegistry?: McpRegistryService; skillsGlobalDir?: string; rulesGlobalDir?: string; agMemoryDataDir?: string; seedDemo?: boolean;
  getWorkspaceSettings?: () => WorkspaceSettings | null; getMemoryBackend?: () => 'builtin' | 'mcp' | 'none'; pluginManager?: PluginManagerService;
}

const MAX_SKILLS = 250;

const FALLBACK_ADRS: MemoryNodeView[] = [
  { id: 'adr-d10-vault', slug: 'adr-d10-vault', category: 'architecture', title: 'ADR D10: Zero-Trust Key Vault & DLP', summary: 'AES-256-GCM write-only enclave with egress DLP secret scrubbing and loopback-only IPC.', tags: ['adr', 'security', 'vault'], files: ['packages/security-vault/src/vault-enclave.ts'], updatedAt: '2026-11-18T10:00:00Z' },
  { id: 'adr-d11-sandbox', slug: 'adr-d11-sandbox', category: 'architecture', title: 'ADR D11: 4-Tier OS Sandbox & Checkpoints', summary: 'Fail-closed AST shell classifier with pre-turn workspace snapshots and OS kernel isolation.', tags: ['adr', 'sandbox'], files: ['packages/sandbox/src/sandbox-executor.ts'], updatedAt: '2026-11-18T10:00:00Z' },
  { id: 'adr-d12-swarm', slug: 'adr-d12-swarm', category: 'architecture', title: 'ADR D12: Swarm Isolation & MCP Pinning', summary: 'Worktree-isolated parallel branches, Cognitive Handoff compaction, and SHA-256 MCP tool pins.', tags: ['adr', 'swarm', 'mcp'], files: ['packages/matrix-core/src/mcp-host.ts'], updatedAt: '2026-11-18T10:00:00Z' },
];

const SEEDED_DEAD_ENDS: DeadEndView[] = [
  { id: 'de-sync-keyring', errorPattern: 'Sync Keyring Dead-End', attemptedSolution: 'Synchronous OS keychain read inside Electron preload bridge', rootCause: 'Blocked main/renderer IPC and violated ADR D10 write-only vault boundary.', files: ['apps/desktop/src/preload/preload-bridge.ts'], kind: 'architectural', status: 'ACTIVE', createdAt: '2026-11-18T11:00:00Z' },
];

const safeReadDir = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const countLines = (raw: string) => (raw.length === 0 ? 0 : raw.replace(/\r?\n$/, '').split(/\r?\n/).length);
const makePreview = (raw: string) => { const s = raw.replace(/\s+/g, ' ').trim(); return s.length <= 220 ? s : `${s.slice(0, 217)}...`; };

/** Scans skills, rules, SHA-256 pinned MCP tools, and `.ag-memory-mcp` architectural memory. */
export class CustomizationsScanner {
  private workspaceDir: string;
  private readonly homeDir: string;
  private readonly skillsGlobalDir: string;
  private readonly rulesGlobalDir: string;
  private readonly agMemoryDataDir?: string;
  private readonly seedDemo: boolean;
  private readonly mcpRegistry: McpRegistryService;
  private readonly getWorkspaceSettings?: () => WorkspaceSettings | null;
  private readonly getMemoryBackend?: () => 'builtin' | 'mcp' | 'none';
  private readonly pluginManager?: PluginManagerService;
  private readonly deadEndOverrides = new Map<string, DeadEndView>();
  private readonly lastDeadEnds = new Map<string, DeadEndView>();

  /** Creates a scanner bound to `workspaceDir` and optional `homeDir` or options bag. */
  constructor(workspaceDir: string, options?: string | CustomizationsScannerOptions) {
    const opts: CustomizationsScannerOptions = typeof options === 'string' ? { homeDir: options } : (options ?? {});
    this.workspaceDir = workspaceDir;
    this.homeDir = opts.homeDir ?? homedir();
    this.skillsGlobalDir = resolve(opts.skillsGlobalDir?.trim() || process.env.MATRIX_SKILLS_GLOBAL_DIR?.trim() || join(this.homeDir, '.matrix', 'skills'));
    this.rulesGlobalDir = resolve(opts.rulesGlobalDir?.trim() || process.env.MATRIX_RULES_GLOBAL_DIR?.trim() || join(this.homeDir, '.matrix', 'rules'));
    this.agMemoryDataDir = opts.agMemoryDataDir;
    this.seedDemo = Boolean(opts.seedDemo);
    this.getWorkspaceSettings = opts.getWorkspaceSettings;
    this.getMemoryBackend = opts.getMemoryBackend;
    this.pluginManager = opts.pluginManager;
    this.mcpRegistry = opts.mcpRegistry ?? new McpRegistryService(workspaceDir, { homeDir: this.homeDir });
  }

  /** Returns the configured `.ag-memory-mcp` data directory override if any. */
  getAgMemoryDataDir(): string | undefined { return this.agMemoryDataDir; }

  /** Updates the active workspace directory and clears workspace-scoped overrides. */
  setWorkspaceDir(dir: string): void {
    if (dir !== this.workspaceDir) {
      this.workspaceDir = dir;
      this.deadEndOverrides.clear();
      this.lastDeadEnds.clear();
      this.mcpRegistry.setWorkspaceDir(dir);
    }
  }

  /** Discovers `SKILL.md` manifests across global, plugin, builtin, and workspace roots. */
  scanSkills(): ScannedSkillItem[] {
    const items: ScannedSkillItem[] = [];
    const seen = new Set<string>();
    const loadSkill = (skillPath: string, source: ScannedSkillItem['source']): void => {
      if (!existsSync(skillPath)) return;
      try {
        const entry = parseSkillFrontmatter(readFileSync(skillPath, 'utf8'), skillPath);
        const key = `${entry.name}\0${source}`;
        if (!seen.has(key)) { seen.add(key); items.push({ name: entry.name, description: entry.description, skillPath, source }); }
      } catch { /* Ignore malformed SKILL.md manifests. */ }
    };
    const scanRoot = (root: string, source: ScannedSkillItem['source']): void => {
      if (source === 'plugin') loadSkill(join(root, 'SKILL.md'), source);
      for (const entry of safeReadDir(root)) if (!entry.isFile()) loadSkill(join(root, entry.name, 'SKILL.md'), source);
    };
    scanRoot(this.skillsGlobalDir, 'global');
    scanRoot(join(this.homeDir, '.gemini', 'config', 'skills'), 'global');
    for (const s of this.pluginManager?.collectTier1Contributions(this.workspaceDir).skills ?? []) loadSkill(s.path, 'plugin');
    const matrixBuiltinSkillsDir = join(this.homeDir, '.matrix', 'builtin-skills');
    syncBuiltinMatrixSkills(matrixBuiltinSkillsDir);
    scanRoot(matrixBuiltinSkillsDir, 'builtin');
    if (this.workspaceDir) scanRoot(join(this.workspaceDir, '.matrix', 'skills'), 'workspace');
    const dis = new Set(this.getWorkspaceSettings?.()?.disabledSkills ?? []);
    return items.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source)).slice(0, MAX_SKILLS).map((s) => ({ ...s, enabled: !dis.has(makeSkillKey(s.source, s.name)) }));
  }

  /** Scans global, plugin, and workspace rule Markdown files ordered by `HierarchicalRuleEngine`. */
  scanRules(): ScannedRuleItem[] {
    const engine = new HierarchicalRuleEngine();
    const meta = new Map<string, ScannedRuleItem>();
    const addRule = (scope: RuleScope, sourceName: string, filePath: string, editable = false, slug?: string): void => {
      if (!existsSync(filePath)) return;
      try {
        const content = readFileSync(filePath, 'utf8');
        const parsed = parseRuleFrontmatter(content);
        engine.addLayer({ scope, sourceName, content });
        meta.set(`${scope}\0${sourceName}`, { scope, sourceName, path: filePath, preview: makePreview(parsed.body || content), lineCount: countLines(content), content: content.slice(0, 24576), body: parsed.body.slice(0, 24576), frontmatter: parsed.frontmatter, editable, ...(slug ? { slug } : {}) });
      } catch { /* Ignore unreadable rule files. */ }
    };
    const scanRuleDir = (dir: string, scope: RuleScope): void => {
      for (const f of safeReadDir(dir)) if (!f.isDirectory() && f.name.toLowerCase().endsWith('.md')) addRule(scope, `rules/${f.name}`, join(dir, f.name), true, f.name.replace(/\.md$/i, ''));
    };
    const matrixGlobalPath = join(dirname(this.rulesGlobalDir), 'MATRIX.md');
    addRule('USER_GLOBAL', 'MATRIX.md', matrixGlobalPath, true);
    scanRuleDir(this.rulesGlobalDir, 'USER_GLOBAL');
    for (const r of this.pluginManager?.collectTier1Contributions(this.workspaceDir).rules ?? []) addRule('PLUGIN', r.sourceName, r.path, false);
    if (this.workspaceDir) {
      for (const file of ['AGENTS.md', 'PROJECT_TRACKER.md']) addRule('WORKSPACE', file, join(this.workspaceDir, file), false);
      scanRuleDir(join(this.workspaceDir, '.matrix', 'rules'), 'WORKSPACE');
    }
    const dis = new Set(this.getWorkspaceSettings?.()?.disabledRules ?? []);
    return engine.getOrderedLayers().map((layer) => { const r = meta.get(`${layer.scope}\0${layer.sourceName}`)!; return { ...r, enabled: !dis.has(makeRuleKey(r.scope, r.sourceName)) }; });
  }

  /** Returns merged builtin/host/global/workspace MCP servers with SHA-256 pins & workspace settings. */
  buildMcpCatalog(): McpServerCatalogItem[] { const ws = this.getWorkspaceSettings?.(); return this.mcpRegistry.listCatalog(ws ?? undefined); }

  /** Hydrates `.ag-memory-mcp` stores alongside fallback ADRs and dead-end records. */
  readMemoryAndDeadEnds(): CustomizationsCatalogPayload['memory'] {
    if ((this.getMemoryBackend?.() ?? 'builtin') !== 'builtin') {
      return { initialized: false, architectureNodes: [], recentSessions: [], deadEnds: [] };
    }
    if (!this.workspaceDir) return { initialized: false, architectureNodes: [], recentSessions: [], deadEnds: [] };
    const res = listAllProjectMemories(this.workspaceDir, { dataRoot: this.agMemoryDataDir }), initialized = res.initialized;
    const architectureNodes: MemoryNodeView[] = res.nodes.filter((n) => n.category !== 'session').map((n) => ({ ...n, tags: [...n.tags], files: [...n.files] }));
    const recentSessions = res.nodes.filter((n) => n.category === 'session').slice(0, 5).map((n) => ({ id: n.id, title: n.title, summary: n.summary, createdAt: n.updatedAt }));
    if (!initialized && this.seedDemo) {
      const knownIds = new Set(architectureNodes.flatMap((n) => (n.slug ? [n.id, n.slug] : [n.id])));
      for (const adr of FALLBACK_ADRS) if (!knownIds.has(adr.id)) architectureNodes.push({ ...adr, tags: [...adr.tags], files: [...adr.files] });
    }
    const baseDeadEnds: DeadEndView[] = res.deadEnds.length > 0
      ? res.deadEnds.map((d) => ({ id: d.id, errorPattern: d.errorPattern, attemptedSolution: d.attemptedSolution, rootCause: d.rootCause, files: [...d.files], kind: d.kind, status: d.status, createdAt: d.createdAt }))
      : (!initialized && this.seedDemo ? SEEDED_DEAD_ENDS.map((d) => ({ ...d, files: [...d.files] })) : []);
    const deadEnds = baseDeadEnds.map((de) => { const m = this.deadEndOverrides.get(de.id) ?? de; this.lastDeadEnds.set(m.id, m); return { ...m, files: [...m.files] }; });
    return { initialized, architectureNodes, recentSessions, deadEnds };
  }

  /** Searches across both project `.ag-memory-mcp` and global `global.db` knowledge stores. */
  searchAllMemory(input?: DualScopeMemorySearchInput): DualScopeMemoryResult {
    if ((this.getMemoryBackend?.() ?? 'builtin') !== 'builtin') {
      return { projectInitialized: false, globalAvailable: false, projectNodes: [], globalNodes: [], deadEnds: [] };
    }
    const res = searchDualScopeMemory(this.workspaceDir, {
      dataRoot: this.agMemoryDataDir, scope: !this.workspaceDir ? 'global' : input?.scope, category: input?.category, query: input?.query, limit: input?.limit,
    });
    return {
      projectInitialized: this.workspaceDir ? res.projectInitialized : false, globalAvailable: res.globalAvailable,
      projectNodes: this.workspaceDir ? res.projectNodes.map((n) => ({ ...n })) : [], globalNodes: res.globalNodes,
      deadEnds: this.workspaceDir ? res.deadEnds.map((d) => ({ ...d })) : [],
    };
  }

  /** Marks a dead-end record as `'REOPENED'` with `reason` appended and returns it. */
  reopenDeadEnd(deadEndId: string, reason: string): DeadEndView | null {
    if (this.lastDeadEnds.size === 0) this.readMemoryAndDeadEnds();
    const current = this.deadEndOverrides.get(deadEndId) ?? this.lastDeadEnds.get(deadEndId);
    if (!current) return null;
    const trimmed = reason.trim();
    const updated: DeadEndView = { ...current, files: [...current.files], status: 'REOPENED', rootCause: trimmed ? `${current.rootCause} [Reopened: ${trimmed}]` : current.rootCause };
    this.deadEndOverrides.set(deadEndId, updated);
    this.lastDeadEnds.set(deadEndId, updated);
    return { ...updated, files: [...updated.files] };
  }

  /** Returns the complete customizations catalog for the active workspace. */
  getCatalog(): CustomizationsCatalogPayload {
    return { skills: this.scanSkills(), rules: this.scanRules(), mcpServers: this.buildMcpCatalog(), memory: this.readMemoryAndDeadEnds() };
  }
}
