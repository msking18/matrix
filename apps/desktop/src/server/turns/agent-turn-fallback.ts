/**
 * @fileoverview Vault-warning fallback streamer, attachment validation, and rich
 * `@file` / `@skill` / `@mcp` prompt context hydration for live agent turns.
 */
import { readFileSync, statSync } from 'node:fs';
import type { ChatMessage, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { HarnessAttachmentInput, PersistedTurnView, StartTurnInput, TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import type { McpRegistryService, McpServerCatalogItem } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import { resolveScopedReadPath } from '../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../workspace/workspace-settings-store.ts';
import { buildBoundedHistoryWithAnchors } from './prompt-budget.ts';
import { hydrateMentionedFolders, partitionFileAndFolderPaths } from './folder-context.helper.ts';
import { formatHydratedMentionedMcp, type McpToolRegistryLike } from './agent-tools-mcp.helper.ts';
import { formatActiveMcpInstructions } from './mcp-eager-tools.helper.ts';
import { TASK_TOOL_GUIDE } from './agent-tools-tasks.helper.ts';

/** Execution metadata passed into {@link runFallbackTurnStream}. */
export interface FallbackContext {
  mode: 'project' | 'impromptu'; provider: ProviderId; modelId: string; prompt: string; reason: string;
  targetTitle?: string; isTemporary?: boolean; attachments?: HarnessAttachmentInput[]; skills?: string[];
  mcpServerIds?: string[]; mcpCatalog?: McpServerCatalogItem[]; mcpRegistry?: Pick<McpRegistryService, 'listCatalog'>;
  signal?: AbortSignal;
}
/** Aggregated output and zero-cost warning outcome produced by {@link runFallbackTurnStream}. */
export interface FallbackTurnResult { content: string; reasoningText: string; inputTokens: number; outputTokens: number; warningCode: string; }
type StreamEmitter = (type: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => void;

const MAX_TEXT = 2 * 1024 * 1024, MAX_BIN = 4 * 1024 * 1024, MAX_INJECT_FILE_BYTES = 24 * 1024;

/** Validates per-attachment byte limits (`<= 2 MiB` text, `<= 4 MiB` binary). */
export function validateHarnessAttachments(atts: StartTurnInput['attachments']): void {
  for (const a of atts ?? []) {
    const isText = a.kind === 'text' || (a.textContent !== undefined && a.contentBase64 === undefined && a.kind !== 'image');
    const limit = isText ? MAX_TEXT : MAX_BIN;
    const raw = a.textContent !== undefined ? Buffer.byteLength(a.textContent, 'utf8') : a.contentBase64 !== undefined ? Buffer.from(a.contentBase64, 'base64').byteLength : 0;
    if (!Number.isFinite(a.sizeBytes) || a.sizeBytes < 0 || a.sizeBytes > limit || raw > limit) {
      throw new Error(`Attachment "${a.name}" exceeds ${isText ? '2 MiB text' : '4 MiB binary'} limit.`);
    }
  }
}

/** Optional workspace/catalog references used to hydrate `@file`, `@skill`, and `@mcp` mentions. */
export interface MessageContextDeps {
  workspaceDir?: string; scanner?: CustomizationsScanner; skillsManager?: SkillsManagerService; mcpRegistry?: McpToolRegistryLike; toolsEnabled?: boolean;
  confidenceGate?: { enabled: boolean; thresholdPct: number };
  workspaceSettings?: { disabledRules?: string[]; disabledSkills?: string[]; disabledMcpServers?: string[]; disabledMcpTools?: string[]; folders?: WorkspaceFolderConfig } | null;
  maxHistoryChars?: number;
  maxRulesChars?: number;
  maxFolderContextChars?: number;
  impromptuWorkingDir?: string;
  priorBranchContext?: string | null;
  priorBranchUpdatedAt?: string;
  maxHandoffChars?: number;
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
  for (const name of skillNames.slice(0, 4)) {
    const q = name.toLowerCase();
    const hit = all.find((s) => s.name.toLowerCase() === q) ?? all.find((s) => s.name.toLowerCase().includes(q));
    if (!hit) continue;
    try {
      const loaded = deps.skillsManager.readSkill({ skillPath: hit.skillPath });
      blocks.push(`### @skill ${loaded.name}\n${loaded.description}\n${loaded.body.slice(0, 4096)}`);
    } catch { /* skip unreadable skill */ }
  }
  return blocks.join('\n\n');
}

function hydrateMentionedMcp(deps: MessageContextDeps, mcpIds: string[] | undefined): string {
  return formatHydratedMentionedMcp(deps.mcpRegistry, mcpIds, deps.workspaceSettings);
}

function formatRulesContext(rules: ReturnType<CustomizationsScanner['scanRules']>, maxChars = 6000): string {
  const parts: string[] = [];
  let total = 0;
  for (const r of rules.slice(0, 12)) {
    const body = (r.content || r.preview).trim().slice(0, Math.min(800, maxChars));
    const entry = `[${r.scope}:${r.sourceName}]\n${body}`;
    if (total + entry.length > maxChars && parts.length > 0) break;
    parts.push(entry);
    total += entry.length;
  }
  return parts.join('\n\n');
}

/** Builds system rules, hydrated `@file`/`@skill`/`@mcp` context, and bounded conversation history. */
export function buildAgentMessages(input: StartTurnInput, history: PersistedTurnView[], deps?: CustomizationsScanner | MessageContextDeps): ChatMessage[] {
  const ctx: MessageContextDeps = deps && 'scanRules' in deps ? { scanner: deps } : (deps ?? {});
  const rawRules = ctx.scanner?.scanRules() ?? [];
  const disabledRules = new Set(ctx.workspaceSettings?.disabledRules ?? []);
  const filteredRules = ((input.mode === 'impromptu' || !ctx.workspaceDir) ? rawRules.filter((r) => r.scope !== 'WORKSPACE') : rawRules)
    .filter((r) => r.enabled !== false && !disabledRules.has(`${r.scope}:${r.sourceName}`));
  const rules = formatRulesContext(filteredRules, ctx.maxRulesChars);
  const partitioned = input.mode === 'project'
    ? partitionFileAndFolderPaths(ctx.workspaceDir, input.filePaths, input.folderPaths, ctx.workspaceSettings?.folders)
    : { files: input.filePaths ?? [], folders: input.folderPaths ?? [] };
  const filesCtx = input.mode === 'project' ? hydrateMentionedFiles(ctx.workspaceDir, partitioned.files, ctx.workspaceSettings?.folders) : '';
  const foldersCtx = input.mode === 'project'
    ? hydrateMentionedFolders(ctx.workspaceDir ?? '', partitioned.folders, ctx.workspaceSettings?.folders, ctx.maxFolderContextChars !== undefined ? { maxTotalChars: ctx.maxFolderContextChars } : undefined).join('\n\n')
    : '';
  const skillsCtx = hydrateMentionedSkills(ctx, input.skillNames);
  const mcpCtx = hydrateMentionedMcp(ctx, input.mcpServerIds);
  const mcpInstr = formatActiveMcpInstructions(ctx.mcpRegistry, ctx.workspaceSettings, input.mcpServerIds);
  const gatePrompt = ctx.confidenceGate?.enabled
    ? `Step 0 Confidence Gate (${ctx.confidenceGate.thresholdPct}%): Before invoking any mutating, shell, or sub-agent tool on an ambiguous or multi-approach request, assess your confidence (0-100%). If confidence < ${ctx.confidenceGate.thresholdPct}% or multiple valid architectural approaches exist, DO NOT call mutating tools; reply immediately starting with "CLARIFICATION_REQUIRED:" followed by concise numbered questions/options.`
    : '';
  const projectToolGuide = [
    'Tools: inspect with read_file, list_files, search_files; mutate with edit_file (targeted unique-match patch), multi_edit (atomic multi-hunk patch), write_file (new files or full rewrites), move_file, and delete_file (all capture fail-closed pre-edit snapshots).',
    'Edit best practices: read existing files before modifying; prefer edit_file or multi_edit over write_file for targeted edits, and use move_file/delete_file instead of shell mv/rm.',
    'Shell & background tasks: run_shell executes commands via the Tier-4 AST sandbox; use start_background_command, check_background_task, and kill_background_task for long-running processes.',
    'Capabilities, MCP & memory: list_capabilities inspects tools, skills, and MCP servers; inspect_mcp_tool inspects a pinned MCP tool schema, call_mcp_tool executes an enabled MCP tool, and read_mcp_resource reads an MCP resource URI; load_skill loads a SKILL.md guide; inspect_attachment inspects attached files/images; use search_memory, get_file_memories, check_dead_ends, save_project_memory, and record_dead_end for persistent architectural memory.',
    'Sub-agents: spawn_subagent delegates bounded child tasks (synchronous by default: returns FINAL status & editedFiles; pass background: true for async; sub-agents automatically send completion confirmations back); manage them with check_subagent, cancel_subagent, and revert_subagent. Never fabricate tool outputs; invoke tools directly.',
  ].join('\n');
  const sys = [
    `Mode: ${input.mode}${input.mode === 'impromptu' ? ' (sandboxed · permission-gated)' : ''}. Platform: ${process.platform}.`,
    input.mode === 'project'
      ? (ctx.toolsEnabled === false
        ? 'Tool calling is UNAVAILABLE for this model in chat-only mode. NEVER claim you created, edited, or ran files or tools; inform the user this model lacks tool support and suggest switching to a tool-capable model.'
        : projectToolGuide)
      : `You are in an isolated Impromptu chat (Platform: ${process.platform}) with no project workspace attached. File operations (read_file, list_files, search_files, write_file, edit_file, multi_edit, move_file, delete_file) and run_shell execution are gated by explicit user approval; the default folder is the Matrix temp folder (${ctx.impromptuWorkingDir || 'Matrix temp folder'}) unless the user specifies an exact folder path (pass targetDir). Also available: inspect_attachment, load_skill, list_capabilities, inspect_mcp_tool, call_mcp_tool, read_mcp_resource, search_memory, set_tasks, update_task, list_tasks. Prefer edit_file/multi_edit over write_file for targeted patches. Never assume an attached codebase or fabricate tool outputs.`,
    ctx.toolsEnabled === false ? '' : TASK_TOOL_GUIDE,
    gatePrompt,
    rules ? `Rules:\n${rules}` : '',
  ].filter(Boolean).join('\n\n');
  const { past, pendingUserHandoff } = buildBoundedHistoryWithAnchors({
    history,
    maxHistoryChars: ctx.maxHistoryChars,
    priorBranchContext: ctx.priorBranchContext,
    priorBranchUpdatedAt: ctx.priorBranchUpdatedAt,
    maxHandoffChars: ctx.maxHandoffChars,
  });
  const turnContext = [
    pendingUserHandoff,
    input.skillNames?.length ? `Pinned skills: ${input.skillNames.join(', ')}` : '',
    skillsCtx ? `Skill Instructions:\n${skillsCtx}` : '',
    partitioned.files.length ? `Mentioned files: ${partitioned.files.join(', ')}` : '',
    filesCtx ? `File Context:\n${filesCtx}` : '',
    partitioned.folders.length ? `Mentioned folders: ${partitioned.folders.map((f) => `${f}/`).join(', ')}` : '',
    foldersCtx ? `Folder Context (structure only; use read_file to inspect file contents):\n${foldersCtx}` : '',
    mcpCtx ? `Attached MCP Servers:\n${mcpCtx}` : '',
    mcpInstr ? `MCP Server Instructions:\n${mcpInstr}` : '',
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
