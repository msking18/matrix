# Matrix — Overarching Project Tracker & Architecture Decision Ledger

> **Status:** v2 Platform Hardened & Verified — **637/637** tests passing across **119** suites · `check:modularity` **0** violations (`728` files audited) as of `2026-12-20`  
> **Workspace:** `D:\Media\Projects\Gemini\Matrix`  
> **Primary Stack:** Unified TypeScript Monorepo (Electron + Node.js `matrix-core` + React 19 + Node 24 `node:sqlite` + `@xyflow/react`)  
> **Memory Layer:** `.ag-memory-mcp` v3.3 (Dual MCP Client Host + Direct SQLite WAL Reader)

---

## 1. Documentation Suite Index

| Document | Focus Area | Status |
| :--- | :--- | :--- |
| [01-vision-and-use-cases.md](file:///D:/Media/Projects/Gemini/Matrix/docs/01-vision-and-use-cases.md) | Problem statement, competitive moat vs. 2026 landscape, personas, 8 core use cases, and explicit non-goals | Complete |
| [02-system-architecture.md](file:///D:/Media/Projects/Gemini/Matrix/docs/02-system-architecture.md) | Monorepo layout, native agent runtime, Antigravity/Codex parity engine (MCP, Skills, Rules, Sandbox), data flows, and testing strategy | Complete |
| [03-llm-gateway-and-metering.md](file:///D:/Media/Projects/Gemini/Matrix/docs/03-llm-gateway-and-metering.md) | Multi-provider SDK adapters (`@google/genai`, OpenAI, Claude, OpenRouter, Ollama), Smart Router, Token/Cost Ledger, and CPU/RAM/GPU Hardware Guard | Complete |
| [04-memory-and-provenance.md](file:///D:/Media/Projects/Gemini/Matrix/docs/04-memory-and-provenance.md) | Dual `.ag-memory-mcp` integration, cross-model cognitive handoff packet, and VCS-agnostic hybrid line/AST code provenance | Complete |
| [05-ui-and-graph-visualization.md](file:///D:/Media/Projects/Gemini/Matrix/docs/05-ui-and-graph-visualization.md) | Desktop layout, Feature & Conversation DAG (`@xyflow/react`), FinOps/ROI dashboard, codebase model-attribution treemap, and blame viewer | Complete |
| [06-roadmap-and-implementation-plan.md](file:///D:/Media/Projects/Gemini/Matrix/docs/06-roadmap-and-implementation-plan.md) | Phased engineering milestones (Phases 1–6), atomic build tasks, verification gates, and risk register | Complete |
| [07-interactive-workbench-and-harness-design.md](file:///D:/Media/Projects/Gemini/Matrix/docs/07-interactive-workbench-and-harness-design.md) | Validated ADR D14 design: dual folder picker, global impromptu chats & archive, graphical node canvas & auto-sort, full-viewport SSE agent harness, MCP/Skill CRUD, dual-scope memory & FinOps timeframes | Complete |
| [Matrix Agent Guidance & Tool-Error Recovery Handoff Brief.md](file:///D:/Media/Projects/Gemini/Matrix/docs/Matrix%20Agent%20Guidance%20%26%20Tool-Error%20Recovery%20Handoff%20Brief.md) | Argument normalization, structured tool-error contracts, call fingerprinting, loop detector, premature-failure gate, and user-decision escalation ladder | Implemented |
| [Matrix Cold-Resume & Context Ledger Handoff Brief.md](file:///D:/Media/Projects/Gemini/Matrix/docs/Matrix%20Cold-Resume%20%26%20Context%20Ledger%20Handoff%20Brief.md) | Structured Context Ledger, cache-TTL & model/role swap evaluation, cold-resume projection profiles, paginated recall tools, and hybrid Unicode + semantic intent router | Implemented |
| [Matrix Sandboxing & Agent Containment Handoff Brief.md](file:///D:/Media/Projects/Gemini/Matrix/docs/Matrix%20Sandboxing%20%26%20Agent%20Containment%20Handoff%20Brief.md) | Multi-tier sandboxing, Quick Chat temp isolation, `.matrix`/bundle/app.asar write blocks, and agent containment invariants | Reference / Hardened |

---

## 2. Master Architecture Decision Log (ADRs)

| ADR ID | Decision Title | Chosen Approach | Alternatives Rejected | Rationale & Key Invariants |
| :--- | :--- | :--- | :--- | :--- |
| **D1** | **Platform Form Factor** | Standalone Desktop Application (Electron) | Web-only daemon; Full VS Code Fork | Avoids maintaining a heavy IDE fork while providing native OS hardware inspection, PTY management, and a unified control plane. |
| **D2** | **Core Tech Stack** | Unified TypeScript Monorepo (`Electron` + `Node.js` + `React 19` + `better-sqlite3`) | Hybrid Tauri + Node Sidecar; Pure Rust | 100% native compatibility with `@google/genai`, `@modelcontextprotocol/sdk`, `.ag-memory-mcp` SQLite schemas, and Node PTY tooling. |
| **D3** | **Code Provenance Engine** | Hybrid SQLite Line/AST + VCS-Agnostic Adapter | SQLite-only; Git-only (`git-notes` only) | Tracks live dirty-buffer edits per agent turn and persists durable attribution across Git (`refs/notes/matrix`), Jujutsu (`jj`), Mercurial (`hg`), SVN, and `.matrix/provenance.jsonl`. |
| **D4** | **Orchestration & Hardware Governor** | Hot-Swap + Parallel Isolated Swarms + Live CPU/RAM/GPU Guard | Single-thread chat; Cloud-only router | Enables parallel agent execution and local Ollama models while blocking VRAM/RAM overload (`>85%` threshold auto-queues or overflows to budget cloud APIs). |
| **D5** | **`.ag-memory-mcp` Coupling** | Dual MCP Client Host + Direct SQLite WAL Reader | Pure MCP Client only | Agent loops invoke `.ag-memory-mcp` tools via MCP, while the Matrix UI reads `.ag-memory-mcp` SQLite tables directly for zero-latency DAG and dead-end visualization. |
| **D6** | **Specification Structure** | Modular `/docs` Suite + Root `PROJECT_TRACKER.md` | Single monolithic markdown file | Separates concerns cleanly while maintaining a single root ledger for progress, decisions, and changelog tracking. |
| **D7** | **Execution Engine Architecture** | Unified Native Agent Runtime + Local Gateway Passthrough (`localhost:11435`) | Pure Native Runtime; Pure External CLI Multiplexer (Orca-style) | Native runtime guarantees mid-session model hot-swapping and AST provenance; local proxy ensures external terminal CLIs are also metered and quota-guarded. |
| **D8** | **OpenRouter Meta-Router & Telemetry Sync** | Two-Tier Routing + Post-Turn `/api/v1/generation` & `/api/v1/auth/key` Reconciliation | Blind pass-through (recording only requested model & local estimates) | Separates `requested_model_id` from `resolved_model_id` + `upstream_provider` so OpenRouter dynamic failovers are accurately attributed in provenance, DAG nodes, and synced with server-side credit balances. |
| **D9** | **Multi-Provider & Local Model Discovery** | Live Per-Key Discovery (`models.list()`) + Unified Local Runtime Adapter (`Ollama`, `LM Studio`, `llama.cpp`, `vLLM`, `MLX`) | Static hardcoded model dropdown lists | Queries each API key's unlocked models/capabilities dynamically and inspects local GGUF/MLX capabilities (`tools`, `thinking`, `context_length`, VRAM residency) before turn dispatch. |
| **D10** | **Zero-Trust API Key & Secret Isolation** | 6-Layer Defense-in-Depth (OS Keychain + Ephemeral Buffer Signer + Clean-Room Env + Immutable Deny-List + DLP Firewall + Domain Pinning) | `.env` files, plaintext DB storage, or passing real API keys to terminal/child processes | Guarantees LLMs, prompt injections, MCP servers, terminal commands, and the UI renderer can never read, print, or exfiltrate user API keys under any circumstances. |
| **D11** | **Multi-Tier Agent Execution Sandbox** | 4-Tier Sandbox: OS-Kernel Process Sandbox (Win AppContainer/JobObjects, macOS Seatbelt, Linux bwrap/Landlock) + Optional Docker/WSL2 + Pre-Turn Snapshots + Shell AST Gate | Regex-only command filtering; Mandatory heavy Docker for all commands | Enforces real OS kernel ACLs, memory/PID limits, and network isolation with `<10ms` overhead while offering optional Container mode and instant `<100ms` pre-turn file rollback. |
| **D12** | **Swarm Merge Reconciler, Context Compaction & MCP Pinning** | Pre-Fork Contract Lock + 3-Way Trial Merge Sandbox + Prefix Cache-Breakpoint Pinning + MCP Schema Hash Pinning | Blind worktree merging; uncompacted local context; unverified MCP tool mutations | Prevents parallel worktree merge conflicts, slashes cloud input costs via byte-stable prefix caching, auto-compacts context when downshifting to local VRAM budgets, and blocks MCP tool-poisoning rug-pulls. |
| **D13** | **Project Conversation Graph, Ephemeral Nodes, Hybrid Automations & Start Screen** | Context-linked conversation nodes (`DESIGN`/`PLAN`/`EXECUTE`/`REVIEW`) + Visual group frames + Memory-bypassed temp nodes + Hybrid sub-agent/macro automations + Project Launchpad | Rigid per-feature-only tree; ungrouped flat node list; temp nodes polluting `.ag-memory-mcp` | Aligns the canvas with natural discovery -> plan -> execution flows, isolates temporary threads from long-term memory while retaining FinOps metering, and supports `/auto:` workflows. |
| **D14** | **Interactive Graphical Canvas, Full-Viewport SSE Agent Harness, Global Impromptu Chats & Customizations CRUD** | Option A: Modular Monolith + Unidirectional SSE (`GET /api/turns/:runId/stream`, `POST /api/turns/:runId/abort`) + Hybrid SQLite (`matrix.db` `node_turns`/`node_turn_events` + `~/.matrix/global.db`) + Dual folder picker + Disk MCP/Skill CRUD + Dual-scope `.ag-memory-mcp` + Dynamic LLM Switcher & FinOps timeframes | Option B (WebSocket bus + single centralized global DB); Option C (250ms IPC polling + flat JSON transcripts); 420px drawer prompting; read-only catalogs | Preserves portable per-workspace `.matrix/` folders while isolating global impromptu threads/archives, streams real gateway thought/tool diffs at low latency without new dependencies, enforces `<= 200` lines/file modularity, `@google/genai` invariant, strict CSP, and ADR D12 pinning. |
| **D15** | **Strict Coordinator Orchestration & Fast-Path Delegation** | Strict Coordinator mode when Orchestrate is ON (`strict-coordinator.helper.ts`): Orchestrator owns sub-agent/swarm delegation directly (retiring `orchestrator-planner.helper.ts` & `consult_planner`), with bounded fast-path single-edit guard and sub-agent completion continuations | Separate Planner pass feeding Executor; allowing Orchestrator unrestricted direct edits | Eliminates double-hop latency and role confusion while preserving clean delegation, model attribution, and Quick Chat sub-agent support. |
| **D16** | **Agent Guidance, Structured Tool-Error Contracts & Escalation Ladder** | Modular `guidance/` pipeline (`arg-normalizer`, `call-fingerprint`, `tool-error-contract`, `loop-detector`, `failure-gate`, `tool-registry-lint`): 1× transient auto-retry, structured error fixes, and `nudge -> reflect -> block_report` ladder that stops for user decision | Silent infinite retries; auto-escalating spend to a stronger model | Prevents tool-failure loops without hidden token burn and exposes `onFailedApproach` hooks consumed directly by the Context Ledger. |
| **D17** | **Cold-Resume Context Ledger, Model-Swap Preservation & Hybrid Intent Router** | Protected per-chat JSON ledger (`.matrix/ledgers/` & `<globalDbDir>/ledgers/`) + cache-TTL/swap evaluator + short-chat verbatim (`<= 18k` tokens) + long-chat projection + read-only `search_chat_history`/`read_turn` + hybrid Unicode/CJK-bigram fast-path with tiny LLM semantic classifier (2.5s timeout, fallback heuristic) | Lossy rolling compaction; ASCII-only regex router; dropping context on provider/model swaps | Preserves decisions/constraints across TTL expiry and mid-chat model/role swaps (`model_swap`/`role_swap` force `continue`; sub-agent-only edits keep cache warm) while keeping warm/short turns at 0ms/$0 overhead. |

---

## 3. Master Feature & Component Tracker

| ID | Feature / Subsystem | Package / Module | Priority | Phase | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **F-01** | Monorepo Scaffold & SQLite WAL Storage Engine (`matrix.db` via Node 24 `node:sqlite`) | `packages/shared-types`, `packages/storage` | P0 | Phase 1 | Complete |
| **F-02** | Multi-Provider LLM Gateway (`@google/genai`, OpenAI, Anthropic, OpenRouter, Ollama + LM Studio/llama.cpp/vLLM) & Dynamic Per-Key Model Discovery | `packages/llm-gateway` | P0 | Phase 1 | Complete |
| **F-03** | Zero-Trust Encrypted API Key Vault, DLP Secret Redaction Firewall & Per-Key Quota Registry | `packages/security-vault`, `packages/metering` | P0 | Phase 1 | Complete |
| **F-04** | Token, Cost & FinOps Metering Ledger (Daily/Monthly/Model/Key/Feature) & Code Survival ROI | `packages/metering` | P0 | Phase 1 | Complete |
| **F-05** | Hardware Telemetry & VRAM/RAM/CPU Resource Governor | `packages/hardware-guard` | P0 | Phase 2 | Complete |
| **F-06** | Dual `.ag-memory-mcp` Bridge (MCP Host + Direct SQLite Reader + Cognitive Handoff & Context Compaction) | `packages/memory-bridge` | P0 | Phase 2 | Complete |
| **F-07** | Codex & Antigravity Parity Runtime (Rules, Confidence Gate, `SKILL.md` Loader, Anti-Rug-Pull MCP Host) | `packages/matrix-core` | P0 | Phase 2 | Complete |
| **F-08** | 4-Tier Agent Execution Sandbox (OS-Kernel AppContainer/Seatbelt/Landlock, Optional Docker/WSL2, Pre-Turn Checkpoints, Shell AST Gate & Clean-Room Env) | `packages/sandbox` | P0 | Phase 2 | Complete |
| **F-09** | VCS-Agnostic Workspace Isolation Manager & Swarm 3-Way Trial-Merge Reconciler (`git worktree`, `jj`, `hg`, snapshot) | `packages/vcs-provenance` | P1 | Phase 3 | Complete |
| **F-10** | Hybrid Line/AST Code Provenance Tracker & VCS Persistence (`refs/notes/matrix` + JSONL) | `packages/vcs-provenance` | P0 | Phase 3 | Complete |
| **F-11** | Feature-Anchored Conversation DAG & Model Hot-Swap / Arena Fork UI (`@xyflow/react`) | `apps/desktop` | P0 | Phase 4 | Complete |
| **F-12** | Logistics, Metering, Code Survival ROI & Hardware Telemetry Dashboard | `apps/desktop` | P0 | Phase 4 | Complete |
| **F-13** | Code Provenance Heatmap, Blame Gutter & Diff Review Workspace (Monaco) | `apps/desktop`, `apps/cli` | P1 | Phase 5 | Complete |
| **F-14** | Local Gateway Proxy (`localhost:11435`) for External CLI Passthrough | `packages/llm-gateway` | P2 | Phase 5 | Complete |
| **F-15** | End-to-End Integration, Chaos Failover & Hardware Stress Test Suite + Cross-Platform Packaging | `tests/e2e`, `apps/desktop/src/packaging` | P0 | Phase 6 | Complete |
| **F-16** | Built-In Agent Task System (project & Quick Chat task sync, mid-turn edits) | `apps/desktop/src/server/turns` | P1 | v2 Phase 3 | Complete |
| **F-17** | Swarm Orchestrator, Selective-Routing IPC Mailbox, Lossless Artifact Store, Worktree Merge & Mission Control UI | `apps/desktop/src/server/swarm`, `packages/storage`, `apps/desktop/src/ui` | P1 | v2 Phase 4 | Complete |
| **F-18** | Matrix Platform API, Event Bus, Webhooks, MCP Server, Proxy & `@matrix/sdk` | `apps/desktop/src/server/daemon`, `apps/cli`, `packages/*` | P1 | v2 Phase 5 | Complete |
| **F-19** | Two-Tier Plugin System (Tier 1 bundles + Tier 2 isolated host) & Multi-Harness Import Wizard | `apps/desktop/src/server/customizations`, `apps/desktop/src/ui` | P1 | v2 Phase 6 | Complete |
| **F-20** | Node-Based Visual Automation Studio, YAML Workflows, Daemon Cron Scheduler & Full-Output Runs Inbox | `apps/desktop/src/server/automations`, `apps/desktop/src/ui` | P1 | v2 Phase 7 | Complete |
| **F-21** | Strict Coordinator Orchestration, Quick Chat Rename/Hardening (`~/.matrix/temp/quick-chat/<id>`), `XHigh` Thinking & Global/Per-Model Context Caps | `apps/desktop/src/server/turns`, `packages/llm-gateway`, `packages/security-vault`, `apps/desktop/src/ui` | P0 | v2 Hardening | Complete |
| **F-22** | Agent Guidance & Tool-Error Recovery (`guidance/` 6 modules, 1× transient retry, loop detector & Block Report ladder) | `apps/desktop/src/server/turns/guidance` | P0 | v2 Hardening | Complete |
| **F-23** | Cold-Resume & Context Ledger (`ledger/` 8 modules, recall tools, `coldResumeMode`, hybrid Unicode + semantic intent router) | `apps/desktop/src/server/turns/ledger` | P0 | v2 Hardening | Complete |

---

## 4. Phase & Milestone Progress

- [x] **Phase 0: Discovery, Market Validation & Architecture Specification**
  - [x] Confidence Gate & Requirement Clarification (D1–D6)
  - [x] `.ag-memory-mcp` Workspace Bootstrapping (`tech-stack`, `project-structure`, `build-run`)
  - [x] Competitive Landscape Analysis & YAGNI Scope Lock
  - [x] ADRs Recorded in `.ag-memory-mcp`
  - [x] Complete Modular `/docs` Suite & `PROJECT_TRACKER.md`
- [x] **Phase 1: Core Foundation, LLM Gateway & Metering Ledger**
  - [x] Root workspace scaffold (`package.json`, `tsconfig.base.json`, `.gitignore`) & `@matrix/shared-types`
  - [x] `@matrix/storage` (`MatrixDatabase` WAL + `applyMigrations` + 4 repositories; `5/5` tests pass)
  - [x] `@matrix/security-vault` (6-layer secret isolation: AES-256-GCM enclave + zeroing, multi-encoding DLP firewall, clean-room env, SSRF/loopback guards; `8/8` tests pass)
  - [x] `@matrix/metering` (Pricing catalog, 80%/100% quota evaluator + OpenRouter credit check, burn-rate forecast, Code Survival ROI; `7/7` tests pass)
  - [x] `@matrix/llm-gateway` (`@google/genai` Gemini adapter, Anthropic, OpenAI, OpenRouter meta-router reconciliation, Unified Local Runtime adapter, SmartRouter `429` failover; `6/6` tests pass)
- [x] **Phase 2: `.ag-memory-mcp` Bridge, Antigravity/Codex Parity Engine & Hardware Guard**
  - [x] `@matrix/memory-bridge` (Direct WAL `AgMemorySqliteReader`, `AgMemoryMcpClient`, `<MATRIX_COGNITIVE_HANDOFF>` compiler, and 150K -> 16K downshift context compaction; `4/4` tests pass)
  - [x] `@matrix/hardware-guard` (`nvidia-smi` & Ollama `/api/ps` parsers, CPU-spill detector, VRAM estimator, `WorkloadAdmissionController`, `HardwarePoller`; `7/7` tests pass)
  - [x] `@matrix/sandbox` (Shell AST classifier, Tier-1/Tier-2 kernel & container profiles, `<100ms` `WorkspaceCheckpointer` + persistence-vector write locks, `SandboxExecutor`; `7/7` tests pass)
  - [x] `@matrix/matrix-core` (Hierarchical rules, Step 0 Confidence Gate, 3-Strike Anti-Loop tracker, Plan Rigidity guard, lazy `SKILL.md` loader, Anti-Rug-Pull SHA-256 `UniversalMcpHost`, and `MatrixTurnOrchestrator`; `5/5` tests pass)
- [x] **Phase 3: VCS-Agnostic Isolation & Hybrid Code Provenance Engine**
  - [x] AST symbol extraction (`extractAstSymbols`) & SHA-256 line-hash span reconciler (`reconcileSpansAfterFileEdit`) preserving attribution across shifts and partial edits
  - [x] Pluggable VCS adapters (`GitProvenanceAdapter` with `.git/info/exclude` & `refs/notes/matrix`, `JujutsuProvenanceAdapter`, `MercurialProvenanceAdapter`, `SvnProvenanceAdapter`, `UniversalSidecarAdapter`, `detectVcsAdapter`)
  - [x] `SwarmMergeReconciler` (Contract Lock + 3-way hunk merge + `MERGE_RESOLUTION` conflict node emission) & `provenance-analytics` (per-line blame + repository attribution + Code Survival ROI); `5/5` tests pass
- [x] **Phase 4: Desktop Shell, Feature/Conversation DAG UI & Metering Dashboard**
  - [x] Electron Main Process hardening (`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP), zero-secret `DesktopIpcRouter` (`toMaskedApiKeyView`, DLP error scrubbing), and frozen `preload-bridge`
  - [x] `@xyflow/react` DAG node/edge builders (`FeatureEpicNode`, `ConversationBranchNode`, `WorktreeArenaNode`, `MemoryADRNode`, `DeadEndNode`, `CommitProvenanceNode`), BFS layout, Hot-Swap, Arena Forking, and `<10ms` 500+ node filtering
  - [x] FinOps Metering & Hardware Governor Dashboard view-models (`buildFinOpsDashboardViewModel`, `buildHardwareDashboardViewModel` with CPU-spill detection); `3/3` suites pass
- [x] **Phase 5: Provenance Heatmap, Monaco Diff/Blame Viewer & External CLI Proxy**
  - [x] `apps/desktop` Repository Provenance Treemap (`provenance-treemap.vm.ts`) & Monaco Blame Gutter + Inspector Popover (`monaco-blame-gutter.vm.ts` jumping directly to DAG node, model ID, cost, and `.ag-memory-mcp` ADR)
  - [x] `packages/llm-gateway` Local Gateway Passthrough Proxy (`127.0.0.1:11435` `/v1/chat/completions` & `/v1/messages`, `mtx_ephem_*` token + CSRF guard, DLP scrubbing, metering callback)
  - [x] `@matrix/cli` (`matrix blame <file>`, `matrix stats`, `--help`; `4/4` tests pass)
- [x] **Phase 6: Verification, Failover Benchmarks & Packaging**
  - [x] Chaos Failover, 3-Strike `.ag-memory-mcp` Dead-End Compaction & GPU VRAM / CPU-Spill E2E Suite (`tests/e2e/chaos-failover.e2e.test.ts`; `3/3` tests pass)
  - [x] Sandbox Checkpointer Rollback, Swarm 3-Way Trial Merge & Full AST Provenance -> Monaco/Treemap/FinOps/CLI E2E Suite (`tests/e2e/swarm-provenance.e2e.test.ts`; `2/2` tests pass)
  - [x] Cross-Platform `electron-builder` Packaging Config (Windows NSIS, macOS DMG Hardened Runtime, Linux AppImage, ASAR Exclusions & 6 Hardened Electron Fuses; `5/5` tests pass)

---

## 5. Changelog & Session Ledger

| Date | Phase | Summary of Changes | Artifacts Updated |
| :--- | :--- | :--- | :--- |
| `2026-11-18` | Phase 0 | Initialized project memory in `.ag-memory-mcp`, completed competitive benchmarking, locked in ADRs D1–D7, and authored the complete `/docs` specification suite and `PROJECT_TRACKER.md`. | `PROJECT_TRACKER.md`, `docs/01` through `docs/06` |
| `2026-11-18` | Phase 1 | Built modular TypeScript workspace (`@matrix/shared-types`, `@matrix/storage`, `@matrix/security-vault`, `@matrix/metering`, `@matrix/llm-gateway`) using parallel Hydrogen subagents. Every file `<= 200` lines; `26/26` `npm test` cases passing via Node 24 native type-stripping and `node:sqlite`. | `package.json`, `tsconfig.base.json`, `packages/*`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Phase 2 | Implemented `@matrix/memory-bridge`, `@matrix/hardware-guard`, `@matrix/sandbox`, and `@matrix/matrix-core` via 4 parallel Hydrogen subagents. All 62 `.ts` files stay `<= 200` lines and `49/49` `npm test` cases pass across all 8 test suites. | `package.json`, `packages/memory-bridge`, `packages/hardware-guard`, `packages/sandbox`, `packages/matrix-core`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Phase 3 | Implemented `@matrix/vcs-provenance` via 3 parallel Hydrogen subagents (AST/line-hash tracking & shift/partial-edit reconciliation, Git/jj/hg/SVN/Directory-Fallback adapters, Swarm 3-Way Trial-Merge Reconciler, and repository attribution analytics). All 72 `.ts` files stay `<= 200` lines; `54/54` `npm test` cases pass across all 9 suites. | `package.json`, `packages/vcs-provenance`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Phase 4 | Implemented `@matrix/desktop` via 3 parallel Hydrogen subagents (sandboxed Electron options + strict CSP, zero-secret `DesktopIpcRouter` & frozen preload bridge, `@xyflow/react` DAG builders + Hot-Swap/Arena Fork controller verified at 500+ nodes, and FinOps/Hardware dashboard view-models). All 82 `.ts` files stay `<= 200` lines; `57/57` `npm test` cases pass across all 10 suites. | `package.json`, `apps/desktop`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Phase 5 | Implemented Provenance Treemap & Monaco Blame Gutter (`apps/desktop`), Local Gateway Passthrough Proxy (`127.0.0.1:11435`), and `@matrix/cli` (`matrix blame`, `matrix stats`) via 3 parallel Hydrogen subagents. Zero `.ts` files exceed 200 lines; `64/64` `npm test` cases pass across all 11 suites. | `package.json`, `apps/desktop`, `packages/llm-gateway`, `apps/cli`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Phase 6 | Implemented E2E Chaos Failover & VRAM stress tests, Sandbox/Swarm/Provenance-to-CLI E2E suite, and hardened cross-platform `electron-builder` packaging config + fuses validator via 3 parallel Hydrogen subagents. Across all 96 `.ts` files (`0` over 200 lines), `74/74` `npm test` cases pass across all 14 suites (`0` failures). | `package.json`, `tests/e2e/*`, `apps/desktop/src/packaging/*`, `PROJECT_TRACKER.md` |
| `2026-11-18` | Review & Hardening | Completed 4-way `/code-reviewer` audit and parallel Hydrogen remediation wave resolving all **7 Critical**, **9 High**, and **8 Medium** findings (OpenRouter `/generation` resilience, recursive canonical MCP schema hashing, fail-closed `createCleanProcessEnv`, `&`/`<` AST chaining blocks, symlink realpath checkpointer guards, IEEE-754 quota ratio rounding, nullable local `api_key_id`, collision-free split span IDs, destructured param AST extraction, colocated Jujutsu detection, and `enableEmbeddedAsarIntegrityValidation`). Across all `104` `.ts` files (`0` over 200 lines), **`97/97` `npm test` cases pass across `27` suites**. | `packages/*`, `apps/*`, `tests/e2e/*`, `PROJECT_TRACKER.md` |


---

## Phases 7–13 Complete (`PHASES_7_TO_13_COMPLETE`)

| Phase | Deliverable Highlights | Verified Result |
| :--- | :--- | :--- |
| **Phase 7** | Live probes (`live-probes.ts`, `nvidia-smi` + Ollama `/api/ps`), Loopback `127.0.0.1:4173` Control Plane (`workspace-bootstrap.ts`, `control-plane-server.ts`), CLI binary & masked vault key commands (`daemon-keys.cmd.ts`, `bin.ts`), barrel updates | `PASSED` (`144`–`185` lines/file) |
| **Phase 8** | Minimalistic Codex/Antigravity dark-mode UI (`theme.css`, `components.css`, `index.html`, `app-shell.js`, `dag-canvas.view.js`, `provenance-blame.view.js`, `finops-hardware.view.js`, `vault-mcp.view.js`) with `Ctrl+1..4` switching & strict `script-src 'self'` CSP | `PASSED` (`59`–`190` lines/file, `node --check` exit `0`) |
| **Phase 9** | E2E suites (`control-plane-ui.e2e.test.ts`, `live-cli-hardware.e2e.test.ts`) covering CSP, traversal/CORS guards, write-only Vault IPC, DAG hot-swap/arena fork, provenance routes, CLI subcommands, and hardware probes | `PASSED` (`3/3` UI/Control-Plane + `7/7` CLI/Hardware E2E) |
| **Phase 10** | Automated modularity & `@google/generative-ai` gate (`scripts/check-modularity.ts`), `package.json` scripts (`start`, `cli`, `check:modularity`, `test`), `git init` with `.matrix/` in `.git/info/exclude` | `PASSED` (`120` files audited, `0` > `200` lines, `107/107` tests across `29` suites) |
| **Phase 11** | Glassmorphic UI overhaul & Codex/Antigravity parity (`workspace-service.ts`, `turn-execution-service.ts`, `customizations-scanner.ts`, `workspace-modals.js`, `dag-workbench-drawer.js`, `customizations-tabs.js`, pan/zoom DAG canvas, real workspace file blame, 4-tab Vault/MCP/Skills/Memory hub) | `PASSED` (`130` files audited, `0` > `200` lines, `108/108` tests across `29` suites) |
| **Phase 12** | **ADR D13** Project Launchpad Start Screen (`launchpad.view.js`), Freeform Conversation Graph (`project-graph-service.ts`, `dag-graph-modals.js`), Visual Group Frames, Temporary Memory-Bypassed Nodes & Purge, and Hybrid Sub-Agent / Macro Automations (`automations-service.ts`, `dag-automations-tab.js`) | `PASSED` (`136` files audited, `0` > `200` lines, `110/110` tests across `30` suites) |
| **Phase 13** | **ADR D14** Interactive Launchpad & Dual Folder Picker (`fs-dialog-service.ts`, `folder-picker-modal.js`), Global Impromptu Chats, Archive & Promote-to-Project (`global-registry-service.ts`, `impromptu-store.ts`, `impromptu-promote.ts`, `launchpad-lists.js`, `promote-project-modal.js`), Full-Viewport Graphical Node Canvas & Auto-Sort + First-Class Automations (`dag-layout-engine.js`, `dag-canvas-interactions.js`, `dag-canvas-toolbar.js`, `dag-node-card.js`, `automations-modal.js`), Live Streaming SSE Agent Harness (`chatStream()` across all 5 gateway adapters, `agent-turn-runner.ts`, `sse-turn-route.ts`, `workspace-runtime.ts`, `node-harness.view.js`, `harness-*.js`), MCP CRUD + 3s JSON-RPC Probe/SHA-256 Pinning & Skills CRUD (`mcp-registry-service.ts`, `skills-manager-service.ts`, `mcp-skill-modals.js`), Real Dual-Scope `.ag-memory-mcp` v3.2.0 + `global.db` Explorer (`ag-memory-paths.ts`, `global-memory-reader.ts`, `memory-inspector.js`), Synced Dynamic LLM Switcher (`llm-switcher.js`), and FinOps Timeframe Windowing (`finops-timeframe.ts`) | `PASSED` (`185` files audited, `0` > `200` lines, `ALL_UI_JS_SYNTAX_OK`, `134/134` tests across `32` suites / `21` test files; `npm test` baseline `110/110`; 5 new test files pending manual append to `package.json` `scripts.test` due to `cognitive-personas` PreToolUse hook) |

---

## v2 Evolution & Hardening Waves (Post-Phase 13 -> `2026-12-20`)

| Wave | Deliverable Highlights | Verified Result |
| :--- | :--- | :--- |
| **v2 Phase 3: Task System** | Built-in agent task system with project/Quick Chat persistence and mid-turn task edit injection (`8e7da6c`) | `MERGED` |
| **v2 Phase 4: Swarm & IPC** | `swarm_sessions`/`swarm_workers`/`agent_messages`/`agent_artifacts` schema & repo, selective-routing IPC mailbox, lossless artifact store, worktree merge coordinator, reactive task wakeup, file leases, 3-pane Swarm Mission Control modal, Left-Rail Swarms perspective & `defaultSwarmBudgetTokens` (`ff27c3b`..`e033a42`) | `MERGED` |
| **v2 Phase 5: Platform API & Event Bus** | Matrix Platform API, Event Bus, MCP Server, Webhooks, Proxy & `@matrix/sdk` (`5485402`, `d2430e7`, `23d7319`) | `MERGED` |
| **v2 Phase 6: Two-Tier Plugin System** | Tier 1 bundles + Tier 2 isolated host, multi-harness plugin import wizard, companion `.mcp.json` / `mcp_config.json` detection with Vault sealing (`dea8886`..`26b19d7`) | `MERGED` |
| **v2 Phase 7: Visual Automation Studio** | YAML workflows, `DaemonCronScheduler` boot startup, full-page node-based Automation Studio, global workspace-less Quick Chat runs (`globalAutomationNoWorkspaceMode`), live step SSE & timer, full untruncated Runs Inbox, MCP tool picker & CLI (`a71b137`..`abb0240`) | `MERGED` |
| **UI v3, Security & Runtime Optimization** | UI v3 overhaul & 4-wave security/rules/memory/arena/sandbox/skills hardening (`1c7e468`), Claude 5.x adaptive thinking/pricing & `.env` secret hardening (`ddf311d`), `MX-126..MX-130` multi-key picker / telemetry / `MATRIX.md` (`638b903`), dynamic system reminders & Stage 1 eval (`6180f8e`), Stage 2 Harbor adapter & cache telemetry (`75fb111`), threshold-gated observation masking (`f3873ee`), and `XHigh` thinking level across CLI/UI/adapters (`2b2a131`) | `COMMITTED` |
| **Strict Coordinator & Quick Chat Hardening** | **ADR D15** Strict Coordinator orchestration (`strict-coordinator.helper.ts`, `swarm-continuation.helper.ts`, retired `orchestrator-planner.helper.ts`/`consult_planner`), Quick Chat rename (`quick-chat-store.ts`, `quick-chat-workspace.helper.ts`, `~/.matrix/temp/quick-chat/<id>`), domain-guard protection for `.matrix`/bundle/`app.asar`, Inspector `Agents` tab in Quick Chat, inline per-model thinking pills & `XHigh` for OpenRouter-proxied models, and Global Max + per-model context pill caps (`modelContextCaps`) | `VERIFIED` |
| **Agent Guidance & Tool-Error Recovery** | **ADR D16** 6 modules under `apps/desktop/src/server/turns/guidance/` (`arg-normalizer`, `call-fingerprint`, `tool-error-contract`, `loop-detector`, `failure-gate`, `tool-registry-lint`), 1× transient auto-retry, `Block Report` escalation ladder, and `agent-guidance.test.ts` | `627/627` `npm test` |
| **Cold-Resume & Context Ledger + Hybrid Intent Router** | **ADR D17** 8 modules under `apps/desktop/src/server/turns/ledger/` (`ledger-schema`, `ledger-store`, `cache-state`, `intent-router`, `cold-resume-projector`, `ledger-updater`, `recall-tools`, `turn-ledger-bridge.helper`), `coldResumeMode` (`compact`\|`ask`\|`full`) & `compactionModel` settings + UI dropdown, Unicode/combining-mark + CJK-bigram tokenizer + 2.5s semantic LLM classifier, `cold-resume-ledger.test.ts` & `cold-resume-intent.test.ts` | **`637/637`** across **`116` suites** (`0` fail) |

---

## 6. Post-1.0 Backlog & Future Notes

| ID | Area | Decision / Future Note | Status |
| :--- | :--- | :--- | :--- |
| **B-01** | **Multilingual Support / i18n Strategy** | **Current state:** User chat and model reasoning are already multilingual via provider APIs, and cold-resume intent routing (`intent-router.ts`) uses a hybrid Unicode fast-path (`NFKC`, `\p{L}\p{M}\p{N}`, CJK bigrams) + tiny semantic LLM classifier. **Industry convention:** Keep internal harness system prompts, tool schemas, error codes, and `<system_reminder>` directives in English for instruction-following accuracy and prompt-cache stability. **Deferred to post-1.0:** (1) Full App UI localization / translation catalogs and RTL layout support; (2) Optional async cheap-model multilingual segment sealing in `ledger-updater.ts` (replacing English-only `CONSTRAINT_RE`/`DECISION_RE` regexes). | Backlog (Post-1.0) |
| **B-02** | **Cold-Resume `ask` Confirmation UI** | Wired `conflictKind: 'cold_resume'` through `ToolApprovalBroker`, `createColdResumeConfirmer` in `turn-ledger-bridge.helper.ts`, `agent-turn-runner.ts`, and `harness-approval-card.js` (`Compact Resume` / `Send Full History`). Verified in `cold-resume-intent.test.ts`. | **Done** (`2026-12-20`) |
| **B-03** | **Legacy Modularity Cleanup (`>300` lines)** | Split all 7 oversized files (`harness-stream-renderer.js`, `llm-switcher-menu.js`, `chat-inspector.css`, `node-harness.view.js`, `ext-and-truncation.test.ts`, `mx126-mx127.test.ts`, `sandbox.test.ts`) into cohesive helpers/suites. `npm run check:modularity` passes: **728 files, 0 over 300 lines, 0 forbidden SDK imports**. | **Done** (`2026-12-20`) |
| **MX-135** | **Chat Harness Simplification, Phase Groups, File Pills, Terminal Pop-up & Inspector Cleanup** | Concise thinking hiding, DeepSeek `<think>` & pre-tool narration separation, `<phase>` streaming parser + collapsible step phase groups, compact shell rows, theme-aware syntax highlighting + clickable file mention pills + Touched Sections modal + Changed Files Review Diff strip, Inspector `Processes` tab + dismissible Terminal pop-up modal (retiring `#bottom-dock`), and `Agents` tab sorting/filtering/per-turn grouping. | Done |
