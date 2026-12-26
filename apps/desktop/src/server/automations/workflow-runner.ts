/**
 * @fileoverview 3-primitive (`shell`, `mcp`, `agent`/`subagent`) workflow step-chain runner
 * with real cost/token tracking, DLP scrubbing, budget guards, and `#4` task generation.
 */
import { createDefaultSandboxPolicy, narrowSandboxPolicy, type SandboxPolicy } from '../../../../../packages/sandbox/src/index.ts';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import type { AgentRole, ProviderId, ThinkingLevel, WorkflowDefinition } from '../../../../../packages/shared-types/src/index.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import { interpolateArgs, interpolateTemplateVars, shouldRunStep } from './template-vars.helper.ts';

export interface StepExecResult {
  stepId: string;
  kind: string;
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'BLOCKED';
  output: string;
  costUsd: number;
  tokens: number;
}

export interface WorkflowRunResult {
  status: 'COMPLETED' | 'FAILED' | 'BLOCKED';
  summary: string;
  costUsd: number;
  totalTokens: number;
  durationMs: number;
  stepResults: StepExecResult[];
  generatedTaskIds: string[];
}

export type AgentStepExecutor = (params: {
  prompt: string;
  role: AgentRole;
  provider?: ProviderId;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  isolation: WorkflowDefinition['isolation'];
}) => Promise<{ output: string; costUsd: number; totalTokens: number; status?: 'COMPLETED' | 'FAILED' }>;

export interface WorkflowRunnerDeps {
  dlpFirewall: DlpSecretFirewall;
  execShell: (command: string, opts?: { background?: boolean; sandboxPolicy?: SandboxPolicy }) => Promise<{ decision: 'ALLOW' | 'BLOCK' | 'ASK'; output: string; exitCode?: number }>;
  mcpRegistry?: McpRegistryService;
  tasksRepo?: WorkspaceTasksRepository;
  projectId?: string;
  sandboxPolicy?: SandboxPolicy;
  runAgentStep?: AgentStepExecutor;
  onStepEvent?: (ev: { type: 'started' | 'completed'; workflowId: string; stepId: string; kind: string; index: number; total: number; status?: string }) => void;
}

function extractReviewTaskTitles(output: string): string[] {
  const titles: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:- \[[ xX]\]|[-*])\s+(.+)$/);
    if (m?.[1]?.trim()) titles.push(m[1].trim().slice(0, 140));
  }
  return titles.slice(0, 8);
}

/** Executes multi-step Macros and Automations across `shell`, `mcp`, and `agent`/`subagent` steps. */
export class WorkflowRunner {
  private readonly deps: WorkflowRunnerDeps;

  constructor(deps: WorkflowRunnerDeps) {
    this.deps = deps;
  }

  async run(
    wf: WorkflowDefinition,
    opts: { input?: string; branch?: string; gitDiff?: string; selectedFiles?: string[]; nodeId?: string | null; sandboxPolicy?: SandboxPolicy; isUnattended?: boolean } = {},
  ): Promise<WorkflowRunResult> {
    const started = Date.now();
    const effectivePolicy = this.deps.sandboxPolicy
      ? narrowSandboxPolicy(this.deps.sandboxPolicy, {
        ...opts.sandboxPolicy,
        ...(opts.isUnattended ? { failClosed: true, allowDegradedHost: false } : {}),
      })
      : opts.isUnattended
        ? createDefaultSandboxPolicy({
          workspacePath: process.cwd(),
          scratchPath: process.cwd(),
          failClosed: true,
          allowDegradedHost: false,
        })
        : opts.sandboxPolicy;
    const stepOutputs: Record<string, string> = {};
    const stepResults: StepExecResult[] = [];
    const generatedTaskIds: string[] = [];
    const tplCtx = { input: opts.input, branch: opts.branch, gitDiff: opts.gitDiff, selectedFiles: opts.selectedFiles, stepOutputs };

    let totalCost = 0;
    let totalTokens = 0;
    let prevFailed = false;
    let prevOutput = '';
    let finalStatus: WorkflowRunResult['status'] = 'COMPLETED';

    const steps = wf.steps.slice(0, Math.max(wf.steps.length, wf.maxSteps || 1));
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (!shouldRunStep(step.when, prevFailed, prevOutput)) {
        stepResults.push({ stepId: step.id, kind: step.kind, status: 'SKIPPED', output: '', costUsd: 0, tokens: 0 });
        continue;
      }
      this.deps.onStepEvent?.({ type: 'started', workflowId: wf.id, stepId: step.id, kind: step.kind, index: i + 1, total: steps.length });

      let status: StepExecResult['status'] = 'COMPLETED';
      let rawOutput = '';
      let stepCost = 0;
      let stepTokens = 0;

      if (step.kind === 'shell') {
        const cmd = interpolateTemplateVars(step.command ?? '', tplCtx);
        const res = await this.deps.execShell(cmd, { background: step.background, ...(effectivePolicy ? { sandboxPolicy: effectivePolicy } : {}) });
        rawOutput = res.output;
        if (res.decision === 'BLOCK' || res.decision === 'ASK') { status = 'BLOCKED'; finalStatus = 'BLOCKED'; }
        else if (typeof res.exitCode === 'number' && res.exitCode !== 0) { status = 'FAILED'; finalStatus = 'FAILED'; }
      } else if (step.kind === 'mcp') {
        if (!this.deps.mcpRegistry || !step.serverId || !step.toolName) {
          status = 'FAILED';
          rawOutput = 'MCP step missing mcpRegistry, serverId, or toolName.';
          finalStatus = 'FAILED';
        } else {
          const args = (interpolateArgs(step.args ?? {}, tplCtx) ?? {}) as Record<string, unknown>;
          const mcpRes = await this.deps.mcpRegistry.callTool(step.serverId, step.toolName, args, { dlpFirewall: this.deps.dlpFirewall });
          rawOutput = mcpRes.text || mcpRes.error || '';
          if (!mcpRes.ok) { status = 'FAILED'; finalStatus = 'FAILED'; }
        }
      } else {
        if (wf.maxBudgetUsd > 0 && totalCost >= wf.maxBudgetUsd) {
          status = 'BLOCKED';
          rawOutput = `Budget cap reached ($${totalCost.toFixed(4)} >= $${wf.maxBudgetUsd.toFixed(2)}).`;
          finalStatus = 'BLOCKED';
        } else if (!this.deps.runAgentStep) {
          status = 'FAILED';
          rawOutput = 'No agent step executor configured.';
          finalStatus = 'FAILED';
        } else {
          const prompt = interpolateTemplateVars(step.prompt ?? '', tplCtx);
          const agRes = await this.deps.runAgentStep({ prompt, role: step.role ?? 'coder', provider: step.provider, modelId: step.modelId, ...(step.thinkingLevel ? { thinkingLevel: step.thinkingLevel } : {}), isolation: wf.isolation });
          rawOutput = agRes.output;
          stepCost = agRes.costUsd;
          stepTokens = agRes.totalTokens;
          if (agRes.status === 'FAILED') { status = 'FAILED'; finalStatus = 'FAILED'; }
        }
      }

      const cleanOutput = this.deps.dlpFirewall.scrub(rawOutput).sanitizedText;
      totalCost += stepCost;
      totalTokens += stepTokens;
      stepOutputs[step.id] = cleanOutput;
      prevOutput = cleanOutput;
      prevFailed = status !== 'COMPLETED';
      stepResults.push({ stepId: step.id, kind: step.kind, status, output: cleanOutput, costUsd: stepCost, tokens: stepTokens });
      this.deps.onStepEvent?.({ type: 'completed', workflowId: wf.id, stepId: step.id, kind: step.kind, index: i + 1, total: steps.length, status });

      if (step.createReviewTasks && status === 'COMPLETED' && this.deps.tasksRepo && this.deps.projectId) {
        const titles = extractReviewTaskTitles(cleanOutput);
        for (const title of titles.length > 0 ? titles : [`Review ${wf.name} output`]) {
          const created = this.deps.tasksRepo.createTask({ projectId: this.deps.projectId, nodeId: opts.nodeId ?? null, title, sourceKind: 'automation', sourceId: wf.id });
          generatedTaskIds.push(created.id);
        }
      }
      if (status === 'BLOCKED') break;
    }

    const summary = stepResults.map((r) => `[${r.stepId}:${r.status}] ${r.output.slice(0, 180)}`).join('\n');
    return { status: finalStatus, summary, costUsd: totalCost, totalTokens, durationMs: Date.now() - started, stepResults, generatedTaskIds };
  }
}
