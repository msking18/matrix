# Input Token Optimization (Option A) — Design Spec

## Intent & Problem Statement
Matrix agent turns currently consume excessive input tokens due to five compounding factors:
1. **Quadratic Intra-Turn Tool Loop (`O(K^2)`):** `AgentTurnRunner` (`maxSteps = 25`) and `SubAgentRunner` (`maxSubAgentSteps = 6`) re-send all accumulated `messages[]` and tool schemas on every autonomous step.
2. **Disconnected & Mutating Prefix Cache:** `buildAgentMessages` omits `cacheBreakpoint: true` and embeds per-turn `@file`, `@skill`, `@mcp`, and attachment payloads inside `messages[0]` (`system`), breaking Anthropic/OpenRouter explicit cache breakpoints and invalidating Gemini/OpenAI implicit KV prefix caches whenever mentions change. Additionally, `AnthropicAdapter` drops `cacheBreakpoint` on `role: 'tool'` blocks, and `OpenRouterAdapter` drops `cacheBreakpoint` on Anthropic/Google routes.
3. **Unbounded Tool Outputs:** `run_shell` (up to 1 MiB), `read_file` (unguarded line lengths), `load_skill` (full `SKILL.md`), `list_capabilities` (every installed global/workspace skill), and `search_memory` (duplicate summaries + raw nodes) remain verbatim in `messages[]` for every subsequent step.
4. **48 KB Verbatim History & Unwired Small-Window Compactor:** `resolveProactiveHistoryCharLimit` retains up to `48,000` chars of raw prior turns—including stale code blocks that conflict with edited files on disk—and `@matrix/memory-bridge`'s `compactMessagesForTargetWindow` is not wired into `apps/desktop`.

## Goals, Non-Goals & Anti-Goals
- **Goals:**
  - Keep `messages[0]` (`system`) strictly byte-stable and activate `cacheBreakpoint: true` across static `system`, turn `user` prompt, and masked step boundaries (at most 3 breakpoints per request).
  - Bound raw tool outputs and deterministically mask bulky (`> 600` chars) non-error `role: 'tool'` observations older than the most recent 3 tool rounds into 1-line receipts on the wire.
  - Compress older eligible chat turns beyond the newest 2 turn pairs (`4` messages), lower default proactive history budget from `48,000` to `24,000` chars, and run `compactMessagesForTargetWindow` when `contextWindow <= 32,768`.
  - Add optional `query` / `limit` filtering to `list_capabilities` and deduplicate `search_memory` responses.
- **Non-Goals:**
  - Async background LLM summarization turns or provider-locked stateful session APIs (`cachedContents` handles, `/responses` `previous_response_id`).
  - Altering persisted SQLite transcripts (`node_turns`, `turn_events`)—all masking/compression applies strictly to wire `ChatMessage[]`.
- **Anti-Goals:**
  - Breaking cross-provider mid-DAG model hot-swapping, stripping `toolCallId` pairings, masking failed tool error diagnostics needed by 3-Strike governance, or exceeding Anthropic's 4-breakpoint `cache_control` cap.

## Constraints
- Node.js `>= 24.0.0` native TypeScript execution (`--experimental-strip-types`), zero external npm dependencies added.
- Strict modularity gate (`npm run check:modularity`): every `.ts`, `.js`, `.css`, and `.html` file across `packages/`, `apps/`, `scripts/`, and `tests/` must remain `<= 200` lines.
- Preserve `@google/genai` v1beta contract compliance (never `@google/generative-ai`).

## Approaches Considered
1. **Option A (Chosen): Byte-Stable Prefix Cache + Sliding Observation Masking + Deterministic Asymmetric History Pruning + Bounded Tool Payloads.** Pure deterministic transforms, zero extra LLM calls, 50–70% raw token reduction plus 75–90% cached-read discounts, higher response accuracy by removing stale code/stdout noise.
2. **Option B (Rejected): Async LLM Summarizer + Stateful Provider Cache APIs.** Adds background summarizer token/latency overhead, risks symbol hallucination, and couples turns to provider-specific session IDs that break DAG hot-swaps.
3. **Option C (Rejected): Stateless 1-Turn Window + `.ag-memory-mcp` Only.** Breaks natural multi-turn follow-ups (*"use the second option you mentioned"*).

## Architectural Design
1. **All-Adapter Prompt Caching, Tool-Loop Correctness & Telemetry (`@matrix/shared-types`, `@matrix/llm-gateway`):**
   - `LLMChatRequest.cacheKey?: string`: optional per-conversation/node cache affinity key passed from `AgentTurnRunner` (`target.scopeKey`) and `SubAgentRunner` (`subId`).
   - `AnthropicAdapter` (`buildAnthropicPayload`): (a) serialize `m.toolCalls` on `role: 'assistant'` messages into Anthropic `tool_use` content blocks (fixing a live multi-step tool-loop bug), and (b) attach `cache_control: { type: 'ephemeral' }` on `tool_result` blocks when `m.cacheBreakpoint === true`.
   - `OpenRouterAdapter` (`buildOpenRouterPayload`): convert messages (including `role: 'tool'`) with `m.cacheBreakpoint === true` to `[{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }]` when `request.modelId` targets `anthropic/*` or `google/*`, keeping plain strings for all other OpenRouter models.
   - `OpenAIAdapter` (`buildChatPayload`): forward `request.cacheKey` as `prompt_cache_key` to improve KV-cache replica routing across multi-step loops (`>= 1,024`-token prefixes).
   - `OpenAICompatAdapter` & `cloud-streams.ts` (DeepSeek, Groq, xAI, Mistral, Together, Cerebras): parse DeepSeek's top-level `usage.prompt_cache_hit_tokens` fallback when `prompt_tokens_details.cached_tokens` is absent so DeepSeek cache hits are accurately metered, and forward `request.cacheKey` as `x-grok-conv-id` header for `xai`.
   - `GeminiAdapter` & `UnifiedLocalAdapter` (Ollama, LM Studio, llama.cpp, vLLM): no adapter wire changes required—Gemini 2.5/3/4 implicit caching (`cachedContentTokenCount`) and local VRAM prefix KV caches activate automatically once `system` is byte-stable and tool masking is append-only; `buildStepWireMessages` preserves `toolCalls` and Gemini `thoughtSignature` untouched.
2. **System/User Split & Asymmetric History (`prompt-budget.ts`, `agent-turn-fallback.ts`):**
   - `messages[0]` (`system`, `cacheBreakpoint: true`) holds only `Mode`, tool availability guidance, `Step 0 Confidence Gate`, and `Rules`.
   - Hydrated `@file`, `@skill`, `@mcp`, and attachment metadata move into a `<turn_context>...</turn_context>` prefix on the turn's `user` message (`cacheBreakpoint: true`).
   - `resolveProactiveHistoryCharLimit` defaults to `24,000` chars (`10,000` on free-tier `groq`/`cerebras`). `trimHistoryToCharBudget` keeps the newest `4` messages verbatim and runs `compressOlderTurnContent` on older messages (replacing `> 12`-line fenced code blocks with file pointers and capping older assistant prose at `2,400` chars).
3. **Bounded Tool Outputs (`tool-output-budget.helper.ts`, `agent-tools-defs.ts`, `agent-tools-executor.ts`):**
   - `run_shell`: head+tail cap at `12,000` chars preserving JSON envelope and exit tail.
   - `read_file`: `500` chars/line cap + `20,000` total chars cap with continuation line hint.
   - `load_skill`: `8,000` chars cap.
   - `list_capabilities`: optional `{ query, limit }` filtering, `120`-char descriptions, default `25` skills cap with `totalSkills`/`omittedSkills` metadata.
   - `search_memory`: omit redundant `projectNodes` dump on empty query (when `projectSummary` already covers them) and cap node summaries at `600` chars.
4. **Sliding Observation Masking & Small-Window Downshift (`context-compactor.helper.ts`, `agent-turn-runner.ts`, `turn-runner-helpers.ts`, `subagent-runner.ts`):**
   - `buildStepWireMessages(messages, opts)` masks non-error `role: 'tool'` messages (`> 600` chars) from tool rounds older than the newest `3` rounds into deterministic 1-line receipts (`[toolName target — N lines (M chars) inspected in step S; re-run tool if exact lines are needed]`), preserving `toolCallId`, `toolName`, and assistant `toolCalls`/`thoughtSignature`.
   - Enforces at most `3` `cacheBreakpoint: true` markers (`system`, initial `user` turn message, and the latest masked `tool` message—or the latest `tool` message before masking starts on steps 1–3) so both short 2–4 step turns and long 10+ step turns maximize prefix cache reuse.
   - Applies `compactMessagesForTargetWindow` when discovered `contextWindow > 0 && contextWindow <= 32_768`.
