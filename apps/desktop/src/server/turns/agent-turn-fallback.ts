/**
 * @fileoverview Vault-warning fallback streamer, attachment validation, and rich
 * `@file` / `@skill` / `@mcp` prompt context hydration for live agent turns.
 */
import { readFileSync, statSync } from 'node:fs';
import type { ChatMessage, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { HarnessAttachmentInput, PersistedTurnView, StartTurnInput, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import { collectTriggeredRuleSkills, formatMatchedGlobRulesContext, formatScopedRulesContext } from '../customizations/rule-frontmatter.helper.ts';
import type { McpRegistryService, McpServerCatalogItem } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import { listExternalFolderEntries, resolveScopedReadPath } from '../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../workspace/workspace-settings-store.ts';
import { buildBoundedHistoryWithAnchors } from './context/prompt-budget.ts';
import { buildEpochManagedHistory, estimateTokens, type EffectiveContextBudget } from './context/context-window.helper.ts';
import { hydrateMentionedFolders, partitionFileAndFolderPaths } from './context/folder-context.helper.ts';
import { formatHydratedMentionedMcp, type McpToolRegistryLike } from './tools/agent-tools-mcp.helper.ts';
import { formatActiveMcpInstructions } from './guards/mcp-eager-tools.helper.ts';
import { formatAvailableMcpIndex, formatAvailableSkillsIndex } from './context/capabilities-prompt.helper.ts';
import { TASK_TOOL_GUIDE } from './tools/agent-tools-tasks.helper.ts';
import { STRICT_COORDINATOR_SYSTEM_DIRECTIVE } from './guards/strict-coordinator.helper.ts';
import { formatTaskTurnContext, type TurnTaskSummaryItem } from './runtime/turn-tasks-sync.helper.ts';
import type { FrozenCompactionEpoch } from './ledger/ledger-schema.ts';
export { validateHarnessAttachments } from './context/attachment-storage.helper.ts';

/** Execution metadata passed into {@link runFallbackTurnStream}. */
export interface FallbackContext {
  mode: 'project' | 'quick_chat'; provider: ProviderId; modelId: string; prompt: string; reason: string;
  targetTitle?: string; isTemporary?: boolean; attachments?: HarnessAttachmentInput[]; skills?: string[];
  mcpServerIds?: string[]; mcpCatalog?: McpServerCatalogItem[]; mcpRegistry?: Pick<McpRegistryService, 'listCatalog'>;
  signal?: AbortSignal;
}
/** Aggregated output and zero-cost warning outcome produced by {@link runFallbackTurnStream}. */
export interface FallbackTurnResult { content: string; reasoningText: string; inputTokens: number; outputTokens: number; warningCode: string; }
type StreamEmitter = (type: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;

const MAX_INJECT_FILE_BYTES = 24 * 1024;

/** Optional workspace/catalog references used to hydrate `@file`, `@skill`, and `@mcp` mentions. */
export interface MessageContextDeps {
  workspaceDir?: string; scanner?: CustomizationsScanner; skillsManager?: SkillsManagerService; mcpRegistry?: McpToolRegistryLike; toolsEnabled?: boolean;
  includeBuiltinMemory?: boolean;
  workspaceSettings?: { disabledRules?: string[]; disabledSkills?: string[]; disabledMcpServers?: string[]; disabledMcpTools?: string[]; folders?: WorkspaceFolderConfig } | null;
  maxHistoryChars?: number;
  maxRulesChars?: number;
  maxFolderContextChars?: number;
  quickChatWorkingDir?: string;
  scratchDir?: string;
  priorBranchContext?: string | null;
  priorBranchUpdatedAt?: string;
  maxHandoffChars?: number;
  contextBudget?: EffectiveContextBudget;
  activeTasks?: readonly TurnTaskSummaryItem[];
  thinkingVerbosity?: 'concise' | 'verbose';
  isStrictCoordinator?: boolean;
  coldResumeMessages?: ChatMessage[];
  modelSwapNotice?: string;
  frozenEpoch?: FrozenCompactionEpoch;
  onEpochComputed?: (epoch: FrozenCompactionEpoch | null) => void;
}

/** Returns the static prompt directive for optional phase markers and proportionate summaries. */
const PHASE_AND_SUMMARY_DIRECTIVE = 'Phase markers & summaries: Before a logical group of tool calls, you may emit `<phase>Short title</phase>` (e.g. `<phase>Inspecting auth flow</phase>`). Keep closing summaries proportionate: a 1-line confirmation for trivial tasks, or a concise bulleted summary highlighting key files for multi-step work.';
const TOOL_BATCHING_DIRECTIVE = 'Efficiency: Batch independent tool calls in a single response (multiple read_file/search_files/list_files calls run in parallel). Combine multiple edits to one file with multi_edit, and chain dependent shell checks with && instead of issuing one tiny tool call per step.';

/** Returns the system prompt directive controlling internal reasoning verbosity (`concise` vs `verbose`). */
export function formatThinkingVerbosityDirective(verbosity?: 'concise' | 'verbose'): string {
  return verbosity === 'verbose'
    ? 'Reasoning style (Verbose): Think thoroughly and explicitly through architecture, edge cases, and trade-offs before acting.'
    : 'Reasoning style (Concise): Keep internal thinking brief, focused, and action-oriented. Do not restate file contents or draft full files inside thoughts—move directly to tool calls and final output.';
}

function hydrateMentionedFiles(workspaceDir: string | undefined, filePaths: string[] | undefined, folders?: WorkspaceFolderConfig): string {
  if (!workspaceDir || !filePaths?.length) return '';
  const blocks: string[] = [];
  for (const rel of filePaths.slice(0, 6)) {
    try {
      const { abs, rel: scopedRel } = resolveScopedReadPath(workspaceDir, rel, folders);
      if (!statSync(abs).isFile()) continue;
      const snippet = readFileSync(abs, 'utf8').slice(0, MAX_INJECT_FILE_BYTES);
      blocks.push(`### @file ${scopedRel}\n\`\`\`\n${snippet}\n\`\`\``);
    } catch { /* skip unscoped or unreadable mentioned files */ }
  }
  return blocks.join('\n\n');
}

function hydrateMentionedSkills(deps: MessageContextDeps, skillNames: string[] | undefined): string {
  if (!skillNames?.length || !deps.scanner || !deps.skillsManager) return '';
  const disabled = new Set(deps.workspaceSettings?.disabledSkills ?? []);
  const all = deps.scanner.scanSkills().filter((s) => s.enabled !== false && !disabled.has(`${s.source}:${s.name}`)), blocks: string[] = [];
  for (const name of skillNames.slice(0, 6)) {
    const q = name.toLowerCase();
    const hit = all.find((s) => s.name.toLowerCase() === q) ?? all.find((s) => s.name.toLowerCase().includes(q));
    if (!hit) continue;
    try {
      const loaded = deps.skillsManager.readSkill({ skillPath: hit.skillPath });
      blocks.push(`### @skill ${loaded.name}\n${loaded.description}\n${loaded.body.slice(0, 16_000)}`);
    } catch { /* skip unreadable skill */ }
  }
  return blocks.join('\n\n');
}

function hydrateMentionedMcp(deps: MessageContextDeps, mcpIds: string[] | undefined): string {
  return formatHydratedMentionedMcp(deps.mcpRegistry, mcpIds, deps.workspaceSettings);
}

/** Builds system rules, hydrated `@file`/`@skill`/`@mcp` context, and bounded conversation history. */
export function buildAgentMessages(input: StartTurnInput, history: PersistedTurnView[], deps?: CustomizationsScanner | MessageContextDeps): ChatMessage[] {
  const ctx: MessageContextDeps = deps && 'scanRules' in deps ? { scanner: deps } : (deps ?? {});
  const includeBuiltinMemory = ctx.includeBuiltinMemory !== false;
  const rawRules = ctx.scanner?.scanRules() ?? [];
  const disabledRules = new Set(ctx.workspaceSettings?.disabledRules ?? []);
  const filteredRules = ((input.mode === 'quick_chat' || !ctx.workspaceDir) ? rawRules.filter((r) => r.scope !== 'WORKSPACE') : rawRules)
    .filter((r) => r.enabled !== false && !disabledRules.has(`${r.scope}:${r.sourceName}`));
  const partitioned = input.mode === 'project'
    ? partitionFileAndFolderPaths(ctx.workspaceDir, input.filePaths, input.folderPaths, ctx.workspaceSettings?.folders)
    : { files: input.filePaths ?? [], folders: input.folderPaths ?? [] };
  const rules = formatScopedRulesContext(filteredRules, {
    mode: input.mode,
    activePaths: [],
    maxChars: ctx.maxRulesChars ?? 24_000,
  });
  const activePaths = [...partitioned.files, ...partitioned.folders];
  const matchedGlobRules = formatMatchedGlobRulesContext(filteredRules, {
    mode: input.mode,
    activePaths,
  });
  const filesCtx = input.mode === 'project' ? hydrateMentionedFiles(ctx.workspaceDir, partitioned.files, ctx.workspaceSettings?.folders) : '';
  const foldersCtx = input.mode === 'project'
    ? hydrateMentionedFolders(ctx.workspaceDir ?? '', partitioned.folders, ctx.workspaceSettings?.folders, ctx.maxFolderContextChars !== undefined ? { maxTotalChars: ctx.maxFolderContextChars } : undefined).join('\n\n')
    : '';
  const alwaysRuleSkills = collectTriggeredRuleSkills(filteredRules, { mode: input.mode, activePaths: [] });
  const alwaysRuleKeys = new Set(alwaysRuleSkills.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const globRuleSkills = collectTriggeredRuleSkills(filteredRules, { mode: input.mode, activePaths })
    .filter((s) => !alwaysRuleKeys.has(s.trim().toLowerCase()));
  const alwaysSkillsCtx = hydrateMentionedSkills(ctx, alwaysRuleSkills);
  const mergedSkillNames: string[] = [];
  const seenSkillKeys = new Set<string>(alwaysRuleKeys);
  for (const s of [...(input.skillNames ?? []), ...globRuleSkills]) {
    const trimmed = s.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seenSkillKeys.has(key)) continue;
    seenSkillKeys.add(key);
    mergedSkillNames.push(trimmed);
  }
  const skillsCtx = hydrateMentionedSkills(ctx, mergedSkillNames);
  const mcpCtx = hydrateMentionedMcp(ctx, input.mcpServerIds);
  const mcpInstr = formatActiveMcpInstructions(ctx.mcpRegistry, ctx.workspaceSettings, input.mcpServerIds);
  const availableSkills = ctx.toolsEnabled !== false
    ? formatAvailableSkillsIndex(ctx.scanner, { mode: input.mode, disabledSkills: ctx.workspaceSettings?.disabledSkills })
    : '';
  const availableMcp = ctx.toolsEnabled !== false
    ? formatAvailableMcpIndex(ctx.mcpRegistry, { mode: input.mode, workspaceSettings: ctx.workspaceSettings })
    : '';
  const extEntries = input.mode === 'project' ? listExternalFolderEntries(ctx.workspaceSettings?.folders) : [];
  const projectToolGuide = [
    'Tools: inspect with read_file, list_files, search_files; mutate with edit_file (targeted unique-match patch), multi_edit (atomic multi-hunk patch), write_file (new files or full rewrites), move_file, and delete_file (all capture fail-closed pre-edit snapshots).',
    'Edit best practices: read existing files before modifying; prefer edit_file or multi_edit over write_file for targeted edits, and use move_file/delete_file instead of shell mv/rm.',
    'Shell & background tasks: run_shell executes commands via the Tier-4 AST sandbox; use start_background_command, check_background_task, and kill_background_task for long-running processes.',
    `Capabilities & MCP: list_capabilities inspects tools, skills, and MCP servers; inspect_mcp_tool inspects a pinned MCP tool schema, call_mcp_tool executes an enabled MCP tool, and read_mcp_resource reads an MCP resource URI; load_skill loads a SKILL.md guide; inspect_attachment inspects attached files/images.${includeBuiltinMemory ? ' Use search_memory, get_file_memories, check_dead_ends, save_project_memory, and record_dead_end for persistent architectural memory.' : ''}`,
    ...(includeBuiltinMemory ? ['Memory freshness: after scaffolding a project, adding dependencies/scripts, changing architecture, or completing a multi-file task, call save_project_memory to update baseline architecture notes (tech-stack, project-structure, build-run) and save a concise Session Log.'] : []),
    'Sub-agents: spawn_subagent delegates bounded child tasks (synchronous by default: returns FINAL status & editedFiles; pass background: true for async; sub-agents automatically send completion confirmations back); manage them with check_subagent, cancel_subagent, and revert_subagent. Never fabricate tool outputs; invoke tools directly.',
    ...(extEntries.length > 0 ? [`External folders attached (virtual alias -> real OS path; file tools accept either the real OS path or @ext/<tag>/..., while run_shell MUST use the real OS path): ${extEntries.map((e) => `@ext/${e.tag} -> ${e.root}`).join('; ')}.`] : []),
    ...(ctx.scratchDir ? [`Scratch directory for temporary scripts/artifacts: ${ctx.scratchDir} (use this for one-off temp work so the project tree stays clean).`] : []),
  ].join('\n');
  const quickChatToolList = includeBuiltinMemory
    ? 'inspect_attachment, load_skill, list_capabilities, inspect_mcp_tool, call_mcp_tool, read_mcp_resource, search_memory, set_tasks, update_task, list_tasks, start_background_command, check_background_task, kill_background_task, spawn_subagent, check_subagent, cancel_subagent'
    : 'inspect_attachment, load_skill, list_capabilities, inspect_mcp_tool, call_mcp_tool, read_mcp_resource, set_tasks, update_task, list_tasks, start_background_command, check_background_task, kill_background_task, spawn_subagent, check_subagent, cancel_subagent';
  const sys = [
    `Mode: ${input.mode}${input.mode === 'quick_chat' ? ' (sandboxed · permission-gated)' : ''}. Platform: ${process.platform}${process.platform === 'win32' ? ' (run_shell uses cmd.exe — avoid bash/PowerShell-only syntax like `;` chaining, `export VAR=`, or single-quoted args, do not use `timeout /t` since stdin is non-interactive, pass real OS paths instead of `@ext/` aliases, and chain dependent commands with && instead of ;)' : ''}.`,
    input.mode === 'project'
      ? (ctx.toolsEnabled === false
        ? 'Tool calling is UNAVAILABLE for this model in chat-only mode. NEVER claim you created, edited, or ran files or tools; inform the user this model lacks tool support and suggest switching to a tool-capable model.'
        : projectToolGuide)
      : `You are in an isolated Quick Chat (Platform: ${process.platform}) with no project workspace attached. File operations (read_file, list_files, search_files, write_file, edit_file, multi_edit, move_file, delete_file) and run_shell execution are gated by explicit user approval; the default scratch folder is ${ctx.quickChatWorkingDir || 'Matrix temp folder'} unless the user specifies an exact folder path (pass targetDir). Also available: ${quickChatToolList}. Prefer edit_file/multi_edit over write_file for targeted patches. Never assume an attached codebase or fabricate tool outputs.`,
    ctx.toolsEnabled === false ? '' : TASK_TOOL_GUIDE,
    ctx.toolsEnabled === false || !ctx.isStrictCoordinator ? '' : STRICT_COORDINATOR_SYSTEM_DIRECTIVE,
    ctx.toolsEnabled === false ? '' : formatThinkingVerbosityDirective(ctx.thinkingVerbosity),
    ctx.toolsEnabled === false ? '' : PHASE_AND_SUMMARY_DIRECTIVE,
    ctx.toolsEnabled === false ? '' : TOOL_BATCHING_DIRECTIVE,
    availableSkills,
    availableMcp,
    alwaysSkillsCtx ? `Rule-Required Skill Instructions:\n${alwaysSkillsCtx}` : '',
    rules ? `Rules:\n${rules}` : '',
  ].filter(Boolean).join('\n\n');
  let past: ChatMessage[];
  let pendingUserHandoff = '';
  if (ctx.coldResumeMessages && ctx.coldResumeMessages.length > 0 && ctx.maxHistoryChars === undefined) {
    past = ctx.coldResumeMessages;
  } else if (ctx.contextBudget && ctx.maxHistoryChars === undefined) {
    const epoch = buildEpochManagedHistory({ history, budget: ctx.contextBudget, systemTokens: estimateTokens(sys), ...(ctx.frozenEpoch ? { frozenEpoch: ctx.frozenEpoch } : {}) });
    if (epoch.nextFrozenEpoch !== undefined) ctx.onEpochComputed?.(epoch.nextFrozenEpoch);
    past = epoch.messages;
    const rawHandoff = ctx.priorBranchContext?.trim() ?? '';
    if (rawHandoff) {
      const cap = ctx.maxHandoffChars ?? 1600;
      const handoff = rawHandoff.length <= cap ? rawHandoff : `${rawHandoff.slice(0, Math.max(0, cap - 1)).trimEnd()}…`;
      const handoffBlock = `<prior_branch_context>\n${handoff}\n</prior_branch_context>`;
      const firstUser = past.findIndex((m) => m.role === 'user');
      if (firstUser >= 0) past[firstUser] = { ...past[firstUser]!, content: `${handoffBlock}\n\n${past[firstUser]!.content}`, cacheBreakpoint: true };
      else pendingUserHandoff = handoffBlock;
    }
  } else {
    ({ past, pendingUserHandoff } = buildBoundedHistoryWithAnchors({
      history,
      maxHistoryChars: ctx.maxHistoryChars,
      priorBranchContext: ctx.priorBranchContext,
      priorBranchUpdatedAt: ctx.priorBranchUpdatedAt,
      maxHandoffChars: ctx.maxHandoffChars,
    }));
  }
  const turnContext = [
    pendingUserHandoff,
    !ctx.coldResumeMessages?.length && ctx.modelSwapNotice ? ctx.modelSwapNotice : '',
    input.skillNames?.length ? `Pinned skills: ${input.skillNames.join(', ')}` : '',
    skillsCtx ? `Skill Instructions:\n${skillsCtx}` : '',
    partitioned.files.length ? `Mentioned files: ${partitioned.files.join(', ')}` : '',
    filesCtx ? `File Context:\n${filesCtx}` : '',
    partitioned.folders.length ? `Mentioned folders: ${partitioned.folders.map((f) => `${f}/`).join(', ')}` : '',
    foldersCtx ? `Folder Context (structure only; use read_file to inspect file contents):\n${foldersCtx}` : '',
    matchedGlobRules ? `Active Scoped Rules (matched by mentioned files/folders):\n${matchedGlobRules}` : '',
    mcpCtx ? `Attached MCP Servers:\n${mcpCtx}` : '',
    mcpInstr ? `MCP Server Instructions:\n${mcpInstr}` : '',
    formatTaskTurnContext(ctx.activeTasks),
    input.attachments?.length ? `Attachments: ${input.attachments.map((a) => `${a.name} (${a.kind}, ${a.sizeBytes}B)`).join(', ')}` : '',
  ].filter(Boolean).join('\n\n');
  const imageAttachments = (input.attachments ?? [])
    .filter((a): a is HarnessAttachmentInput & { contentBase64: string } => a.kind === 'image' && typeof a.contentBase64 === 'string' && a.contentBase64.length > 0)
    .map((a) => ({ kind: 'image' as const, name: a.name, mimeType: a.mimeType ?? 'image/png', contentBase64: a.contentBase64 }));
  const userContent = turnContext ? `<turn_context>\n${turnContext}\n</turn_context>\n\n${input.prompt.trim()}` : input.prompt.trim();
  const userMsg = {
    role: 'user' as const,
    content: userContent,
    ...(imageAttachments.length ? { attachments: imageAttachments } : {}),
    cacheBreakpoint: true,
  } as ChatMessage;
  return [{ role: 'system', content: sys, cacheBreakpoint: true }, ...past, userMsg];
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) { const err = new Error('Turn aborted by user.'); err.name = 'AbortError'; throw err; }
}

/**
 * Emits a clear, zero-cost Vault/runtime warning when no active API key is sealed
 * (or local inference runtime is offline), without recording fake spend or simulation answers.
 */
export async function runFallbackTurnStream(ctx: FallbackContext, emit: StreamEmitter): Promise<FallbackTurnResult> {
  assertNotAborted(ctx.signal);
  const isLocalOffline = /local runtime/i.test(ctx.reason);
  const warningCode = isLocalOffline ? 'LOCAL_RUNTIME_OFFLINE' : 'NO_VAULT_KEY';
  const reasoningText = `Checked Vault & local runtime availability for ${ctx.provider}/${ctx.modelId}: ${ctx.reason}.\n`;
  emit('thought_delta', { text: reasoningText });
  emit('status', { state: warningCode, message: ctx.reason });
  await Promise.resolve();
  assertNotAborted(ctx.signal);

  const content = isLocalOffline
    ? `⚠️ **Local Runtime Offline** — Could not reach \`${ctx.provider}\` for model \`${ctx.modelId}\` (${ctx.reason}). Start your local inference server or switch to a cloud model with a sealed Vault key.`
    : `⚠️ **No API Keys Added to Vault** — No active API key is configured for \`${ctx.provider}\` (${ctx.reason}). Open **Vault & MCP (Ctrl+4)** to seal an API key, or switch to a live local model in Ollama.`;
  emit('assistant_delta', { text: content });
  return { content, reasoningText, inputTokens: 0, outputTokens: 0, warningCode };
}
