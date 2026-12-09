/** @fileoverview Slash `/mcp:<server>:<prompt>` parser and `mcp:getPrompt` expansion helper for the Node Harness composer. */
import { collectSubmitMentions } from './harness-composer-mentions.js';

const MCP_SLASH_RE = /^\/mcp:([^:\s]+):([^\s]+)(?:\s+([\s\S]+))?$/i;
const KV_TOKEN_RE = /^([A-Za-z0-9_.-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))(?:\s+|$)/;

function findPromptMeta(ctx, serverId, promptName) {
  const servers = ctx?.state?.mcpServers?.length ? ctx.state.mcpServers : (ctx?.state?.customizations?.mcpServers || []);
  const srv = servers.find((s) => s?.serverId === serverId);
  return srv?.prompts?.find((p) => p?.name === promptName);
}

/** Parses `/mcp:<serverId>:<promptName> [key=value ... | free text]` into structured prompt arguments. */
export function parseMcpSlashCommand(prompt, ctx) {
  const m = String(prompt || '').trim().match(MCP_SLASH_RE);
  if (!m) return null;
  const serverId = m[1].trim(), promptName = m[2].trim();
  let rest = (m[3] || '').trim();
  const args = {};
  while (rest) {
    const kv = rest.match(KV_TOKEN_RE);
    if (!kv) break;
    args[kv[1]] = kv[2] ?? kv[3] ?? kv[4] ?? '';
    rest = rest.slice(kv[0].length).trimStart();
  }
  let extraText = rest.trim();
  if (extraText && Object.keys(args).length === 0) {
    const meta = findPromptMeta(ctx, serverId, promptName);
    if (Array.isArray(meta?.arguments) && meta.arguments.length === 1 && meta.arguments[0]?.name) {
      args[meta.arguments[0].name] = extraText;
      extraText = '';
    }
  }
  return { serverId, promptName, arguments: args, extraText };
}

function extractPromptText(res) {
  if (typeof res?.text === 'string' && res.text.trim()) return res.text.trim();
  if (Array.isArray(res?.messages)) {
    const joined = res.messages.map((msg) => {
      if (typeof msg === 'string') return msg;
      if (typeof msg?.content === 'string') return msg.content;
      if (typeof msg?.content?.text === 'string') return msg.content.text;
      if (typeof msg?.text === 'string') return msg.text;
      return '';
    }).filter(Boolean).join('\n\n');
    if (joined.trim()) return joined.trim();
  }
  return typeof res?.description === 'string' ? res.description.trim() : '';
}

/** Resolves a `/mcp:<serverId>:<promptName>` command via `mcp:getPrompt` IPC. */
export async function expandMcpSlashPrompt(prompt, ctx) {
  const parsed = parseMcpSlashCommand(prompt, ctx);
  if (!parsed) return null;
  if (typeof ctx?.invokeIpc !== 'function') throw new Error('MCP prompt expansion requires IPC context.');
  const res = await ctx.invokeIpc('mcp:getPrompt', {
    serverId: parsed.serverId,
    name: parsed.promptName,
    ...(Object.keys(parsed.arguments).length ? { arguments: parsed.arguments } : {}),
  });
  if (!res || res.ok === false) throw new Error(res?.error || `Failed to fetch MCP prompt ${parsed.serverId}:${parsed.promptName}.`);
  const base = extractPromptText(res);
  const promptText = [base, parsed.extraText].filter(Boolean).join('\n\n').trim();
  if (!promptText) throw new Error(`MCP prompt ${parsed.serverId}:${parsed.promptName} returned empty text.`);
  return { serverId: parsed.serverId, promptName: parsed.promptName, promptText };
}

/** Submits a composer prompt, expanding `/mcp:<server>:<prompt>` via `mcp:getPrompt` when present. */
export function submitComposerWithMcpSlash({ prompt, concurrencyMode, confIn, thinkSel, orchestrate, mentionsArgs, attachments, ctx, onSubmit }) {
  const rawStr = confIn?.value?.trim() ?? '', rawConf = rawStr === '' ? undefined : Number(rawStr);
  const confidencePct = rawConf !== undefined && Number.isFinite(rawConf) ? Math.min(100, Math.max(0, rawConf)) : undefined;
  const basePayload = (finalPrompt, extraMcpIds = []) => {
    const mentions = collectSubmitMentions(finalPrompt, mentionsArgs);
    return {
      prompt: finalPrompt,
      ...(concurrencyMode ? { concurrencyMode } : {}),
      ...(confidencePct !== undefined ? { confidencePct } : {}),
      thinkingLevel: thinkSel.value || 'auto',
      ...(orchestrate ? { orchestrate: true } : {}),
      ...mentions,
      mcpServerIds: [...new Set([...mentions.mcpServerIds, ...extraMcpIds])],
      attachments: [...attachments],
    };
  };
  if (!MCP_SLASH_RE.test(prompt.trim())) {
    void onSubmit?.(basePayload(prompt));
    return;
  }
  void expandMcpSlashPrompt(prompt, ctx)
    .then((exp) => { if (exp) void onSubmit?.(basePayload(exp.promptText, [exp.serverId])); })
    .catch((err) => { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); });
}
