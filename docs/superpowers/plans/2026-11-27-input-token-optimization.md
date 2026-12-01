# Input Token Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce Matrix input token consumption by 50–70% and activate cross-step prompt caching without degrading multi-turn or multi-step reasoning quality.

**Architecture:** Split `buildAgentMessages` into a byte-stable `system` prefix (`cacheBreakpoint: true`) and a turn-scoped `<turn_context>` `user` block; upgrade `@matrix/llm-gateway` adapters (Anthropic `tool_use` + `tool_result` cache breakpoints, OpenRouter `anthropic/*` & `google/*` cache pass-through, OpenAI `prompt_cache_key`, xAI `x-grok-conv-id`, DeepSeek `prompt_cache_hit_tokens` telemetry); bound noisy tool executor outputs; compress older chat turns asymmetrically; and apply non-destructive sliding tool-observation masking (`buildStepWireMessages`) across `AgentTurnRunner`, synthesis/wrap-up helpers, and `SubAgentRunner`.

**Tech Stack:** Node.js `>= 24.0.0` native TypeScript (`--experimental-strip-types`), `node:test`, `node:assert/strict`, `@matrix/llm-gateway`, `@matrix/memory-bridge`.

**Spec:** `docs/superpowers/specs/2026-11-27-input-token-optimization-design.md`

## Global Constraints

- Node.js `>= 24.0.0` native TypeScript execution (`--experimental-strip-types`), zero external npm dependencies added.
- Strict modularity gate (`npm run check:modularity`): every `.ts`, `.js`, `.css`, and `.html` file across `packages/`, `apps/`, `scripts/`, and `tests/` must remain `<= 200` lines.
- Preserve `@google/genai` v1beta contract compliance (never `@google/generative-ai`).
- Persisted SQLite transcripts (`node_turns`, `turn_events`) remain untouched; compression and observation masking apply strictly to wire `ChatMessage[]`.

## Review Focus

1. **Anthropic >4 `cache_control` HTTP 400 rejection & missing `tool_use` blocks:** `buildStepWireMessages` must clear stale `cacheBreakpoint` flags and emit at most `3` breakpoints (`system`, initial `user` turn message, and one rolling `tool` message), and `buildAnthropicPayload` must serialize `m.toolCalls` on `role: 'assistant'` messages into `tool_use` blocks so multi-step Anthropic tool loops never HTTP 400.
2. **OpenRouter OSS/OpenAI multipart `system` rejection:** `buildOpenRouterPayload` must only expand `cacheBreakpoint` into `cache_control` array blocks when `request.modelId` matches `/^(anthropic|google)\//i`, preserving plain string `content` for all other OpenRouter models.
3. **DeepSeek `prompt_cache_hit_tokens` under-reporting:** `OpenAICompatAdapter` and `streamOpenAICompatChat` must fall back to top-level `usage.prompt_cache_hit_tokens` when `prompt_tokens_details.cached_tokens` is absent so DeepSeek cache reads are credited properly.
4. **3-Strike governance blindness & Gemini `thoughtSignature` preservation:** `buildStepWireMessages` must never mask failed tool outputs (`/^Error:/i` or JSON `"ok":false`) and must preserve `toolCalls` + `thoughtSignature` on all `assistant` messages.
5. **Minified single-line bundle explosion in `read_file`:** `formatBoundedReadFile` must cap both per-line length (`500` chars) and cumulative output (`20,000` chars) even when `end - start <= 250` lines.

---

### Task 1: All-Adapter Prompt Caching, Tool-Loop Serialization & Cache Telemetry (`@matrix/shared-types`, `@matrix/llm-gateway`)

**Files:**
- Modify: `packages/shared-types/src/provider.types.ts:128-155`
- Modify: `packages/llm-gateway/src/adapters/anthropic.adapter.ts:57-73`
- Modify: `packages/llm-gateway/src/adapters/openrouter-mappers.ts:98-123`
- Modify: `packages/llm-gateway/src/adapters/openai.adapter.ts:55-66`
- Modify: `packages/llm-gateway/src/adapters/openai-compat.adapter.ts:72-80,132-171`
- Modify: `packages/llm-gateway/src/adapters/cloud-streams.ts:23-29,184-189`
- Test: `packages/llm-gateway/tests/thinking-openrouter.test.ts`

**Interfaces:**
- Produces:
  - `LLMChatRequest.cacheKey?: string` in `packages/shared-types/src/provider.types.ts`
  - `buildAnthropicPayload(request)` serializes assistant `toolCalls` into `tool_use` blocks and forwards `cache_control: { type: 'ephemeral' }` on `tool_result` blocks when `m.cacheBreakpoint === true`
  - `buildOpenRouterPayload(request)` emits `content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }]` on messages with `m.cacheBreakpoint === true` (including `role: 'tool'`) iff `/^(anthropic|google)\//i.test(request.modelId)`
  - `buildChatPayload(request)` in `openai.adapter.ts` sets `payload.prompt_cache_key = request.cacheKey` when provided
  - `OpenAICompatAdapter` sends `x-grok-conv-id: request.cacheKey` when `this.provider === 'xai'` and `request.cacheKey` is set; both `OpenAICompatAdapter.chat` and `streamOpenAICompatChat` read `usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0`

- [ ] **Step 1: Write the failing tests in `packages/llm-gateway/tests/thinking-openrouter.test.ts`**

Add tests asserting:
1. `buildOpenRouterPayload` emits `cache_control: { type: 'ephemeral' }` for `anthropic/*` and `google/*` (on `system`, `user`, and `tool` breakpoints) and keeps plain string `content` for `meta-llama/llama-3.3-70b`.
2. `buildAnthropicPayload` serializes `assistant` `toolCalls` into `tool_use` blocks and attaches `cache_control: { type: 'ephemeral' }` on `tool_result` when `cacheBreakpoint: true`.
3. `OpenAIAdapter` `buildChatPayload` forwards `cacheKey` as `prompt_cache_key`.
4. `OpenAICompatAdapter` (`deepseek`) credits top-level `usage.prompt_cache_hit_tokens` into `cachedReadTokens` (and subtracts it from `inputTokens`), and `xai` sends `x-grok-conv-id` header when `cacheKey` is supplied.

- [ ] **Step 2: Run gateway test to verify it fails**

Run: `node --experimental-strip-types --test packages/llm-gateway/tests/thinking-openrouter.test.ts`
Expected: FAIL on all 4 new assertions.

- [ ] **Step 3: Implement adapter updates across `provider.types.ts`, `anthropic.adapter.ts`, `openrouter-mappers.ts`, `openai.adapter.ts`, `openai-compat.adapter.ts`, and `cloud-streams.ts`**

Keep every modified file strictly `<= 200` lines (`provider.types.ts` currently 197 -> 198, `anthropic.adapter.ts` 189 -> 195, `cloud-streams.ts` 190 -> 191, `openai-compat.adapter.ts` 177 -> 182, `openai.adapter.ts` 182 -> 183, `openrouter-mappers.ts` 123 -> 140).

- [ ] **Step 4: Run gateway tests and modularity check**

Run: `node --experimental-strip-types --test packages/llm-gateway/tests/thinking-openrouter.test.ts packages/llm-gateway/tests/llm-gateway.test.ts packages/llm-gateway/tests/gateway-streaming.test.ts && npm run check:modularity`
Expected: PASS, 0 modularity violations.

---

### Task 2: Byte-Stable System/User Split & Asymmetric History Compression

**Files:**
- Modify: `apps/desktop/src/server/turns/prompt-budget.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-fallback.ts:101-136`
- Modify: `apps/desktop/tests/stream-and-chart-fixes.test.ts:145-160`
- Modify: `tests/e2e/agenda4-workbench-governance.e2e.test.ts:130-133`
- Create: `apps/desktop/tests/context-token-optimization.test.ts`

**Interfaces:**
- Consumes: `ChatMessage`, `PersistedTurnView`, `StartTurnInput`
- Produces:
  - `resolveProactiveHistoryCharLimit(params: { provider: ProviderId; isFreeTier: boolean }): number` (`10_000` free Groq/Cerebras; `24_000` default)
  - `compressOlderTurnContent(turn: { role: 'user' | 'assistant'; content: string }): string` (replaces fenced code blocks `> 12` lines with `` `[code block (${lines} lines) omitted from older turn — read workspace file for current state]` `` and caps `assistant` text at `2_400` chars)
  - `trimHistoryToCharBudget(turns: Array<{ role: 'user' | 'assistant'; content: string }>, maxChars: number, verbatimRecentCount?: number): ChatMessage[]` (default `verbatimRecentCount = 4`)
  - `buildAgentMessages(input: StartTurnInput, history: PersistedTurnView[], deps?: CustomizationsScanner | MessageContextDeps): ChatMessage[]` (`messages[0]` static `system` with `cacheBreakpoint: true`; `<turn_context>` prepended to final `user` message with `cacheBreakpoint: true`)

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/context-token-optimization.test.ts` and update existing expectation fixtures**

Create `apps/desktop/tests/context-token-optimization.test.ts` testing:
1. `buildAgentMessages` keeps `messages[0]` (`system`) identical across two calls with different `filePaths` / `skillNames`, sets `messages[0].cacheBreakpoint === true` and `messages.at(-1)?.cacheBreakpoint === true`, and places `@file` / `@skill` / `@mcp` / `Attachments` inside `messages.at(-1)!.content` under `<turn_context>`.
2. `trimHistoryToCharBudget` keeps the newest `4` messages verbatim while stripping a 20-line fenced code block and capping >2,400-char prose in older messages (`turns.length - 5` and earlier).
Update `apps/desktop/tests/stream-and-chart-fixes.test.ts:147` (`48_000` -> `24_000`) and `tests/e2e/agenda4-workbench-governance.e2e.test.ts:131-132` (assert `!msgs[0]!.content.includes('export const ext = 3')` and `msgs.at(-1)!.content.includes('export const ext = 3') && !msgs.at(-1)!.content.includes('export const s = 2')`).

- [ ] **Step 2: Run tests to verify failure**

Run: `node --experimental-strip-types --test apps/desktop/tests/context-token-optimization.test.ts apps/desktop/tests/stream-and-chart-fixes.test.ts tests/e2e/agenda4-workbench-governance.e2e.test.ts`
Expected: FAIL (`cacheBreakpoint` undefined, `@file` still in `messages[0]`, default limit still `48_000`).

- [ ] **Step 3: Implement `compressOlderTurnContent` in `prompt-budget.ts` and static/dynamic split in `agent-turn-fallback.ts`**

Update `resolveProactiveHistoryCharLimit` to return `24_000`, add `compressOlderTurnContent`, apply it in `trimHistoryToCharBudget` when `i < turns.length - verbatimRecentCount`, and refactor `buildAgentMessages` so `sys` contains only `Mode`, tool guidance, `gatePrompt`, and `Rules` (`cacheBreakpoint: true`), while dynamic turn blocks wrap in `<turn_context>\n...\n</turn_context>\n\n` before `input.prompt.trim()` on the final `user` message (`cacheBreakpoint: true`).

- [ ] **Step 4: Run targeted tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/context-token-optimization.test.ts apps/desktop/tests/stream-and-chart-fixes.test.ts tests/e2e/agenda4-workbench-governance.e2e.test.ts apps/desktop/tests/debugger-fixes.test.ts && npm run check:modularity`
Expected: PASS, 0 modularity violations.

---

### Task 3: Bounded Tool & Capability Payloads

**Files:**
- Create: `apps/desktop/src/server/turns/tool-output-budget.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-defs.ts:22-50`
- Modify: `apps/desktop/src/server/turns/agent-tools-executor.ts:120-176`
- Test: `apps/desktop/tests/context-token-optimization.test.ts`

**Interfaces:**
- Produces in `tool-output-budget.helper.ts`:
  - `capShellJsonOutput(rawJson: string, maxChars?: number): string` (default `12_000`; caps `output` field keeping 60% head + 40% tail and sets `truncatedChars`)
  - `formatBoundedReadFile(lines: string[], start: number, end: number, maxLineChars?: number, maxTotalChars?: number): string` (defaults `500` line chars, `20_000` total chars)
  - `capSkillBody(markdown: string, maxChars?: number): string` (default `8_000`)
  - `buildCompactCapabilitiesJson(params: { mode: 'project' | 'impromptu'; tools: string[]; skills: Array<{ name: string; description: string; source: string }>; mcpServers: Array<{ serverId: string; transport: string; pinnedTools: string[] }>; query?: string; limit?: number }): string` (default `limit = 25`, `120`-char description cap, includes `totalSkills` and `omittedSkills`)
  - `buildBoundedMemoryJson(params: { projectInitialized: boolean; globalAvailable: boolean; hasQuery: boolean; projectSummary: Array<Record<string, unknown>>; projectNodes: unknown[]; globalNodes: unknown[]; deadEnds: unknown[] }): string` (omits redundant `projectNodes` array when `!hasQuery && projectSummary.length > 0`; caps node text fields at `600` chars)

- [ ] **Step 1: Add failing tool-budget tests to `apps/desktop/tests/context-token-optimization.test.ts`**

Add tests covering:
1. Single-line `50_000`-char minified JS file in `read_file` stays `<= 20_500` chars and truncates the single line at `500` chars.
2. `run_shell` output of `30_000` chars preserves valid JSON, keeps head + exit tail, and sets `truncatedChars > 0`.
3. `list_capabilities` with `40` skills returns `25` skills + `omittedSkills: 15` by default, and filters by `query: 'prisma'`.
4. `search_memory` with no `query` returns `projectSummary` without duplicating full `projectNodes` bodies.

- [ ] **Step 2: Run test to verify failure**

Run: `node --experimental-strip-types --test apps/desktop/tests/context-token-optimization.test.ts`
Expected: FAIL (unbounded `read_file` and `list_capabilities` outputs).

- [ ] **Step 3: Create `tool-output-budget.helper.ts` and wire into `agent-tools-defs.ts` and `agent-tools-executor.ts`**

Add `query` (`string`) and `limit` (`number`) to `list_capabilities` in `PROJECT_TOOLS` and `IMPROMPTU_TOOLS`, implement `tool-output-budget.helper.ts`, and replace inline formatting in `executeAgentTool` (`load_skill`, `list_capabilities`, `search_memory`, `read_file`, `run_shell`).

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/context-token-optimization.test.ts apps/desktop/tests/debugger-fixes.test.ts && npm run check:modularity`
Expected: PASS, `agent-tools-executor.ts <= 200` lines, 0 modularity violations.

---

### Task 4: Sliding Observation Masking, Rolling Step Breakpoints & Small-Window Compaction

**Files:**
- Create: `apps/desktop/src/server/turns/context-compactor.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-runner.ts:128-178`
- Modify: `apps/desktop/src/server/turns/turn-runner-helpers.ts:68-127`
- Modify: `apps/desktop/src/server/subagents/subagent-runner.ts:110-140`
- Modify: `package.json`
- Test: `apps/desktop/tests/context-token-optimization.test.ts`

**Interfaces:**
- Consumes: `compactMessagesForTargetWindow`, `compileCognitiveHandoff` from `@matrix/memory-bridge`
- Produces in `context-compactor.helper.ts`:
  - `applySmallWindowCompaction(messages: ChatMessage[], opts: { contextWindow?: number; modelId: string; title?: string; prompt: string }): ChatMessage[]` (runs `compactMessagesForTargetWindow` when `contextWindow && contextWindow > 0 && contextWindow <= 32_768`)
  - `buildStepWireMessages(messages: ChatMessage[], opts?: { keepRecentToolSteps?: number; minMaskChars?: number }): ChatMessage[]` (masks non-error `role: 'tool'` messages `> 600` chars from rounds older than `keepRecentToolSteps = 3` into `[${toolName}${target ? ` ${target}` : ''} — ${lines} lines (${chars} chars) inspected in step ${round}; re-run tool if exact lines are needed]`, preserves `toolCallId`, `toolName`, and assistant `toolCalls`/`thoughtSignature`, never masks error outputs, and enforces `<= 3` `cacheBreakpoint: true` markers across `system`, initial `user` turn prompt, and the latest masked `tool` message—or the latest `tool` message on steps 1–3 before masking starts)

- [ ] **Step 1: Add failing observation-masking, error-preservation, breakpoint-cap, and small-window tests to `apps/desktop/tests/context-token-optimization.test.ts`**

Add tests verifying:
1. Across 6 tool rounds, `buildStepWireMessages` masks rounds 1–3 (`> 600` chars) with `toolCallId` and assistant `thoughtSignature` intact, keeps rounds 4–6 verbatim, leaves a failed round (`Error: command failed` or `{"ok":false,"error":"denied"}`) unmasked, and emits `<= 3` `cacheBreakpoint: true` flags (including on step 1 before masking starts).
2. Step `4` and Step `5` share an identical byte prefix through Masked Round 1 (`cacheBreakpoint` advances monotonically).
3. `applySmallWindowCompaction` compacts an oversized `20_000`-token transcript when `contextWindow = 8_192` and leaves it untouched when `contextWindow = 200_000`.

- [ ] **Step 2: Run test to verify failure**

Run: `node --experimental-strip-types --test apps/desktop/tests/context-token-optimization.test.ts`
Expected: FAIL (`context-compactor.helper.ts` missing).

- [ ] **Step 3: Implement `context-compactor.helper.ts`, wire into runners, and register test suite in `package.json`**

1. Implement `context-compactor.helper.ts`.
2. In `agent-turn-runner.ts` (keep `<= 200` lines), run `applySmallWindowCompaction` on initial `messages` using `discModel?.contextWindow`, and pass `messages: buildStepWireMessages(messages)` plus `cacheKey: target.scopeKey` to `adapter.chatStream`.
3. In `turn-runner-helpers.ts`, pass `buildStepWireMessages(params.messages)` inside `runForcedSubAgentSynthesis` and `runMaxStepsWrapUp`.
4. In `subagent-runner.ts` (keep `<= 200` lines), set `cacheBreakpoint: true` on `sysMsg` and pass `messages: buildStepWireMessages(messages)` plus `cacheKey: subId` to `activeAdapter.chatStream`.
5. Append `apps/desktop/tests/context-token-optimization.test.ts` to `scripts.test` in `package.json`.

- [ ] **Step 4: Run full verification suite (`check:modularity` + full `npm test`)**

Run: `npm run check:modularity && npm test`
Expected: PASS across all modularity checks (`<= 200` lines/file) and all test suites.
