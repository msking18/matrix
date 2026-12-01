# 06 — Phased Roadmap & Atomic Implementation Plan

## 1. Guiding Engineering Principles

Per global execution rules:
1. **Strict Micro-Tasking:** Each phase below is broken into discrete, independently verifiable tasks. Never implement more than one atomic task block at a time.
2. **Mandatory SDK Compliance:** Always use `@google/genai` for Gemini models; never `@google/generative-ai`.
3. **3-Strike Rule & Dead-End Recording:** Any compiler error, test failure, or runtime bug that fails 3 consecutive fix attempts must be logged via `.ag-memory-mcp` `record_dead_end` and escalated to the user.
4. **Evidence Before Completion:** Every phase concludes with automated unit/integration tests and a `.ag-memory-mcp` session log entry.

---

## 2. Phase-by-Phase Delivery Roadmap

```mermaid
flowchart LR
    P1["Phase 1: Monorepo, SQLite Storage, LLM Gateway & Metering"] --> P2["Phase 2: Dual .ag-memory-mcp Bridge, Parity Engine & Hardware Guard"]
    P2 --> P3["Phase 3: VCS-Agnostic Isolation & Hybrid Code Provenance"]
    P3 --> P4["Phase 4: Desktop UI, Feature/Conversation DAG & FinOps Dashboard"]
    P4 --> P5["Phase 5: Provenance Treemap, Monaco Blame Gutter & Local Proxy"]
    P5 --> P6["Phase 6: E2E Chaos Failover Testing & Desktop Packaging"]
```

---

### Phase 1: Core Foundation, Unified LLM Gateway & Metering Ledger
**Goal:** Establish the TypeScript monorepo, `matrix.db` SQLite WAL storage layer, encrypted API key vault, multi-provider LLM adapters, and atomic token/cost metering ledger.

* **Task 1.1 — Monorepo & Shared Contracts (`packages/shared-types`, `packages/storage`):**
  - Initialize `pnpm` workspaces (`apps/desktop`, `apps/cli`, `packages/*`), TypeScript strict config, and `Vitest`.
  - Implement `matrix.db` connection manager (`better-sqlite3` in WAL mode) and schema migrations for `api_keys`, `usage_ledger`, `features`, `conversation_nodes`, and `provenance_spans`.
* **Task 1.2 — Zero-Trust API Key Vault, DLP Firewall & Quota Circuit Breakers (`packages/security-vault`, `packages/metering`):**
  - Implement OS hardware-backed API key encryption (Windows DPAPI / macOS Keychain / Linux `libsecret`), write-only Renderer IPC (`vault:storeKey`), and `VaultHttpSigner` (decrypts into zeroed `Buffer` solely during outbound TLS header attachment to pinned provider domains).
  - Build the Bidirectional DLP Secret Redaction Firewall (Aho-Corasick + HMAC fingerprint + Base64/Hex/Regex/Entropy scanner) scrubbing any key from prompts, tool outputs, terminal streams, `.ag-memory-mcp`, and logs.
  - Build quota evaluator checking daily/monthly USD and token caps (`80%` soft alert, `100%` hard circuit breaker).
* **Task 1.3 — Unified LLM Gateway Adapters & Dynamic Per-Key Model Discovery (`packages/llm-gateway`):**
  - Implement `GeminiAdapter` using `@google/genai` (`ai.models.list()` per-key capability discovery, streaming, `thinkingConfig`, function calling, cached token capture).
  - Implement `AnthropicAdapter` (`@anthropic-ai/sdk` with `anthropic.models.list()` + live `anthropic-ratelimit-*` header capture), `OpenAIAdapter` (`openai` with `openai.models.list()` + rate-limit headers), and `OpenRouterAdapter` (`/api/v1/models/user`, `/endpoints`, `/auth/key`, `/generation?id=`).
  - Implement Unified Local Runtime Adapter supporting **Ollama** (`/api/tags`, `/api/show`, `/api/ps`), **LM Studio** (`/api/v0/models` GGUF/MLX state & JIT TTL), **llama.cpp (`llama-server`)** (`/v1/models`, `/props`, `/slots`), **vLLM / SGLang** (`/v1/models`, `/metrics`), and **Apple MLX / LocalAI**.
* **Task 1.4 — Smart Router & Automatic Failover Engine (`packages/llm-gateway`):**
  - Implement role-pinned routing and automatic `429` / quota-exhaustion failover state machine.
* **Phase 1 Verification Gate:**
  - `pnpm --filter @matrix/storage test` & `pnpm --filter @matrix/llm-gateway test` pass 100%, verifying normalized token ledger rows and mid-stream `429` failover across mock provider streams.

---

### Phase 2: Dual `.ag-memory-mcp` Bridge, Antigravity/Codex Parity & Hardware Guard
**Goal:** Wire in cognitive memory continuity across model switches, Antigravity/Codex rules/skills/MCP execution, sandboxed terminals, and live CPU/RAM/GPU admission control.

* **Task 2.1 — Dual `.ag-memory-mcp` Bridge (`packages/memory-bridge`):**
  - Implement Path A: MCP Client Host spawning `.ag-memory-mcp` and auto-hydrating workspace status, file memories, and dead-ends.
  - Implement Path B: Direct read-only SQLite WAL reader querying project `.ag-memory-mcp` tables and `~/.ag-memory-mcp/global.db`.
  - Build the deterministic **Cognitive Handoff Compiler** (`<MATRIX_COGNITIVE_HANDOFF>`) for mid-session model hot-swapping.
* **Task 2.2 — Hardware Telemetry & VRAM Governor (`packages/hardware-guard`):**
  - Implement 2-second hardware poller (`systeminformation` + `nvidia-smi` / `rocm-smi` / Apple Metal + `ollama /api/ps`).
  - Implement pre-flight VRAM admission controller (`85%` threshold, idle Ollama model auto-unload, and cloud overflow routing).
* **Task 2.3 — Antigravity & Codex Parity Runtime (`packages/matrix-core`, `packages/sandbox`):**
  - Implement Hierarchical Rule Loader and programmatic gate interceptors (Step 0 Confidence Gate, 3-Strike Anti-Loop Interceptor, Plan Rigidity Lock).
  - Implement lazy `SKILL.md` frontmatter indexer and on-demand skill mounting.
  - Implement Universal MCP Client Host (`stdio`, `SSE`, `Streamable HTTP`) with cross-provider tool-schema normalization.
  - Implement `packages/sandbox` **4-Tier Execution Sandbox**:
    - *Tier 1:* OS-Kernel Native Process Sandbox (Windows AppContainer + Restricted Token + Job Objects + WFP network block; macOS `sandbox-exec` Seatbelt; Linux `bwrap`/Landlock + `unshare --net`).
    - *Tier 2:* Optional Container / WSL2 backend (`Docker`/`Podman`/`WSL2` with `--network=none`, `--pids-limit`, `CAP_DROP=ALL`).
    - *Tier 3:* Pre-turn atomic workspace checkpointing (`<100ms` rollback) + persistence-vector write lock (`.git/hooks/*`, `.git/config`, `.matrix/*`).
    - *Tier 4:* PowerShell/Bash AST command classifier, prefix auto-approval engine, and `BypassSandbox` UI approval gate.
* **Phase 2 Verification Gate:**
  - Automated integration test demonstrating a Claude turn hitting Strike 2 failure -> recording a dead-end in `.ag-memory-mcp` -> hot-swapping to Gemini 4 -> Gemini receiving the Cognitive Handoff Packet and avoiding the dead-end.

---

### Phase 3: VCS-Agnostic Isolation & Hybrid Code Provenance Engine
**Goal:** Enable parallel multi-agent execution in isolated workspaces and track line/AST-level model authorship across Git and non-Git VCS systems.

* **Task 3.1 — Live AST & Line-Hash Provenance Engine (`packages/vcs-provenance`):**
  - Integrate Tree-sitter symbol extraction and normalized per-line SHA-256 content hashing.
  - Hook into agent file-write/edit tools and workspace file watchers (`chokidar`) to reconcile human vs. LLM line shifts in `provenance_spans`.
* **Task 3.2 — Pluggable VCS Isolation & Provenance Adapters (`packages/vcs-provenance`):**
  - Implement `GitAdapter` (`git worktree` isolation + `refs/notes/matrix` JSON provenance storage).
  - Implement `JujutsuAdapter` (`jj workspace`), `MercurialAdapter` (`hg share`), `SvnAdapter`, and `UniversalSidecarAdapter` (`.matrix/provenance.jsonl`).
* **Task 3.3 — Code Survival ROI Calculator (`packages/metering`):**
  - Join `provenance_spans` against `usage_ledger` to compute surviving line ratios, cost-per-surviving-block, and dead-end waste metrics per model and feature.
* **Phase 3 Verification Gate:**
  - Fixture tests across Git, `jj`/`hg`, and plain directory adapters proving that multi-model edits followed by human line insertions and commits preserve exact line-to-model attribution.

---

### Phase 4: Desktop Shell, Feature & Conversation DAG UI & Metering Dashboard
**Goal:** Deliver the Electron + React 19 desktop control plane featuring the interactive `@xyflow/react` conversation graph and the comprehensive FinOps & Hardware Dashboard.

* **Task 4.1 — Electron Shell & Typed IPC Bridge (`apps/desktop`):**
  - Scaffold Electron main/preload/renderer with strict context isolation and real-time event streaming from `matrix-core`.
* **Task 4.2 — Feature & Conversation DAG Canvas (`apps/desktop/src/features/dag`):**
  - Build custom `@xyflow/react` nodes (`FeatureEpicNode`, `ConversationBranchNode`, `WorktreeArenaNode`, `MemoryADRNode`, `DeadEndNode`, `CommitProvenanceNode`) and animated handoff edges.
  - Implement one-click **Mid-Node Model Hot-Swap** and **Fork Arena (2–3 Models)** workflows.
* **Task 4.3 — Logistics, Metering & Hardware Governor Dashboard (`apps/desktop/src/features/dashboard`):**
  - Build API Key & Quota Command Center cards with burn-rate forecasting.
  - Build daily/monthly/model/feature token & cost charts, Code Survival ROI scatter plots, and live CPU/RAM/GPU VRAM telemetry drawers.
* **Phase 4 Verification Gate:**
  - Desktop UI renders a 500-node synthetic feature graph at 60 FPS and accurately updates token/cost/VRAM gauges during live streamed turns.

---

### Phase 5: Provenance Heatmap, Monaco Blame Gutter & Local CLI Proxy
**Goal:** Surface visual code attribution inside the codebase explorer and capture external CLI invocations via the local gateway proxy.

* **Task 5.1 — Repository Provenance Treemap & Monaco Blame Gutter (`apps/desktop/src/features/provenance`):**
  - Build interactive repository treemap colored by authoring LLM model.
  - Integrate Monaco Editor diff/review pane with color-coded Model Attribution Gutters and click-to-jump popovers linking lines of code back to their DAG conversation node and `.ag-memory-mcp` ADR.
* **Task 5.2 — Local Gateway Proxy (`127.0.0.1:11435`) & Headless CLI (`apps/cli`):**
  - Expose local OpenAI/Anthropic-compatible proxy endpoints for external terminal CLIs (`codex`, `claude`).
  - Ship `matrix blame <file>` and `matrix stats` CLI subcommands for terminal power users.
* **Phase 5 Verification Gate:**
  - Clicking any line in the Monaco Blame Gutter opens the exact originating DAG node, model ID, token cost, and `.ag-memory-mcp` ADR.

---

### Phase 6: End-to-End Verification, Chaos Failover Benchmarks & Packaging
**Goal:** Stress-test multi-agent concurrency, hardware overload protection, and cross-model failovers before packaging desktop installers.

* **Task 6.1 — Chaos & Hardware Stress Suite (`tests/e2e`):**
  - Simulate concurrent `429` quota exhaustion, mid-turn Ollama VRAM saturation (`>85%`), and 3-Strike build failure loops.
* **Task 6.2 — Cross-Platform Packaging (`electron-builder`):**
  - Package native installers for Windows (NSIS), macOS (DMG), and Linux (AppImage) with native SQLite/PTY binaries.

---

## 3. Key Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation Strategy |
| :--- | :--- | :--- | :--- |
| **Line-level provenance drift after heavy human refactoring** | Medium | High | Combine Tree-sitter AST symbol paths (`Class.method`) with rolling line-content SHA-256 hashes and Myers diff reconciliation on every file save. |
| **Ollama silent CPU spill causing system freeze on large contexts** | High | High | Inspect `/api/ps` `size_vram / size` before and during local turns; auto-trim context via `.ag-memory-mcp` summaries or overflow to cloud long-context models if VRAM residency drops below 80%. |
| **SQLite lock contention during 4+ parallel worktree agent turns** | Medium | High | Enable `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;` on both `matrix.db` and `.ag-memory-mcp` connections, routing writes through a single serialized transaction queue in `matrix-core`. |
| **Provider SDK schema divergence for thinking/reasoning blocks** | High | Medium | Store provider-agnostic reasoning summaries in the Matrix DAG and compile clean `<MATRIX_COGNITIVE_HANDOFF>` packets when switching between model families. |
