/**
 * @fileoverview Strict Coordinator mode: when Orchestrate is ON with a distinct Orchestrator model,
 * that model runs the live turn with a delegation-first toolset (read-only + MCP + sub-agent/swarm
 * + a capped `edit_file` escape hatch) while workers default to the Executor model.
 */
import type { NormalizedToolDefinition, ProviderId, ThinkingLevel } from '../../../../../../packages/shared-types/src/index.ts';
import type { StartTurnInput } from '../../../ipc/harness-contracts.ts';
import type { OrchestrationSettingsView } from '../../subagents/subagent-runner.ts';
import type { TargetBinding } from '../turn-finalizer.helper.ts';

/** Resolved model/tooling configuration for a single live turn. */
export interface CoordinatorTurnConfig {
  isStrictCoordinator: boolean;
  activeProvider: ProviderId;
  activeModelId: string;
  activeApiKeyId: string | null;
  activeThinkingLevel: ThinkingLevel;
  workerDefaultProvider: ProviderId;
  workerDefaultModelId: string;
  workerDefaultApiKeyId?: string | null;
}

/** Decides whether the Orchestrator model should run the live turn (Strict Coordinator) or the Executor. */
export function resolveCoordinatorTurnConfig(p: {
  input: StartTurnInput & { orchestrate?: boolean };
  target: TargetBinding;
  settings: OrchestrationSettingsView | undefined;
  quickChatOrchestrateEnabled?: boolean;
  quickChatActiveApiKeyId?: string | null;
  fallbackThinkingLevel: ThinkingLevel;
}): CoordinatorTurnConfig {
  const { input, target } = p;
  const enabled = Boolean(input.orchestrate ?? (input.mode === 'project' ? target.node?.orchestrateEnabled : p.quickChatOrchestrateEnabled));
  const orch = p.settings?.orchestration?.orchestrator as { provider?: ProviderId; modelId?: string; thinkingLevel?: ThinkingLevel; apiKeyId?: string | null } | undefined;
  const orchThinking: ThinkingLevel = orch?.thinkingLevel || 'auto';
  const executorApiKeyId = input.apiKeyId !== undefined
    ? input.apiKeyId
    : (input.mode === 'project' ? (target.node?.activeApiKeyId ?? null) : (p.quickChatActiveApiKeyId ?? null));
  const keyDiffers = Boolean(orch?.apiKeyId && orch.apiKeyId !== executorApiKeyId);
  const sameModel = !orch?.provider || !orch?.modelId
    || (orch.provider === target.provider && orch.modelId === target.modelId && orchThinking === p.fallbackThinkingLevel && !keyDiffers);
  const worker = { workerDefaultProvider: target.provider, workerDefaultModelId: target.modelId, workerDefaultApiKeyId: executorApiKeyId };
  if (enabled && !sameModel && orch?.provider && orch?.modelId) {
    return {
      isStrictCoordinator: true,
      activeProvider: orch.provider,
      activeModelId: orch.modelId,
      activeApiKeyId: orch.apiKeyId ?? (orch.provider === target.provider ? executorApiKeyId : null),
      activeThinkingLevel: orchThinking,
      ...worker,
    };
  }
  return {
    isStrictCoordinator: false, activeProvider: target.provider, activeModelId: target.modelId,
    activeApiKeyId: executorApiKeyId,
    activeThinkingLevel: p.fallbackThinkingLevel, ...worker,
  };
}

/** Local mutation/shell tools the Strict Coordinator must delegate instead of calling directly. */
export const STRICT_COORDINATOR_BLOCKED_TOOLS = new Set([
  'write_file', 'multi_edit', 'move_file', 'delete_file', 'run_shell', 'git_commit',
  'start_background_command', 'kill_background_task',
]);

/** Removes blocked mutation/shell tools; keeps read-only, memory, task, MCP, delegation, swarm, and `edit_file`. */
export function filterStrictCoordinatorTools(tools?: NormalizedToolDefinition[]): NormalizedToolDefinition[] | undefined {
  return tools?.filter((t) => !STRICT_COORDINATOR_BLOCKED_TOOLS.has(t.name));
}

/** Guard enforcing the Strict Coordinator's bounded direct-edit escape hatch. */
export interface CoordinatorEditGuard {
  check(args: Record<string, unknown>): string | null;
  recordSuccess(): void;
}

const countLines = (v: unknown): number => (typeof v === 'string' && v.length > 0 ? v.replace(/\r?\n$/, '').split(/\r?\n/).length : 0);

/** Creates a per-turn guard allowing at most `maxDirectEdits` successful `edit_file` calls of <= `maxChangedLines` lines. */
export function createCoordinatorEditGuard(maxDirectEdits = 2, maxChangedLines = 40): CoordinatorEditGuard {
  let used = 0;
  return {
    check(args) {
      if (used >= maxDirectEdits) return `Strict Coordinator direct-edit cap (${maxDirectEdits}) reached this turn. Delegate further changes via spawn_subagent (focused edits/commands) or spawn_swarm (parallel multi-file work).`;
      const lines = Math.max(countLines(args.oldText), countLines(args.newText), countLines(args.content));
      if (lines > maxChangedLines) return `edit_file is limited to ${maxChangedLines} changed lines in Strict Coordinator mode (got ${lines}). Delegate this change via spawn_subagent or spawn_swarm.`;
      return null;
    },
    recordSuccess() { used += 1; },
  };
}

/** Static (prefix-cache safe) system directive appended when Strict Coordinator mode is active. */
export const STRICT_COORDINATOR_SYSTEM_DIRECTIVE = [
  'Strict Coordinator mode: you are the Orchestrator. Plan, inspect, delegate, and review — do not do heavy coding yourself.',
  '- Use edit_file only for trivial single-file tweaks (max 2 per turn, <=40 changed lines). write_file, multi_edit, move_file, delete_file and run_shell are unavailable to you.',
  '- Use spawn_subagent for focused edits, shell commands, and tests (give a self-contained task and targetFiles; foreground by default). Several spawn_subagent calls in one step run in parallel only if isolation is "worktree" or their targetFiles are disjoint.',
  '- Use spawn_swarm (project mode) for parallel multi-file work; you are woken automatically when workers finish, fail, or conflict.',
  '- After workers report, review their summaries/edited files, then fix gaps via another delegation or finish.',
].join('\n');
