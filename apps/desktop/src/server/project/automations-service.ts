/**
 * @fileoverview Workspace automations & macros service backed by YAML workflows
 * (`WorkflowsYamlStore`) and 3-primitive `WorkflowRunner` with real FinOps metrics.
 */
import { resolve } from 'node:path';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { AgentRole, ProviderId, ThinkingLevel, WorkflowDefinition } from '../../../../../packages/shared-types/src/index.ts';
import type { DagRepository, UsageLedgerRepository, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import type { UpdateAutomationInput } from '../../ipc/harness-contracts.ts';
import { WorkflowRunner, type WorkflowRunResult } from '../automations/workflow-runner.ts';
import { STARTER_WORKFLOW_TEMPLATES } from '../automations/starter-templates.helper.ts';
import { WorkflowsYamlStore } from '../automations/workflows-yaml-store.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { BackgroundTaskManager } from '../turns/runtime/background-task-manager.ts';
import type { NodeTurnEntry, TurnExecutionService } from '../turns/turn-execution-service.ts';

export type AutomationKind = 'SUB_AGENT' | 'MACRO';

export interface AutomationRecord {
  id: string; title: string; kind: AutomationKind; description: string;
  commandOrPrompt: string; role: AgentRole; provider: ProviderId; modelId: string;
  runCount: number; lastRunAt: string | null; createdAt: string;
}

export interface CreateAutomationInput {
  title: string; kind: AutomationKind; description?: string;
  commandOrPrompt: string; role?: AgentRole; provider?: ProviderId; modelId?: string;
}

export interface InvokeAutomationResult {
  automation: AutomationRecord; runId: string; subAgentNodeId?: string;
  status: 'COMPLETED' | 'BLOCKED' | 'FAILED'; reportSummary: string;
  commandOutput?: string; transcript: NodeTurnEntry[];
  costUsd: number; totalTokens: number; durationMs: number; generatedTaskIds: string[];
}

type AutomationsServiceDeps = {
  workspaceDir: string; projectId: string; dagRepo: DagRepository;
  usageRepo: UsageLedgerRepository; turnService: TurnExecutionService;
  tasksRepo?: WorkspaceTasksRepository; mcpRegistry?: McpRegistryService; dlpFirewall?: DlpSecretFirewall;
  backgroundTaskManager?: BackgroundTaskManager; eventBus?: DaemonEventBus;
  isTemporaryNode?: (nodeId: string) => boolean; seedDemo?: boolean;
  execShell?: (command: string) => Promise<{ decision: 'ALLOW' | 'BLOCK' | 'ASK'; output: string; exitCode?: number }>;
};

type TurnServiceWithAppend = TurnExecutionService & {
  appendExternalEntry?: (nodeId: string, entry: NodeTurnEntry) => NodeTurnEntry[];
  pushEntry?: (nodeId: string, entry: NodeTurnEntry) => NodeTurnEntry[];
};

function toRecord(wf: WorkflowDefinition, counts: Map<string, { count: number; last: string | null }>): AutomationRecord {
  const s0 = wf.steps[0], ag = wf.steps.find((s) => s.kind === 'agent' || s.kind === 'subagent');
  const st = counts.get(wf.id);
  return {
    id: wf.id, title: wf.name, kind: wf.kind === 'macro' ? 'MACRO' : 'SUB_AGENT', description: wf.description,
    commandOrPrompt: s0?.command ?? s0?.prompt ?? '', role: ag?.role ?? s0?.role ?? 'coder',
    provider: ag?.provider ?? s0?.provider ?? 'anthropic', modelId: ag?.modelId ?? s0?.modelId ?? 'claude-sonnet-4-5',
    runCount: st?.count ?? 0, lastRunAt: st?.last ?? null, createdAt: wf.createdAt,
  };
}

/** Manages YAML-backed workspace macros and automations with real execution & FinOps tracking. */
export type StreamingAgentExecutor = (params: {
  workspaceId?: string; nodeId?: string | null; prompt: string;
  role: AgentRole; provider?: ProviderId; modelId?: string; thinkingLevel?: ThinkingLevel; isolation?: WorkflowDefinition['isolation'];
}) => Promise<{ output: string; costUsd: number; totalTokens: number; status?: 'COMPLETED' | 'FAILED' }>;

export class AutomationsService {
  private readonly deps: AutomationsServiceDeps;
  private readonly yamlStore: WorkflowsYamlStore;
  private readonly runCounts = new Map<string, { count: number; last: string | null }>();
  private workspaceDir: string;
  private streamingExecutor?: StreamingAgentExecutor;

  constructor(deps: AutomationsServiceDeps) {
    this.deps = deps;
    this.workspaceDir = deps.workspaceDir ? resolve(deps.workspaceDir) : '';
    this.yamlStore = new WorkflowsYamlStore({ workspaceDir: this.workspaceDir });
    this.yamlStore.migrateLegacyJsonIfPresent();
    if (deps.seedDemo && this.yamlStore.listWorkflows(false).length === 0) {
      for (const tpl of STARTER_WORKFLOW_TEMPLATES) this.yamlStore.saveWorkflow({ ...tpl, scope: 'workspace' });
    }
  }

  setAgentTurnExecutor(fn: StreamingAgentExecutor): void {
    this.streamingExecutor = fn;
  }

  setWorkspaceDir(dir: string): void {
    this.workspaceDir = dir ? resolve(dir) : '';
    this.yamlStore.setWorkspaceDir(this.workspaceDir);
    this.yamlStore.migrateLegacyJsonIfPresent();
  }

  listWorkflows(includeGlobal = true): WorkflowDefinition[] { return this.yamlStore.listWorkflows(includeGlobal); }
  getWorkflow(id: string): WorkflowDefinition | null { return this.yamlStore.getWorkflow(id); }
  saveWorkflow(wf: WorkflowDefinition): WorkflowDefinition { return this.yamlStore.saveWorkflow(wf); }
  deleteWorkflow(id: string): boolean { return this.yamlStore.deleteWorkflow(id); }
  listAutomations(): AutomationRecord[] { return this.yamlStore.listWorkflows(true).map((wf) => toRecord(wf, this.runCounts)); }

  createAutomation(input: CreateAutomationInput): AutomationRecord {
    const title = input.title?.trim() ?? '', commandOrPrompt = input.commandOrPrompt?.trim() ?? '';
    if (!title || !commandOrPrompt) throw new Error('Automation title and commandOrPrompt must be non-empty.');
    const now = new Date().toISOString();
    const isMacro = input.kind === 'MACRO';
    const wf: WorkflowDefinition = {
      id: `auto-${Date.now().toString(36)}`,
      name: title,
      kind: isMacro ? 'macro' : 'automation',
      scope: 'workspace',
      description: input.description?.trim() || `${title} (${input.kind})`,
      isolation: isMacro ? 'shared' : 'read-only',
      maxBudgetUsd: isMacro ? 0 : 0.5,
      maxSteps: 5,
      createdAt: now,
      updatedAt: now,
      steps: [
        isMacro
          ? { id: 'step-1', kind: 'shell', command: commandOrPrompt, when: 'always' }
          : { id: 'step-1', kind: 'subagent', prompt: commandOrPrompt, role: input.role ?? 'coder', provider: input.provider ?? 'anthropic', modelId: input.modelId?.trim() || 'claude-sonnet-4-5', when: 'always' },
      ],
    };
    this.yamlStore.saveWorkflow(wf);
    return toRecord(wf, this.runCounts);
  }

  updateAutomation(input: UpdateAutomationInput): AutomationRecord {
    const wf = this.yamlStore.getWorkflow(input.id);
    if (!wf) throw new Error(`Unknown automation "${input.id}".`);
    if (input.title?.trim()) wf.name = input.title.trim();
    if (input.kind === 'MACRO' || input.kind === 'SUB_AGENT') wf.kind = input.kind === 'MACRO' ? 'macro' : 'automation';
    if (input.description?.trim()) wf.description = input.description.trim();
    const s0 = wf.steps[0];
    if (s0 && input.commandOrPrompt?.trim()) { if (s0.kind === 'shell') s0.command = input.commandOrPrompt.trim(); else s0.prompt = input.commandOrPrompt.trim(); }
    const agSteps = wf.steps.filter((s) => s.kind === 'agent' || s.kind === 'subagent');
    for (const t of agSteps.length > 0 ? agSteps : (s0 ? [s0] : [])) {
      if (input.role) t.role = input.role;
      if (input.provider) t.provider = input.provider;
      if (input.modelId?.trim()) t.modelId = input.modelId.trim();
    }
    wf.updatedAt = new Date().toISOString();
    this.yamlStore.saveWorkflow(wf);
    return toRecord(wf, this.runCounts);
  }

  deleteAutomation(automationId: string): { deleted: boolean } {
    return { deleted: this.yamlStore.deleteWorkflow(automationId) };
  }

  async invokeWorkflow(workflowId: string, opts: { input?: string; nodeId?: string | null; isUnattended?: boolean } = {}): Promise<WorkflowRunResult> {
    const wf = this.yamlStore.getWorkflow(workflowId);
    if (!wf) throw new Error(`Unknown workflow "${workflowId}".`);
    const dlp = this.deps.dlpFirewall ?? ({ scrub: (s: string) => ({ sanitizedText: s }) } as DlpSecretFirewall);
    const runner = new WorkflowRunner({ dlpFirewall: dlp, mcpRegistry: this.deps.mcpRegistry, tasksRepo: this.deps.tasksRepo, projectId: this.deps.projectId,
      execShell: async (command, shellOpts) => {
        if (shellOpts?.background && opts.isUnattended) {
          return { decision: 'BLOCK', output: 'Background shell steps are blocked in unattended cron mode.' };
        }
        if (shellOpts?.background && this.deps.backgroundTaskManager) {
          const r = this.deps.backgroundTaskManager.startBackgroundCommand({ command, cwd: this.workspaceDir || process.cwd(), nodeId: opts.nodeId ?? undefined, dlpFirewall: dlp });
          return { decision: r.ok ? 'ALLOW' : 'BLOCK', output: r.ok ? `Started background task ${r.taskId}: ${command}` : (r.blockedReason || 'Blocked') };
        }
        if (this.deps.execShell) return this.deps.execShell(command);
        const failClosed = Boolean(opts.isUnattended || shellOpts?.sandboxPolicy?.failClosed);
        const allowDegradedHost = opts.isUnattended ? false : shellOpts?.sandboxPolicy?.allowDegradedHost;
        const res = this.deps.turnService.execSandboxCommand({
          command,
          ...(failClosed ? { failClosed: true } : {}),
          ...(allowDegradedHost !== undefined ? { allowDegradedHost } : {}),
        });
        const blocked = res.decision === 'BLOCK' || res.decision === 'ASK' || res.decision === 'REQUIRE_ELEVATION';
        return { decision: blocked ? 'BLOCK' : 'ALLOW', output: res.output, ...(typeof res.exitCode === 'number' ? { exitCode: res.exitCode } : {}) };
      },
      onStepEvent: (ev) => {
        this.deps.eventBus?.publish({ topic: `automation.step.${ev.type}`, source: 'workflow-runner', workspaceId: this.deps.projectId, payload: ev });
      },
      runAgentStep: async ({ prompt, role, provider, modelId, thinkingLevel, isolation }) => {
        const prov = provider ?? wf.steps.find((s) => s.provider)?.provider, mod = modelId ?? wf.steps.find((s) => s.modelId)?.modelId;
        if (this.streamingExecutor) return this.streamingExecutor({ workspaceId: this.deps.workspaceDir, nodeId: opts.nodeId, prompt, role, provider: prov, modelId: mod, ...(thinkingLevel ? { thinkingLevel } : {}), isolation });
        const turnRes = await this.deps.turnService.dispatchTurn({ nodeId: opts.nodeId || 'automation-runner', prompt, role, provider: prov, modelId: mod });
        return { output: turnRes.assistantMessage, costUsd: turnRes.costUsd ?? 0, totalTokens: turnRes.totalTokens ?? 0, status: turnRes.status === 'SUCCESS' ? 'COMPLETED' : 'FAILED' };
      },
    });
    const res = await runner.run(wf, opts);
    const prev = this.runCounts.get(wf.id)?.count ?? 0;
    this.runCounts.set(wf.id, { count: prev + 1, last: new Date().toISOString() });
    return res;
  }

  async invokeAutomation(input: { automationId: string; parentNodeId: string; input?: string; isUnattended?: boolean }): Promise<InvokeAutomationResult> {
    const rawId = input.automationId.trim().replace(/^\/(?:auto|macro):/i, '');
    const wf = this.yamlStore.getWorkflow(rawId);
    if (!wf) throw new Error(`Unknown automation "${input.automationId}".`);
    const res = await this.invokeWorkflow(wf.id, { input: input.input, nodeId: input.parentNodeId, isUnattended: input.isUnattended });
    const record = toRecord(wf, this.runCounts);
    const now = new Date().toISOString();
    const runId = `autorun-${Date.now().toString(36)}`;
    const label = record.kind === 'MACRO' ? 'Macro Executed' : 'Sub-Agent Automation Report';
    const reportSummary = `[${label} · ${record.title}] ${res.summary}`;
    const svc = this.deps.turnService as TurnServiceWithAppend;
    const entry: NodeTurnEntry = { turnId: runId, role: record.kind === 'MACRO' ? 'system' : 'assistant', content: reportSummary, provider: record.provider, modelId: record.modelId, costUsd: res.costUsd, tokens: res.totalTokens, timestamp: now, status: res.status };
    const transcript = typeof svc.appendExternalEntry === 'function' ? svc.appendExternalEntry(input.parentNodeId, entry) : (typeof svc.pushEntry === 'function' ? svc.pushEntry(input.parentNodeId, entry) : [entry]);
    return { automation: record, runId, ...(record.kind === 'SUB_AGENT' ? { subAgentNodeId: `subagent-${Date.now().toString(36)}` } : {}), status: res.status, reportSummary, commandOutput: res.stepResults.map((s) => s.output).join('\n'), transcript, costUsd: res.costUsd, totalTokens: res.totalTokens, durationMs: res.durationMs, generatedTaskIds: res.generatedTaskIds };
  }
}
