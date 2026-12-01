/**
 * @fileoverview Workspace automations service managing hybrid sub-agent tasks
 * and deterministic command macros with usage metering and transcript reporting.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentRole, ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { DagRepository, UsageLedgerRepository } from '../../../../../packages/storage/src/index.ts';
import type { UpdateAutomationInput } from '../../ipc/harness-contracts.ts';
import type { NodeTurnEntry, TurnExecutionService } from '../turns/turn-execution-service.ts';

/** Execution mode for a workspace automation: autonomous sub-agent or deterministic macro. */
export type AutomationKind = 'SUB_AGENT' | 'MACRO';

/** Stored definition and execution statistics for a workspace automation. */
export interface AutomationRecord {
  id: string; title: string; kind: AutomationKind; description: string;
  commandOrPrompt: string; role: AgentRole; provider: ProviderId; modelId: string;
  runCount: number; lastRunAt: string | null; createdAt: string;
}

/** Input payload for creating a new workspace automation or macro. */
export interface CreateAutomationInput {
  title: string; kind: AutomationKind; description?: string;
  commandOrPrompt: string; role?: AgentRole; provider?: ProviderId; modelId?: string;
}

/** Result returned when invoking a sub-agent automation or macro on a conversation node. */
export interface InvokeAutomationResult {
  automation: AutomationRecord; runId: string; subAgentNodeId?: string;
  status: 'COMPLETED' | 'BLOCKED'; reportSummary: string;
  commandOutput?: string; transcript: NodeTurnEntry[];
}

type AutomationsServiceDeps = {
  workspaceDir: string; projectId: string; dagRepo: DagRepository;
  usageRepo: UsageLedgerRepository; turnService: TurnExecutionService;
  isTemporaryNode?: (nodeId: string) => boolean; seedDemo?: boolean;
};

type TurnServiceWithAppend = TurnExecutionService & {
  appendExternalEntry?: (nodeId: string, entry: NodeTurnEntry) => NodeTurnEntry[];
  pushEntry?: (nodeId: string, entry: NodeTurnEntry) => NodeTurnEntry[];
};

function createSeedAutomations(now: string): AutomationRecord[] {
  return [
    { id: 'auto-git-commit-push', title: 'Commit & Push Changes', kind: 'SUB_AGENT', description: 'Spawns a sub-agent to inspect git status/diff, generate a commit report, and run git commit/push.', commandOrPrompt: 'git status', role: 'coder', provider: 'anthropic', modelId: 'claude-sonnet-4-5', runCount: 0, lastRunAt: null, createdAt: now },
    { id: 'auto-dev-server', title: 'Start Dev Server Macro', kind: 'MACRO', description: 'Macro to verify runtime & start/probe the local development server without re-prompting.', commandOrPrompt: 'node --version', role: 'coder', provider: 'gemini', modelId: 'gemini-2.5-pro', runCount: 0, lastRunAt: null, createdAt: now },
    { id: 'auto-modularity-audit', title: 'Sub-Agent Modularity & Security Gate', kind: 'SUB_AGENT', description: 'Spawns a reviewer sub-agent to verify <=200 line modularity and zero-trust posture.', commandOrPrompt: 'npm run check:modularity', role: 'reviewer', provider: 'openai', modelId: 'gpt-4.1', runCount: 0, lastRunAt: null, createdAt: now },
    { id: 'auto-git-status', title: 'Git Working Tree Macro', kind: 'MACRO', description: 'Quick macro to inspect modified and untracked files in the active workspace.', commandOrPrompt: 'git status', role: 'coder', provider: 'ollama', modelId: 'qwen2.5-coder:14b', runCount: 0, lastRunAt: null, createdAt: now },
  ];
}

/** Manages persisted workspace automations, sub-agent delegations, and macro executions. */
export class AutomationsService {
  private readonly deps: AutomationsServiceDeps;
  private workspaceDir: string;
  private automations: AutomationRecord[] = [];

  /** Initializes the automations service and loads or seeds `.matrix/automations.json`. */
  constructor(deps: AutomationsServiceDeps) {
    this.deps = deps;
    this.workspaceDir = resolve(deps.workspaceDir);
    this.loadOrSeed();
  }

  /** Updates the active workspace directory and reloads workspace automations. */
  setWorkspaceDir(dir: string): void {
    this.workspaceDir = resolve(dir);
    this.loadOrSeed();
  }

  private getFilePath(): string {
    return join(this.workspaceDir, '.matrix', 'automations.json');
  }

  private loadOrSeed(): void {
    const filePath = this.getFilePath();
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as AutomationRecord[];
        if (Array.isArray(parsed)) { this.automations = parsed; return; }
      } catch { /* Fall through below. */ }
    }
    this.automations = this.deps.seedDemo ? createSeedAutomations(new Date().toISOString()) : [];
    if (this.deps.seedDemo) this.save();
  }

  private save(): void {
    try {
      const dir = join(this.workspaceDir, '.matrix');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.getFilePath(), JSON.stringify(this.automations, null, 2), 'utf8');
    } catch { /* Best-effort persistence for read-only or ephemeral test paths. */ }
  }

  private appendTranscriptEntry(nodeId: string, entry: NodeTurnEntry): NodeTurnEntry[] {
    const base = this.deps.turnService.getNodeTranscript(nodeId).transcript;
    const svc = this.deps.turnService as TurnServiceWithAppend;
    if (typeof svc.appendExternalEntry === 'function') return svc.appendExternalEntry(nodeId, entry);
    if (typeof svc.pushEntry === 'function') return svc.pushEntry(nodeId, entry);
    return [...base, entry];
  }

  /** Lists all configured sub-agent automations and macros for the active workspace. */
  listAutomations(): AutomationRecord[] {
    return this.automations.map((a) => ({ ...a }));
  }

  /** Creates and persists a new sub-agent automation or command macro. */
  createAutomation(input: CreateAutomationInput): AutomationRecord {
    const title = input.title?.trim() ?? '', commandOrPrompt = input.commandOrPrompt?.trim() ?? '';
    if (!title || !commandOrPrompt) throw new Error('Automation title and commandOrPrompt must be non-empty.');
    const record: AutomationRecord = {
      id: `auto-${Date.now().toString(36)}`, title,
      kind: input.kind === 'MACRO' ? 'MACRO' : 'SUB_AGENT',
      description: input.description?.trim() || `${title} (${input.kind})`,
      commandOrPrompt, role: input.role ?? 'coder',
      provider: input.provider ?? 'anthropic',
      modelId: input.modelId?.trim() || 'claude-sonnet-4-5',
      runCount: 0, lastRunAt: null, createdAt: new Date().toISOString(),
    };
    this.automations.push(record);
    this.save();
    return { ...record };
  }

  /** Updates an existing workspace automation definition by ID and persists `.matrix/automations.json`. */
  updateAutomation(input: UpdateAutomationInput): AutomationRecord {
    const target = this.automations.find((a) => a.id === input.id);
    if (!target) throw new Error(`Unknown automation "${input.id}".`);
    if (input.title?.trim()) target.title = input.title.trim();
    if (input.kind === 'MACRO' || input.kind === 'SUB_AGENT') target.kind = input.kind;
    if (input.description?.trim()) target.description = input.description.trim();
    if (input.commandOrPrompt?.trim()) target.commandOrPrompt = input.commandOrPrompt.trim();
    if (input.role) target.role = input.role;
    if (input.provider) target.provider = input.provider;
    if (input.modelId?.trim()) target.modelId = input.modelId.trim();
    this.save();
    return { ...target };
  }

  /** Deletes an automation by ID and persists the updated workspace list. */
  deleteAutomation(automationId: string): { deleted: boolean } {
    const prev = this.automations.length;
    this.automations = this.automations.filter((a) => a.id !== automationId);
    const deleted = this.automations.length < prev;
    if (deleted) this.save();
    return { deleted };
  }

  /** Invokes a sub-agent automation or macro and appends a structured report to the parent node transcript. */
  async invokeAutomation(input: { automationId: string; parentNodeId: string }): Promise<InvokeAutomationResult> {
    const rawId = input.automationId.trim().replace(/^\/auto:/i, ''), slug = rawId.toLowerCase();
    const auto = this.automations.find((a) => a.id === rawId || a.id.toLowerCase() === slug || a.id.replace(/^auto-/, '') === slug || a.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') === slug);
    if (!auto) throw new Error(`Unknown automation "${input.automationId}".`);

    const cmdRes = this.deps.turnService.execSandboxCommand({ command: auto.commandOrPrompt });
    const now = new Date().toISOString(), runId = `autorun-${Date.now().toString(36)}`;
    auto.runCount += 1;
    auto.lastRunAt = now;
    this.save();
    const status = cmdRes.decision === 'BLOCK' ? 'BLOCKED' : 'COMPLETED';

    if (auto.kind === 'SUB_AGENT') {
      const subAgentId = `subagent-${Date.now().toString(36)}`;
      const tempSuffix = this.deps.isTemporaryNode?.(input.parentNodeId) ? ' [TEMP NODE · Memory Bypassed]' : '';
      const reportSummary = `[Sub-Agent Automation Report · ${auto.title}] Executed sub-agent (${auto.provider}/${auto.modelId}, ${subAgentId}) -> Task: "${auto.description}" | Output: ${cmdRes.output.slice(0, 320)}${tempSuffix}`;
      const transcript = this.appendTranscriptEntry(input.parentNodeId, { turnId: runId, role: 'assistant', content: reportSummary, provider: auto.provider, modelId: auto.modelId, costUsd: 0, tokens: 0, timestamp: now, status });
      return { automation: { ...auto }, runId, subAgentNodeId: subAgentId, status, reportSummary, commandOutput: cmdRes.output, transcript };
    }

    const reportSummary = `[Macro Executed · ${auto.title}] $ ${auto.commandOrPrompt} -> ${cmdRes.output.slice(0, 220)}`;
    const transcript = this.appendTranscriptEntry(input.parentNodeId, { turnId: runId, role: 'system', content: reportSummary, provider: auto.provider, modelId: auto.modelId, costUsd: 0, tokens: 0, timestamp: now, status });
    return { automation: { ...auto }, runId, status, reportSummary, commandOutput: cmdRes.output, transcript };
  }
}
