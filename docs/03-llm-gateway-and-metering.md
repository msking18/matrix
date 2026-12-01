# 03 — Unified LLM Gateway, Logistics Metering & Hardware Governor

## 1. Unified LLM Gateway (`packages/llm-gateway`)

The LLM Gateway abstracts provider differences behind a single strict TypeScript interface (`LLMProviderAdapter`) while preserving each frontier model's unique strengths (thinking budgets, prompt caching, structured outputs, and native tool calling).

### 1.1 Mandatory SDK & Provider Adapters

| Provider | Required SDK / Transport | Supported Native Capabilities & Dynamic Model Discovery |
| :--- | :--- | :--- |
| **Google Gemini** | `@google/genai` *(Mandatory; `@google/generative-ai` is forbidden)* | **Key Discovery:** `ai.models.list()` (`GET /v1beta/models`) dynamically enumerates unlocked models, `inputTokenLimit`, `outputTokenLimit`, `supportedGenerationMethods`, and `thinking` support per key. **Runtime:** Streaming, `thinkingConfig`, context caching, function calling, structured JSON. |
| **Anthropic Claude** | `@anthropic-ai/sdk` | **Key Discovery:** `anthropic.models.list()` (`GET /v1/models`) enumerates exact Claude models unlocked for the key's workspace + captures live `anthropic-ratelimit-*-remaining` headers for tier/quota tracking. **Runtime:** Streaming, extended thinking (`thinking` + `signature`), prompt caching, tool use. |
| **OpenAI / Codex** | `openai` | **Key Discovery:** `openai.models.list()` (`GET /v1/models`) discovers accessible GPT/o-series/Codex models + captures `x-ratelimit-remaining-*` headers (and optional `/v1/organization/costs` sync). **Runtime:** Responses API & Chat Completions, `reasoning_effort`, cached token telemetry, strict tools. |
| **OpenRouter** | `openai` (configured with OpenRouter base URL & headers) + OpenRouter REST Control API | **Key Discovery:** Key-scoped catalog (`GET /api/v1/models/user`), live provider endpoint health & quantization check (`GET /api/v1/models/{author}/{slug}/endpoints`), server-side key balance/limit reconciliation (`GET /api/v1/auth/key`). **Runtime:** Multi-model fallback arrays (`models: [...]`), upstream provider routing (`provider` object), and exact post-turn generation telemetry (`GET /api/v1/generation?id=`). |
| **Local Inference (Ollama & Alternatives)** | `ollama` SDK + Unified Local Runtime Adapter (`LM Studio`, `llama.cpp`, `vLLM / SGLang`, `MLX`) | **Local Discovery:** Ollama (`GET /api/tags`, `POST /api/show` for capabilities/context/arch, `GET /api/ps` for live VRAM residency); LM Studio (`GET /api/v0/models` for GGUF/MLX loaded state & JIT TTL); `llama-server` (`/v1/models`, `/props`, `/slots`); `vLLM` (`/v1/models`, `/metrics`). |

### 1.2 Dynamic Model Availability & Capability Discovery Engine

Every time an API key is added (or on a background refresh schedule / manual "Sync Models" click), Matrix probes the provider's discovery API to build a **Live Key-to-Model Capability Matrix** in `matrix.db`:

#### A. Direct Cloud Provider Key Discovery (Gemini, Claude, OpenAI)
1. **Google Gemini (`@google/genai` -> `ai.models.list()`):**
   - Queries `GET https://generativelanguage.googleapis.com/v1beta/models` using the specific Gemini key.
   - Extracts each model's exact `name`, `displayName`, `inputTokenLimit` (e.g., 1M–2M tokens), `outputTokenLimit`, `supportedGenerationMethods` (verifying `generateContent` and `createCachedContent` support), and `thinking` capability flags.
   - Performs a lightweight capability classification so the UI only offers models valid for agentic coding and tool execution.
2. **Anthropic Claude (`@anthropic-ai/sdk` -> `anthropic.models.list()`):**
   - Queries `GET https://api.anthropic.com/v1/models` to fetch all Claude models (`id`, `display_name`, `created_at`) unlocked for that API key's organization tier.
   - On every response stream, Matrix inspects Anthropic's rate-limit headers (`anthropic-ratelimit-requests-limit`, `anthropic-ratelimit-requests-remaining`, `anthropic-ratelimit-input-tokens-remaining`, `anthropic-ratelimit-output-tokens-remaining`, `anthropic-ratelimit-tokens-reset`) to display live per-minute/per-day rate-limit capacity alongside monthly budget caps.
3. **OpenAI (`openai` -> `openai.models.list()`):**
   - Queries `GET https://api.openai.com/v1/models` to filter for the key's unlocked coding/reasoning models (GPT-4.1/5 series, o3/o4-mini, Codex models), automatically hiding non-chat models (`whisper`, `tts`, `dall-e`, `text-embedding`).
   - Captures live rate-limit headers (`x-ratelimit-remaining-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-tokens`) on every turn. If the user optionally supplies a read-only OpenAI Organization Usage key, Matrix also syncs server-side spend from `GET /v1/organization/costs`.

#### B. Local Model Discovery: Ollama & Popular Local Inference Alternatives
Matrix treats local inference as a first-class citizen via a **Unified Local Runtime Adapter** supporting **Ollama** plus the four most popular local engines:

| Local Runtime | Default Local Endpoint | How Matrix Checks Installed Models, Capabilities & Live VRAM State |
| :--- | :--- | :--- |
| **1. Ollama** *(Primary)* | `http://127.0.0.1:11434` | • **Health:** `GET /api/version` confirms daemon status.<br>• **Installed Inventory:** `GET /api/tags` lists all pulled local models, file size, parameter count (`7B`, `14B`, `32B`), and quantization (`Q4_K_M`, `Q8_0`).<br>• **Deep Capability Probe:** `POST /api/show` inspects each model's `capabilities` array (`["completion", "tools", "thinking", "vision"]`) and GGUF `model_info` (true max `context_length`, architecture, KV-cache layer count) *before* running a turn.<br>• **Live VRAM Residency:** `GET /api/ps` reports models currently loaded in memory, exact `size_vram` vs. `size` (GPU vs. CPU spill ratio), and `expires_at`. |
| **2. LM Studio** | `http://127.0.0.1:1234` | • Queries LM Studio's enhanced REST API (`GET /api/v0/models`), which returns every downloaded model, its live `state` (`"loaded"` vs. `"not-loaded"`), `compatibility_type` (`"gguf"` or Apple `"mlx"`), `arch`, `quantization`, and `max_context_length`.<br>• Supports LM Studio's JIT loading and `ttl` auto-unloading parameters so Matrix's Hardware Governor can evict idle models from VRAM. |
| **3. llama.cpp (`llama-server`)** | `http://127.0.0.1:8080` | • Queries `GET /health`, `GET /v1/models`, `GET /props` (loaded GGUF path, total context size `n_ctx`), and `GET /slots` (active parallel inference slots and KV cache utilization). Ideal for ultra-low-overhead direct GGUF execution. |
| **4. vLLM / SGLang** | `http://127.0.0.1:8000` | • Queries `GET /v1/models` (active model ID, `max_model_len`) and scrapes `GET /metrics` (Prometheus GPU KV-cache usage % and running/waiting queue depth) for Linux/multi-GPU developer workstations. |
| **5. Apple MLX / Jan.ai / LocalAI** | Custom `127.0.0.1:<port>` | • Auto-discovers via OpenAI-compatible `GET /v1/models` paired with Matrix's OS-level GPU/Unified Memory Hardware Governor. |

### 1.3 OpenRouter Deep Integration Architecture

Because OpenRouter acts as its own meta-router (dynamically swapping upstream infrastructure hosts or failing over across entirely different models via `openrouter/auto` and `models: [...]` fallback arrays) and maintains its own server-side metering ledger, Matrix integrates with OpenRouter across **four synchronized control loops**:

```mermaid
sequenceDiagram
    participant Matrix as Matrix OpenRouterAdapter
    participant OR_Chat as OpenRouter /v1/chat/completions
    participant OR_Gen as OpenRouter /v1/generation?id=
    participant OR_Meta as OpenRouter /models/user & /auth/key
    participant DB as matrix.db (Metering & Provenance)

    Note over Matrix,OR_Meta: 1. Pre-Flight Discovery & Key Sync
    Matrix->>OR_Meta: GET /api/v1/auth/key (Sync external spend, credit limit_remaining, rate_limit)
    Matrix->>OR_Meta: GET /api/v1/models/user (Fetch exact models unlocked for this API key)
    Matrix->>OR_Meta: GET /api/v1/models/{author}/{slug}/endpoints (Inspect live provider uptime & quantization)

    Note over Matrix,OR_Chat: 2. Routed Generation with Coding Guardrails
    Matrix->>OR_Chat: POST (model, models[] fallback, provider: {require_parameters: true, quantizations: ["bf16","fp16","fp8"]})
    OR_Chat-->>Matrix: Stream chunks (includes generation "id": "gen-xyz" & actual resolved "model")

    Note over Matrix,DB: 3. Post-Turn Exact Resolution & Provenance Attribution
    Matrix->>OR_Gen: GET /api/v1/generation?id=gen-xyz
    OR_Gen-->>Matrix: { model: "actual/model", provider_name: "Google Vertex", total_cost: 0.0042, native_tokens_*, cache_discount }
    Matrix->>DB: Record requested_model_id, resolved_model_id, upstream_provider, and exact total_cost
```

#### A. Tracking What Models an OpenRouter API Key Is Linked To & What Is Currently Available
1. **Key-Scoped Model Discovery (`GET /api/v1/models/user`):**
   - An OpenRouter API key may have account-level privacy constraints (e.g., Zero Data Retention only), credit restrictions (free-tier vs. paid), or workspace guardrails.
   - Polling `/api/v1/models/user` with the specific API key returns the **exact list of models currently accessible to that key**, along with live pricing (`prompt`, `completion`, `internal_reasoning`), context length, and supported capabilities (`tools`, `structured_outputs`).
2. **Upstream Provider & Endpoint Availability (`GET /api/v1/models/{author}/{slug}/endpoints`):**
   - For any model (e.g., `anthropic/claude-sonnet-4` or `deepseek/deepseek-v3`), Matrix inspects the `/endpoints` route to display every upstream compute host serving it (`Anthropic`, `AWS Bedrock`, `Google Vertex`, `Fireworks`, `Together`), their live availability status, context limits, and quantization (`bf16`, `fp8`, `int4`).
3. **Server-Side Credit & Limit Reconciliation (`GET /api/v1/auth/key` & `GET /api/v1/credits`):**
   - If a user uses their OpenRouter key outside Matrix (e.g., on mobile or another machine), purely local token counting would drift from their true OpenRouter balance.
   - Matrix periodically polls `/api/v1/auth/key` to sync `usage` (server-side USD spent), `limit` (OpenRouter key credit cap), `limit_remaining`, and `is_free_tier` directly into Matrix's Quota Command Center.

#### B. Coordinating OpenRouter Model Swapping with Matrix Provenance & `.ag-memory-mcp`
When OpenRouter swaps a model mid-request, Matrix guarantees **zero provenance corruption** and **full cognitive continuity**:
1. **Separating `requested_model_id` from `resolved_model_id` and `upstream_provider`:**
   - Every OpenRouter response payload returns `"id": "gen-..."` and `"model": "<resolved-author>/<resolved-slug>"`.
   - Immediately upon stream completion, Matrix queries `GET /api/v1/generation?id=gen-...` to retrieve the authoritative `model`, `provider_name` (the exact cloud host OpenRouter routed to), `total_cost` (exact USD billed after cache discounts), and `native_tokens_*` (true token counts from the resolved model's native tokenizer).
   - Matrix attributes the code in `provenance_spans` and the DAG node to the **`resolved_model_id`** (not the requested placeholder), while tagging the node: `Routed via OpenRouter: requested [Model A] -> executed by [Model B @ Provider X]`.
2. **Two-Tier Routing Policy (Preventing Degraded Code Quality):**
   - **Upstream Host Failover (Delegated to OpenRouter):** For the *same* model (e.g., failing over from Anthropic Direct to AWS Bedrock if Anthropic is rate-limited), Matrix passes OpenRouter's `provider` configuration with **Coding Quality Guardrails** (`require_parameters: true` so tool-calling never drops, and `quantizations: ["fp16", "bf16", "fp8"]` to block degraded `int4` endpoints from breaking AST edits).
   - **Cross-Family Model Switching (Coordinated with `.ag-memory-mcp`):** Users can either use OpenRouter's native `models: [...]` fallback array / `openrouter/auto` for instant single-request failover, **or** let Matrix's Smart Router manage cross-family failover so that switching from Claude to Gemini or Local Ollama automatically injects the `<MATRIX_COGNITIVE_HANDOFF>` packet.

### 1.4 Normalized Stream & Usage Contract

```typescript
export interface NormalizedTokenUsage {
  requestedModelId: string;      // e.g., 'openrouter/auto' or 'anthropic/claude-sonnet-4'
  resolvedModelId: string;       // Actual model that executed (from response.model / OpenRouter generation API)
  upstreamProviderName?: string; // e.g., 'AWS Bedrock', 'Google Vertex', 'Fireworks (fp8)', or 'Local Ollama'
  providerGenerationId?: string; // e.g., OpenRouter 'gen-...' ID for audit reconciliation
  inputTokens: number;           // Native tokenizer prompt count
  outputTokens: number;          // Native tokenizer completion count
  cachedReadTokens: number;
  cachedWriteTokens: number;
  reasoningTokens: number;       // Gemini thinking / Claude extended thinking / OpenRouter native_tokens_reasoning
  totalTokens: number;
  exactCostUsd: number;          // Authoritative cost from OpenRouter /api/v1/generation or local pricing catalog
  cacheDiscountUsd?: number;     // Savings reported by OpenRouter or provider cache calc
  latencyMs: number;
  timeToFirstTokenMs: number;
  wasProviderSwapped: boolean;   // True if resolvedModelId !== requestedModelId
}
```

### 1.5 Local Gateway Passthrough (`http://127.0.0.1:11435`)
Matrix exposes a lightweight local HTTP server implementing OpenAI-compatible (`/v1/chat/completions`) and Anthropic-compatible (`/v1/messages`) endpoints.
* Any terminal session opened inside Matrix automatically receives a scoped `MATRIX_SESSION_NODE_ID` header/token and proxy base URLs.
* External CLI tools (e.g., `codex`, `claude`, custom scripts) routed through `127.0.0.1:11435` are automatically metered against the user's API key ledger and linked to the active conversation graph node.

### 1.6 Prefix Cache-Breakpoint Optimizer & Adaptive Context Compactor
* **Byte-Stable Prefix Caching:** Matrix structures every outbound prompt so that static layers (`USER_GLOBAL` rules → Workspace Rules → `SKILL.md` catalog → MCP tool descriptors → `.ag-memory-mcp` foundational nodes) occupy a strictly deterministic prefix. It automatically attaches Anthropic `cache_control` breakpoints and Gemini `@google/genai` cached content handles, reducing multi-turn input token costs by up to 75–90%.
* **Adaptive Context Compaction on Local Model Downshift:** When hot-swapping from a large-context cloud model (e.g., Gemini 4 at `150K` tokens) to a local Ollama/LM Studio model with a `16K–32K` VRAM-safe context window, Matrix automatically compacts historical tool outputs into `.ag-memory-mcp` session checkpoints and injects the `<MATRIX_COGNITIVE_HANDOFF>` packet so the local model never overflows its KV cache.

---

## 2. Smart Router & Hot-Swap State Machine

Matrix supports three composable routing modes:

1. **Role-Pinned Routing:**
   Assign dedicated models to distinct cognitive roles:
   - *Architect / Planner:* e.g., Gemini 4 Pro / Claude 4 Opus
   - *Implementation Worker:* e.g., Claude 4 Sonnet / Gemini 4 Flash / GPT-5 Codex
   - *Fast Boilerplate / Test Runner / Commit Summarizer:* e.g., Local Ollama (`qwen2.5-coder:14b`)
   - *Adversarial Reviewer (`blast-radius-critic`):* Cross-family model (e.g., if Claude wrote the code, Gemini reviews it to eliminate single-model blind spots).
2. **Rule & Quota Failover Routing:**
   Each API key and model profile defines an ordered fallback chain:
   $$\text{Primary Key (Claude)} \xrightarrow{\text{429 or Quota > 90\%}} \text{Secondary Key (OpenRouter)} \xrightarrow{\text{Offline / Budget Cap}} \text{Local Ollama}$$
3. **Hardware-Aware Complexity Router:**
   Scores incoming sub-tasks by estimated context size, file count, and AST depth—dispatching low-complexity tasks to local Ollama only when the **Hardware Governor** confirms sufficient free VRAM/RAM.

---

## 3. Comprehensive Logistics & Metering Ledger (`packages/metering`)

All metering data is stored locally in `matrix.db` (`better-sqlite3` in WAL mode) with zero external telemetry leakage.

### 3.1 SQLite Schema for API Keys, Quotas & Token Ledger

```sql
-- Encrypted API keys & quota policies
CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,                  -- 'gemini' | 'openai' | 'anthropic' | 'openrouter' | 'ollama'
    label TEXT NOT NULL,                     -- e.g., 'Personal OpenRouter', 'Work Anthropic Tier-4'
    encrypted_key BLOB NOT NULL,             -- Encrypted via OS keychain (Electron safeStorage / DPAPI)
    key_hint TEXT NOT NULL,                  -- e.g., 'sk-ant-...9f2a'
    daily_budget_usd REAL,                   -- Optional hard/soft daily cap
    monthly_budget_usd REAL,                 -- Optional hard/soft monthly cap
    remote_credit_limit_usd REAL,            -- Synced from OpenRouter GET /api/v1/auth/key (limit)
    remote_credit_remaining_usd REAL,        -- Synced from OpenRouter GET /api/v1/auth/key (limit_remaining)
    remote_usage_usd REAL,                   -- Synced from OpenRouter GET /api/v1/auth/key (usage across all apps)
    last_remote_sync_at TEXT,                -- Timestamp of last /api/v1/auth/key & /api/v1/models/user sync
    daily_token_limit INTEGER,
    monthly_token_limit INTEGER,
    alert_threshold_pct REAL DEFAULT 0.80,   -- Trigger warning at 80% quota
    hard_stop_on_limit INTEGER DEFAULT 1,    -- 1 = block & trigger failover; 0 = warn only
    status TEXT DEFAULT 'ACTIVE',            -- 'ACTIVE' | 'COOLDOWN' | 'QUOTA_EXHAUSTED' | 'DISABLED'
    created_at TEXT NOT NULL
);

-- Atomic per-turn token and cost ledger
CREATE TABLE usage_ledger (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,                 -- ISO-8601 UTC
    date_day TEXT NOT NULL,                  -- 'YYYY-MM-DD' for fast daily rollups
    date_month TEXT NOT NULL,                -- 'YYYY-MM' for fast monthly rollups
    project_id TEXT NOT NULL,
    feature_id TEXT,                         -- Links spend directly to a project feature
    conversation_node_id TEXT NOT NULL,      -- Links spend to exact DAG node
    api_key_id TEXT NOT NULL REFERENCES api_keys(id),
    provider TEXT NOT NULL,
    requested_model_id TEXT NOT NULL,        -- Model requested by Matrix / user (e.g., 'openrouter/auto')
    model_id TEXT NOT NULL,                  -- Actual resolved model ID that executed the turn
    upstream_provider TEXT,                  -- Underlying host (e.g., 'AWS Bedrock', 'Fireworks', 'Google Vertex')
    provider_generation_id TEXT,             -- e.g., OpenRouter 'gen-...' ID for exact cost reconciliation
    was_model_swapped INTEGER DEFAULT 0,     -- 1 if OpenRouter or Router swapped requested_model_id -> model_id
    role TEXT NOT NULL,                      -- 'planner' | 'coder' | 'reviewer' | 'router' | 'cli-passthrough'
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cached_read_tokens INTEGER NOT NULL DEFAULT 0,
    cached_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL,
    latency_ms INTEGER NOT NULL,
    was_dead_end INTEGER NOT NULL DEFAULT 0  -- Marked 1 if turn belongs to a reverted dead-end branch
);

CREATE INDEX idx_usage_key_day ON usage_ledger(api_key_id, date_day);
CREATE INDEX idx_usage_key_month ON usage_ledger(api_key_id, date_month);
CREATE INDEX idx_usage_project_feature ON usage_ledger(project_id, feature_id);
CREATE INDEX idx_usage_model ON usage_ledger(model_id, date_month);

-- Dynamically discovered models & capabilities per API key or local runtime
CREATE TABLE discovered_models (
    id TEXT PRIMARY KEY,                     -- Composite '<api_key_id>::<model_id>' or 'local::<runtime>::<model_id>'
    api_key_id TEXT REFERENCES api_keys(id), -- NULL for keyless local runtimes
    provider TEXT NOT NULL,                  -- 'gemini' | 'anthropic' | 'openai' | 'openrouter' | 'ollama' | 'lm-studio' | 'llama-cpp' | 'vllm'
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    context_window INTEGER NOT NULL,
    max_output_tokens INTEGER,
    supports_tools INTEGER DEFAULT 1,
    supports_thinking INTEGER DEFAULT 0,
    supports_caching INTEGER DEFAULT 0,
    supports_vision INTEGER DEFAULT 0,
    quantization TEXT,                       -- e.g., 'Q4_K_M', 'bf16', 'fp8'
    estimated_vram_mb INTEGER,               -- For local models (weights + default KV cache)
    is_loaded_in_vram INTEGER DEFAULT 0,     -- Live state from Ollama /api/ps or LM Studio /api/v0/models
    input_cost_per_1m_usd REAL DEFAULT 0,
    output_cost_per_1m_usd REAL DEFAULT 0,
    cached_read_cost_per_1m_usd REAL DEFAULT 0,
    upstream_endpoints_json TEXT,            -- OpenRouter /endpoints availability & provider list
    last_discovered_at TEXT NOT NULL
);
```

### 3.2 Tracked Metrics & FinOps Rollups
* **Per-API-Key Metrics:**
  - Real-time daily & monthly token burn and USD spend vs. configured quota caps.
  - Remaining quota runway estimate (e.g., *"At current 7-day rolling burn rate of \$2.40/day, Key `Work Anthropic` will hit its \$50 monthly cap in 6.2 days"*).
  - Cache Hit Efficiency (`cached_read_tokens / total_input_tokens`) and dollars saved via context caching.
* **Per-Model & Per-Feature Metrics:**
  - Daily, weekly, and monthly token averages (`mean`, `p50`, `p95` tokens per turn).
  - **Effective Cost per Surviving Line of Code (Code Survival ROI):**
    $$\text{Survival ROI} = \frac{\text{Total USD Spend on Feature}}{\text{Surviving AST Lines in Main Branch}}$$
  - **Dead-End Waste Ratio:** Percentage of tokens/dollars burned on conversation branches or retry loops that were subsequently recorded as `dead_ends` in `.ag-memory-mcp`.

---

## 4. Hardware Telemetry & Resource Governor (`packages/hardware-guard`)

When orchestrating local Ollama models alongside parallel worktree agents and test runners, Matrix actively protects the host machine from thermal throttling, swap thrashing, and GPU VRAM OOM crashes.

### 4.1 Monitored Hardware Signals (2-Second Polling Loop)
1. **System RAM:** Used MB, Free/Available MB, Swap Usage %, and Electron/Node child-process RSS memory.
2. **CPU:** Overall utilization %, per-core pressure, and active background test/build child process load.
3. **GPU & VRAM:**
   - **NVIDIA:** Queries NVML / `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`.
   - **AMD:** Queries `rocm-smi`.
   - **Apple Silicon:** Queries Unified Memory pressure and Metal wired memory via `vm_stat` / `sysctl`.
   - **Ollama Active Runtime:** Polls `GET http://127.0.0.1:11434/api/ps` to inspect exact loaded models, their `size_vram` split (GPU vs. CPU offload percentage), and expiration timers.

### 4.2 Pre-Flight Workload Admission Policy

```mermaid
flowchart LR
    REQ["Incoming Agent Turn or Parallel Worktree Job"] --> TYPE{"Local Ollama or Cloud API?"}
    TYPE -->|"Cloud API"| RAM_CHK{"System RAM < 90% & CPU < 92%?"}
    RAM_CHK -->|"Yes"| DISPATCH["Dispatch Immediately"]
    RAM_CHK -->|"No (Parallel Swarm Overload)"| THROTTLE["Queue Sub-Agent Turn Until Active Build/Test Frees RAM"]

    TYPE -->|"Local Ollama Model M"| LOADED{"Is Model M Already in VRAM (/api/ps)?"}
    LOADED -->|"Yes"| DISPATCH
    LOADED -->|"No"| VRAM_CALC["Estimate Required VRAM (Model Weights + KV Cache Context)"]
    VRAM_CALC --> FIT{"(Used VRAM + Est. VRAM) <= 85% Total VRAM?"}
    FIT -->|"Yes"| DISPATCH
    FIT -->|"No"| POLICY{"User Overflow Policy"}
    POLICY -->|"Auto-Unload Idle"| UNLOAD["Send keep_alive=0 to Idle Ollama Model & Load M"]
    POLICY -->|"Cloud Overflow"| REROUTE["Reroute Turn to Configured Budget Cloud Model"]
    POLICY -->|"Strict Local"| QUEUE["Pause & Queue Turn with Hardware Alert Banner"]
```

### 4.3 Automatic CPU-Offload Spill Detection
Often Ollama silently spills layers from GPU VRAM onto system CPU RAM when a user requests a large `num_ctx` context window (e.g., 32K tokens), causing generation speed to collapse from `65 tok/s` to `3 tok/s` while pegging CPU cores at 100%.
* Matrix inspects `size_vram / size` from `/api/ps`.
* If GPU residency drops below `80%` unintentional spill threshold, Matrix alerts the user and offers to either dynamically trim context via `.ag-memory-mcp` summarization or switch the heavy context turn to a cloud long-context model (e.g., Gemini 4).
