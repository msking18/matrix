/**
 * @fileoverview Active workspace runtime container holding live SQLite, vault enclave,
 * storage repositories, and domain services with clean DB close-before-reopen rebinding.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  ApiKeysRepository, applyMigrations, DagLifecycleRepository, DagRepository,
  MatrixDatabase, ProvenanceRepository, TurnsRepository, UsageLedgerRepository, WorkspaceTasksRepository,
} from '../../../../../packages/storage/src/index.ts';
import { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import { DagActionsController } from '../../features/dag/dag-actions.controller.ts';
import type { MatrixSettings } from '../registry/global-settings-store.ts';
import { WorkspaceService } from './workspace-service.ts';
import { ProjectGraphService } from '../project/project-graph-service.ts';
import { TurnExecutionService } from '../turns/turn-execution-service.ts';
import { AutomationsService } from '../project/automations-service.ts';
import { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { McpDiagnosticsService } from '../customizations/mcp-diagnostics.helper.ts';
import type { McpHttpSessionPool } from '../customizations/mcp-http-pool.helper.ts';
import type { McpOAuthService } from '../customizations/mcp-oauth-service.ts';
import type { McpSessionPool } from '../customizations/mcp-session-pool.helper.ts';
import { RulesManagerService } from '../customizations/rules-manager-service.ts';
import { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import { SubAgentManager } from '../subagents/subagent-manager.ts';
import { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import { migrateWorkspaceKeysToGlobal, type GlobalVaultStore } from '../registry/global-vault-store.ts';
import { syncLegacyFeatureGroups } from '../project/legacy-feature-groups.helper.ts';
import { resolveWorkspaceProjectId, seedWorkspaceIfEmpty } from './workspace-seed.ts';
import { WorkspaceSettingsStore } from './workspace-settings-store.ts';
import { BackgroundTaskManager } from '../turns/runtime/background-task-manager.ts';
import { WorkspaceConsoleService } from './workspace-console.service.ts';
import type { FileLeaseGuard } from '../turns/guards/file-lease-guard.ts';
import type { ToolApprovalBroker } from '../turns/guards/tool-approval-broker.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { PluginManagerService } from '../plugins/plugin-manager-service.ts';
import {
  createWorkspaceSwarmServices, type SwarmArtifactStore, type SwarmIpcMailbox,
  type SwarmOrchestrator, type SwarmRepository, type SwarmWorktreeCoordinator, type WorkspaceSwarmServices,
} from './workspace-swarm.helper.ts';

/** Configuration overrides for constructing a {@link WorkspaceRuntime}. */
export interface WorkspaceRuntimeOptions {
  workspaceDir?: string | null; workspaceId?: string; dbPath?: string; globalDbPath?: string; masterPassphrase?: string;
  mcpGlobalPath?: string; skillsGlobalDir?: string; rulesGlobalDir?: string; agMemoryDataDir?: string;
  seedDemo?: boolean; getGlobalSettings?: () => MatrixSettings; globalVault?: GlobalVaultStore;
  globalMcpPool?: McpSessionPool; globalMcpHttpPool?: McpHttpSessionPool; mcpDiagnostics?: McpDiagnosticsService; mcpOAuth?: McpOAuthService; eventBus?: DaemonEventBus; fileLeaseGuard?: FileLeaseGuard; approvalBroker?: ToolApprovalBroker; pluginManager?: PluginManagerService;
}

function resolveDbPath(targetDir: string, explicitDbPath?: string): string {
  const raw = explicitDbPath?.trim();
  return !raw ? join(targetDir, '.matrix', 'matrix.db') : (raw === ':memory:' || raw.startsWith('file:') ? raw : resolve(raw));
}

/** Owns the active workspace's SQLite DB, security vault, and per-workspace services. */
export class WorkspaceRuntime {
  private readonly options: WorkspaceRuntimeOptions;
  private readonly seedDemo: boolean;
  private closed = true; private _hasWorkspace = false; private ownsEnclave = false; private disposedUnbound = false;
  private _db: MatrixDatabase | null = null;
  private _dagRepo: DagRepository | null = null; private _dagLifecycle: DagLifecycleRepository | null = null;
  private _usageRepo: UsageLedgerRepository | null = null; private _provRepo: ProvenanceRepository | null = null;
  private _turnsRepo: TurnsRepository | null = null; private _tasksRepo: WorkspaceTasksRepository | null = null;
  private _dagActions: DagActionsController | null = null; private _projectGraph: ProjectGraphService | null = null;
  private _turnService: TurnExecutionService | null = null; private _automations: AutomationsService | null = null;
  private _swarm: WorkspaceSwarmServices | null = null;

  workspaceDir = ''; dbPath = ''; projectId = '';
  enclave!: VaultEnclave; dlpFirewall!: DlpSecretFirewall; keysRepo!: ApiKeysRepository;
  workspaceService!: WorkspaceService; mcpRegistry!: McpRegistryService;
  skillsManager!: SkillsManagerService; rulesManager!: RulesManagerService; scanner!: CustomizationsScanner;
  readonly workspaceSettingsStore = new WorkspaceSettingsStore();
  readonly subagentManager = new SubAgentManager();
  readonly backgroundTaskManager = new BackgroundTaskManager();
  readonly workspaceConsole = new WorkspaceConsoleService();

  constructor(options: WorkspaceRuntimeOptions = {}) {
    this.options = options;
    const isProd = process.env.NODE_ENV === 'production' || process.env.MATRIX_ENV === 'production';
    this.seedDemo = isProd ? false : (options.seedDemo ?? (process.env.MATRIX_SEED_DEMO === '1'));
    if (options.globalDbPath && options.globalDbPath !== ':memory:' && !options.globalDbPath.startsWith('file:')) {
      this.subagentManager.setGlobalStorePath(join(dirname(options.globalDbPath), 'subagent-runs.json'));
      this.backgroundTaskManager.setGlobalStorePath(join(dirname(options.globalDbPath), 'background-tasks.json'));
    }
    if (options.eventBus) {
      this.backgroundTaskManager.onChange((tasks) => {
        options.eventBus?.publish({
          topic: 'task.updated',
          source: 'background-task-manager',
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
          payload: { kind: 'background_process', count: tasks.length, running: tasks.filter((t) => t.status === 'running').length },
        });
      });
    }
    if (options.workspaceDir === null) this.initUnbound();
    else this.open(resolve(options.workspaceDir ?? process.cwd()), options.dbPath);
  }

  private req<T>(v: T | null): T { if (!this._hasWorkspace || v === null) throw new Error('No active project workspace is open'); return v; }
  get hasWorkspace(): boolean { return this._hasWorkspace; }
  get db(): MatrixDatabase { return this.req(this._db); }
  get dagRepo(): DagRepository { return this.req(this._dagRepo); }
  get dagLifecycle(): DagLifecycleRepository { return this.req(this._dagLifecycle); }
  get usageRepo(): UsageLedgerRepository { return this.req(this._usageRepo); }
  get provRepo(): ProvenanceRepository { return this.req(this._provRepo); }
  get turnsRepo(): TurnsRepository { return this.req(this._turnsRepo); }
  get tasksRepo(): WorkspaceTasksRepository { return this.req(this._tasksRepo); }
  get dagActions(): DagActionsController { return this.req(this._dagActions); }
  get projectGraph(): ProjectGraphService { return this.req(this._projectGraph); }
  get turnService(): TurnExecutionService { return this.req(this._turnService); }
  get automations(): AutomationsService { if (!this._automations) throw new Error('AutomationsService unavailable'); return this._automations; }
  get swarmRepo(): SwarmRepository { return this.req(this._swarm).swarmRepo; }
  get swarmArtifactStore(): SwarmArtifactStore { return this.req(this._swarm).swarmArtifactStore; }
  get swarmMailbox(): SwarmIpcMailbox { return this.req(this._swarm).swarmMailbox; }
  get swarmWorktreeCoordinator(): SwarmWorktreeCoordinator { return this.req(this._swarm).swarmWorktreeCoordinator; }
  get swarmOrchestrator(): SwarmOrchestrator { return this.req(this._swarm).swarmOrchestrator; }

  /** Returns `true` when demo workspace seeding is explicitly enabled. */
  get isDemoSeeded(): boolean { return this.seedDemo; }

  /** Closes current vault/DB handles first (avoiding Windows `EBUSY` locks) and rebinds to `nextDir`. */
  rebind(nextDir: string, forcedDbPath?: string): void {
    const targetDir = resolve(nextDir);
    if (this._hasWorkspace && targetDir === this.workspaceDir && !forcedDbPath) return;
    this.close();
    this.open(targetDir, forcedDbPath);
  }

  /** Destroys owned vault enclave (never shared globalVault) and closes workspace SQLite connection. */
  close(): void {
    if (this.closed) {
      if (!this._hasWorkspace && !this.disposedUnbound) {
        this.disposedUnbound = true;
        this.mcpRegistry?.dispose();
      }
      return;
    }
    this.closed = true;
    this._hasWorkspace = false;
    this.disposedUnbound = true;
    this.subagentManager.abortAll();
    this.backgroundTaskManager.killAll(true);
    this.workspaceConsole.dispose();
    this._swarm?.swarmOrchestrator.dispose();
    this.mcpRegistry?.dispose();
    try { if (this.ownsEnclave) this.enclave.destroy(); } finally {
      this._db?.close();
      this._db = null; this._dagRepo = null; this._dagLifecycle = null; this._usageRepo = null; this._provRepo = null; this._swarm = null;
      this._turnsRepo = null; this._tasksRepo = null; this._dagActions = null; this._projectGraph = null; this._turnService = null; this._automations = null;
    }
  }

  private initUnbound(): void {
    this._hasWorkspace = false; this.closed = true; this.disposedUnbound = false; this.workspaceDir = ''; this.dbPath = ''; this.projectId = '';
    const gv = this.options.globalVault;
    if (gv) { this.enclave = gv.enclave; this.dlpFirewall = gv.dlpFirewall; this.keysRepo = gv.keysRepo; this.ownsEnclave = false; }
    else {
      const passphrase = this.options.masterPassphrase ?? (process.env.MATRIX_VAULT_PASSPHRASE?.trim() || undefined);
      this.enclave = new VaultEnclave(passphrase); this.dlpFirewall = new DlpSecretFirewall(); this.keysRepo = null as unknown as ApiKeysRepository; this.ownsEnclave = true;
    }
    this.workspaceSettingsStore.setWorkspaceDir('');
    this.workspaceService = new WorkspaceService(null, this.options.getGlobalSettings, () => null);
    this.mcpRegistry = new McpRegistryService('', { mcpGlobalPath: this.options.mcpGlobalPath, globalVault: gv, globalPool: this.options.globalMcpPool, globalHttpPool: this.options.globalMcpHttpPool, diagnostics: this.options.mcpDiagnostics, oauthService: this.options.mcpOAuth });
    this.skillsManager = new SkillsManagerService('', { skillsGlobalDir: this.options.skillsGlobalDir });
    this.rulesManager = new RulesManagerService('', { rulesGlobalDir: this.options.rulesGlobalDir });
    this.scanner = new CustomizationsScanner('', { mcpRegistry: this.mcpRegistry, skillsGlobalDir: this.options.skillsGlobalDir, rulesGlobalDir: this.options.rulesGlobalDir, agMemoryDataDir: this.options.agMemoryDataDir, seedDemo: this.seedDemo, getMemoryBackend: () => this.options.getGlobalSettings?.()?.memoryBackend ?? 'builtin', pluginManager: this.options.pluginManager });
    this.subagentManager.setWorkspaceDir('');
    this.backgroundTaskManager.setStorePath('');
    this.workspaceConsole.setWorkspaceDir('', { dlpFirewall: this.dlpFirewall, backgroundTaskManager: this.backgroundTaskManager });
    this._automations = new AutomationsService({
      workspaceDir: '', projectId: 'global', dagRepo: null as never, usageRepo: null as never, turnService: {} as never, mcpRegistry: this.mcpRegistry, dlpFirewall: this.dlpFirewall, backgroundTaskManager: this.backgroundTaskManager, eventBus: this.options.eventBus,
      execShell: async (command) => { const r = await this.backgroundTaskManager.runShellCommand({ command, cwd: process.cwd(), approvedPrefixes: this.options.getGlobalSettings?.()?.approvedShellPrefixes }); return { decision: r.blockedReason ? 'BLOCK' : 'ALLOW', output: [r.stdout, r.stderr, r.blockedReason].filter(Boolean).join('\n'), ...(typeof r.exitCode === 'number' ? { exitCode: r.exitCode } : {}) }; },
    });
  }

  private open(targetDir: string, forcedDbPath?: string): void {
    mkdirSync(join(targetDir, '.matrix'), { recursive: true });
    const nextDbPath = resolveDbPath(targetDir, forcedDbPath);
    const db = new MatrixDatabase(nextDbPath);
    try {
      syncLegacyFeatureGroups(db, targetDir);
      applyMigrations(db);
      try {
        db.raw.exec("UPDATE node_turns SET status = 'ABORTED' WHERE status = 'STREAMING'; UPDATE conversation_nodes SET status = 'IDLE' WHERE status = 'RUNNING'; UPDATE workspace_tasks SET status = 'blocked' WHERE status = 'in_progress';");
      } catch { /* ignore if tables absent */ }
      const gv = this.options.globalVault;
      const passphrase = this.options.masterPassphrase ?? (process.env.MATRIX_VAULT_PASSPHRASE?.trim() || undefined);
      const enclave = gv ? gv.enclave : new VaultEnclave(passphrase);
      const dlpFirewall = gv ? gv.dlpFirewall : new DlpSecretFirewall();
      const keysRepo = gv ? gv.keysRepo : new ApiKeysRepository(db);
      this.ownsEnclave = !gv;
      if (gv) migrateWorkspaceKeysToGlobal(db, gv);

      this.workspaceDir = targetDir; this.dbPath = nextDbPath; this._db = db;
      this.enclave = enclave; this.dlpFirewall = dlpFirewall; this.keysRepo = keysRepo;
      this._hasWorkspace = true; this.closed = false; this.disposedUnbound = false;

      const dagRepo = new DagRepository(db), dagLifecycle = new DagLifecycleRepository(db), usageRepo = new UsageLedgerRepository(db);
      const provRepo = new ProvenanceRepository(db), turnsRepo = new TurnsRepository(db), tasksRepo = new WorkspaceTasksRepository(db);
      const projectId = this.seedDemo ? seedWorkspaceIfEmpty(db, enclave, dlpFirewall, keysRepo, dagRepo, usageRepo, provRepo).projectId : resolveWorkspaceProjectId(db);
      this.workspaceSettingsStore.setWorkspaceDir(targetDir);
      const getWsSettings = () => this.workspaceSettingsStore.getSettings();
      const workspaceService = new WorkspaceService(targetDir, this.options.getGlobalSettings, getWsSettings), projectGraph = new ProjectGraphService(targetDir, { seedDemo: this.seedDemo });
      const turnService = new TurnExecutionService({ workspaceDir: targetDir, projectId, dagRepo, usageRepo, provRepo, keysRepo, turnsRepo, getSettings: () => workspaceService.getSettings(), isTemporaryNode: (id: string) => projectGraph.isTemporaryNode(id), seedDemo: this.seedDemo });
      const mcpRegistry = new McpRegistryService(targetDir, { mcpGlobalPath: this.options.mcpGlobalPath, globalVault: gv, workspaceId: this.options.workspaceId, globalPool: this.options.globalMcpPool, globalHttpPool: this.options.globalMcpHttpPool, diagnostics: this.options.mcpDiagnostics, oauthService: this.options.mcpOAuth });
      const automations = new AutomationsService({ workspaceDir: targetDir, projectId, dagRepo, usageRepo, turnService, tasksRepo, mcpRegistry, dlpFirewall, backgroundTaskManager: this.backgroundTaskManager, eventBus: this.options.eventBus, isTemporaryNode: (id: string) => projectGraph.isTemporaryNode(id), seedDemo: this.seedDemo });
      const skillsManager = new SkillsManagerService(targetDir, { skillsGlobalDir: this.options.skillsGlobalDir }), rulesManager = new RulesManagerService(targetDir, { rulesGlobalDir: this.options.rulesGlobalDir });
      const scanner = new CustomizationsScanner(targetDir, { mcpRegistry, skillsGlobalDir: this.options.skillsGlobalDir, rulesGlobalDir: this.options.rulesGlobalDir, agMemoryDataDir: this.options.agMemoryDataDir, seedDemo: this.seedDemo, getWorkspaceSettings: getWsSettings, getMemoryBackend: () => workspaceService.getSettings().memoryBackend ?? 'builtin', pluginManager: this.options.pluginManager });
      this._dagRepo = dagRepo; this._dagLifecycle = dagLifecycle; this._usageRepo = usageRepo; this._provRepo = provRepo; this._turnsRepo = turnsRepo; this._tasksRepo = tasksRepo;
      this.projectId = projectId; this._dagActions = new DagActionsController(dagRepo); this.workspaceService = workspaceService; this._projectGraph = projectGraph;
      this._turnService = turnService; this._automations = automations; this.mcpRegistry = mcpRegistry; this.skillsManager = skillsManager; this.rulesManager = rulesManager; this.scanner = scanner;
      this._swarm = createWorkspaceSwarmServices({ db, projectId, workspaceDir: targetDir, workspaceId: this.options.workspaceId, tasksRepo, provRepo, dlpFirewall, keysRepo, enclave, scanner, skillsManager, mcpRegistry, backgroundTaskManager: this.backgroundTaskManager, fileLeaseGuard: this.options.fileLeaseGuard, approvalBroker: this.options.approvalBroker, workspaceSettingsStore: this.workspaceSettingsStore, getGlobalSettings: this.options.getGlobalSettings, eventBus: this.options.eventBus });
      this.subagentManager.setWorkspaceDir(targetDir); this.backgroundTaskManager.setStorePath(join(targetDir, '.matrix', 'background-tasks.json'));
      this.workspaceConsole.setWorkspaceDir(targetDir, { dlpFirewall, backgroundTaskManager: this.backgroundTaskManager });
    } catch (err) {
      if (!this.closed) this.close(); else db.close();
      throw err;
    }
  }
}
