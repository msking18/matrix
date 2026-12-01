# Matrix v2 Extensible Platform Architecture — Master Design Spec

**Date:** 2026-12-01
**Status:** Approved
**Scope:** Master platform architecture covering 7 interdependent subsystems (`#1`, `#6`, `#4`, `#5`, `#3`, `#2`, `#7`) to evolve Matrix from a single-workspace desktop workbench into an extensible, industry-grade agent platform.

---

## 1. Intent & Why Now

Matrix already has strong single-workspace foundations: multi-LLM streaming (`@matrix/llm-gateway`), AST-level code provenance (`@matrix/vcs-provenance`), encrypted key vault & DLP firewall (`@matrix/security-vault`), FinOps metering (`@matrix/metering`), hardware throttling (`@matrix/hardware-guard`), input-token optimization (byte-stable prefix caching & observation masking), and `.ag-memory-mcp` continuity (`@matrix/memory-bridge`).

However, seven structural ceilings currently prevent Matrix from operating as an extensible, multi-project platform on par with modern agent harnesses:
1. **Single-workspace singleton:** `WorkspaceRuntime` (`apps/desktop/src/server/workspace/workspace-runtime.ts`) closes SQLite, disposes MCP pools, kills background tasks, and aborts all runs/sub-agents on workspace switch (`rebindWorkspace`).
2. **External host coupling:** `McpRegistryService` (`mcp-host-discovery.helper.ts`) passively scans `~/.gemini/{config,antigravity}` on every load, leaves `CORE_MCP_SERVERS` as non-runnable stubs, stores MCP secrets in plaintext JSON, and lacks OAuth/HTTP session pooling/prompts.
3. **No structured task primitive:** Agents have no native checklist/task tools (`agent-tools-schemas.helper.ts`); `BackgroundTaskManager` tracks only shell processes.
4. **One-shot shared-tree sub-agents:** `SubAgentManager` runs bounded shared-workspace loops with no live agent-to-agent IPC, while `GitProvenanceAdapter.createIsolatedWorkspace` and `SwarmMergeReconciler` in `@matrix/vcs-provenance` remain unwired.
5. **Unauthenticated internal-only HTTP surface:** `ControlPlaneServer` (`control-plane-server.ts`) permits non-browser local callers (`Origin === undefined`) to call `POST /api/ipc` (`sandbox:execCommand`, `mcp:callTool`, `vault:storeKey`) with zero authentication, yet lacks a versioned public API, scoped tokens, event bus, SDK, or Matrix-as-MCP-server exposure.
6. **Zero native plugin system:** `CustomizationsScanner` only performs read-only scans of `~/.gemini/config/plugins/*` for skills/rules—no manifest, lifecycle hooks, permissions, or UI slots.
7. **Stubbed automations & static macros:** `AutomationsService` (`automations-service.ts`) runs `execSandboxCommand` for `SUB_AGENT` automations with fabricated reports and hardcoded cost/token stats (`workbench-ipc-handlers.ts`), while macros are static one-line commands with no parameters, chaining, or scheduling.

**Primary Goal:** Turn Matrix into a cohesive, local-first, extensible multi-project agent platform where all 7 subsystems share unified primitives (runtime pool, task graph, event bus, scoped auth, Vault secrets, and provenance).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Run multiple projects and multiple chats concurrently without killing active turns, sub-agents, MCP sessions, or scheduled automations on project switch.
- Eliminate passive runtime coupling to Antigravity/external hosts for MCP servers, skills, rules, and plugins (keep explicit one-time import wizards instead).
- Give every agent built-in task breakdown and live visual checklist execution backed by a persistent workspace task graph.
- Support both lightweight bidirectional sub-agents and task-coordinated peer swarms over a token-efficient, lossless-output IPC bridge with opt-in worktree isolation.
- Provide a zero-trust, loopback-bound Platform API (REST, Event Bus, Scoped Tokens, SDK, CLI parity, Matrix-as-MCP-Server, Webhooks, Daemon LLM Proxy).
- Enable a two-tier Plugin system (Declarative Bundles + Sandboxed Executable Plugins) reusing the Matrix API scope model.
- Replace stubbed automations/macros with genuinely useful scheduled/on-demand automations (producing reviewable summaries + task lists) and hybrid step-chain developer macros.

### Non-Goals (Explicitly Deferred)
- **Opt-in Remote / LAN Access (TLS, device pairing, remote mobile approvals):** Deferred to a future milestone. Auth/token middleware and transport boundaries in `#3` must stay cleanly compatible with adding remote transport later, but v2 binds strictly to loopback (`127.0.0.1`).
- **Visual Node-Graph Workflow Editor (n8n-style drag-and-drop canvas):** Explicitly out of scope for `#7`; automations and macros use structured step-list forms backed by readable YAML.
- **Noisy Git/Filesystem Event Watchers for Automations:** Deferred/excluded per user choice (`#7` Option 2: scheduled Cron + on-demand execution).
- **Cloud-hosted multi-tenant Matrix server or hosted plugin marketplace infrastructure:** Matrix v2 remains local-first; plugin registries are static/configurable JSON manifests (local, Git, or URL).

### Anti-Goals
- **Token bloat in swarms:** Broadcasting full chat histories or full peer logs into every worker context, or polling loops that burn LLM steps while waiting.
- **Lossy output truncation:** Throwing away full model outputs, reasoning, or diffs to save IPC tokens—full outputs must remain losslessly stored and inspectable on demand.
- **Plaintext credential sprawl:** Writing MCP `env`/headers, OAuth tokens, or API secrets into unencrypted JSON files instead of `VaultEnclave`.
- **Two competing marketplaces:** Duplicating plugin/MCP package catalogs across `#6` and `#2`.
- **Implicit global workspace state:** Any new API, IPC channel, task, plugin hook, or automation relying on a hidden "currently open workspace" singleton.

---

## 3. Platform Constraints & Matrix Invariants

All 7 subsystems must preserve Matrix's established architectural invariants:
- **Runtime & Toolchain:** Node.js `>= 24.0.0` native ESM TypeScript execution (`--experimental-strip-types`), built-in `node:sqlite` (`DatabaseSync` in WAL mode), minimal/vetted dependencies (Supply-Chain Guard enforced).
- **Modularity Gate:** `npm run check:modularity` (`<= 200` LOC per `.ts`, `.js`, `.css`, `.html` file across `packages/`, `apps/`, `scripts/`, `tests/`).
- **UI Stack:** Vanilla ES-module JS + CSS (`apps/desktop/src/ui/`), Electron BrowserWindow with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP.
- **SDK Rules:** Google Gemini always uses `@google/genai` (never `@google/generative-ai`).
- **Prompt Caching & Token Efficiency:** Preserve byte-stable `messages[0]` (`system`, `cacheBreakpoint: true`), max 3 cache breakpoints, bounded wire tool outputs, and sliding observation masking from `docs/superpowers/specs/2026-11-27-input-token-optimization-design.md`.
- **Zero-Trust Security:** `VaultEnclave` encryption for all secrets, `DlpSecretFirewall` scrubbing on model/tool/MCP outputs, Tier-4 AST shell sandbox, and ADR D12 SHA-256 pinning for MCP tools and plugin manifests.

---

## 4. Platform-Wide Dependency Map & Build Order

### Inter-Dependency Graph

```mermaid
flowchart TD
    subgraph L1["Layer 1: Core Runtime & Shared Primitives"]
        P1["#1 Persistent Daemon,\nWorkspaceRuntimePool & Multi-Chat"]
        P6["#6 Matrix-Native MCP System\n(Vault secrets, OAuth, no host scan)"]
        P4["#4 Built-In Agent Task System\n(Workspace SQLite task graph + checklist UI)"]
    end

    subgraph L2["Layer 2: Orchestration & Platform Contract"]
        P5["#5 Advanced Sub-Agent, Swarm & IPC\n(Dual-mode, worktrees, lossless token-efficient bus)"]
        P3["#3 Matrix API & Event Bus\n(Scoped auth, REST/WS/SSE, SDK, Matrix MCP, Proxy)"]
    end

    subgraph L3["Layer 3: Extensibility & User Workflows"]
        P2["#2 Matrix Plugin System\n(Tier 1 Declarative + Tier 2 Sandboxed Code)"]
        P7["#7 Automation & Macros Overhaul\n(Scheduled/manual automations + hybrid macros)"]
    end

    P1 --> P4
    P1 --> P5
    P1 --> P3
    P1 --> P6
    P4 --> P5
    P6 --> P5
    P4 --> P3
    P5 --> P3
    P6 --> P3
    P3 --> P2
    P6 --> P2
    P1 --> P7
    P4 --> P7
    P5 --> P7
    P3 --> P7
    P2 --> P7
```

### Sequenced Execution Phases
Each subsystem will receive its own detailed implementation spec/plan before coding, executed in strict dependency order:
1. **Phase 1 (`#1`):** Persistent Local Daemon, `daemon.json` `sessionToken` Bearer auth on `/api/ipc` + SSE, internal `DaemonEventBus`, `WorkspaceRuntimePool`, Explicit `workspaceId` Scoping, Hybrid Multi-Project/Multi-Chat UI & Opt-In Worktrees.
2. **Phase 2 (`#6`):** Matrix-Native MCP Manager (Vault secrets, OAuth 2.1, Scope-aware daemon/workspace pooling, Import Wizard, removal of passive Antigravity scan). *(Independent of `#4`; ordered first so sub-agents and automations can rely on clean MCP.)*
3. **Phase 3 (`#4`):** Built-In Agent Task System (`workspace_tasks` SQLite schema, `set_tasks`/`update_task`/`list_tasks`, prefix-safe behavioral prompt, live checklist UI).
4. **Phase 4 (`#5`):** Advanced Sub-Agent, Swarm & IPC Bridge (selective-routing mailbox, pointer-based lossless artifacts, reactive zero-token wakeup, worktree + `SwarmMergeReconciler` wiring).
5. **Phase 5 (`#3`):** Matrix API & Event Bus (builds on Phase 1's session auth & internal Event Bus to add *external* user-managed Scoped API Tokens, `/api/v1/*` REST + OpenAPI, external WS/SSE subscriptions, `@matrix/sdk`, daemon-attached CLI, Matrix-as-MCP-Server, Webhooks, Daemon LLM Proxy).
6. **Phase 6 (`#2`):** Matrix Plugin System — **6a** Tier 1 Declarative Bundles (manifest, registry/install, permission & SHA-256 gate, skills/rules/MCP/roles/commands/automations/themes) → **6b** Tier 2 Sandboxed Executable Host (isolated Node child process, lifecycle hooks, custom tools/providers, sandboxed iframe UI slots).
7. **Phase 7 (`#7`):** Automation & Macros Overhaul (delete stubbed `AutomationsService`, implement daemon Cron + manual Automations with Review Inbox + `#4` task generation, implement hybrid step-chain Macros + starter templates).

---

## 5. Platform Foundation Decision: Control Plane Lifecycle

### Approaches Considered
- **Option A (Chosen): Persistent Local Daemon.** A single background Matrix daemon owns `WorkspaceRuntimePool`, API/Event server, MCP pools, background swarms, and scheduled automations. Electron windows (1..N), `matrix` CLI, external scripts, and external agents attach as clients; closing UI windows does not terminate running swarms or cron schedules.
- **Option B (Rejected): Desktop-App-Scoped Server.** Control plane lives and dies with Electron. Simpler packaging, but breaks scheduled automations (`#7`), persistent external agent APIs (`#3`), and CLI attachment when the desktop window is closed.

### Engineering Calls (Foundation)
- **Discovery & Auth Bootstrap:** Daemon starts lazily on demand via Electron or `matrix daemon start` (also supports `status`/`stop`), binds `127.0.0.1:<port>` (default `4173`, configurable), and writes `daemon.json` containing `{ pid, host, port, sessionToken, startedAt, version }` (on POSIX `~/.matrix/daemon.json` with mode `0600`; on Windows in user-profile-restricted `%LOCALAPPDATA%\Matrix` / `~/.matrix/daemon.json` with NTFS user-SID ACLs via `icacls` inheritance stripped to current user only). Never pass `sessionToken` in URL query strings; deliver to Electron renderers strictly via the `preload` IPC bridge or an `HttpOnly; SameSite=Strict` loopback cookie.
- **Peer Client Lifecycle & Tray Shutdown (Engineering Call):** Electron is a peer client, not the daemon owner. Closing the last Electron window hides to OS system tray when active turns, swarms, enabled cron schedules, the Daemon LLM Proxy, or a headless `matrix daemon start` session is active (with tray badge for waiting approvals and an explicit "Quit Matrix Daemon" action); otherwise exits cleanly.
- **Headless & Multi-Window Approval Queue (Engineering Call):** Pending approvals persist in an in-memory/SQLite daemon queue. Any attached window with `approvals:resolve` can resolve an approval atomically (first wins, broadcasting dismissal to other windows). Interactive runs pause in `WAITING_APPROVAL` until resolved via tray/UI/API; unattended `#7` background cron runs fail-closed on unapproved destructive actions.
- **In-Process Test Harness Compatibility (Engineering Call):** Keep `ControlPlaneServer` instantiable in-process with an injectable test `sessionToken` so existing unit and E2E test suites run fast without spawning external daemon processes.

---

## 6. Subsystem Designs & Approaches

### 6.1 Subsystem `#1` — Multi-Project & Multi-Chat Parallelism

#### Approaches Considered
- **Windowing / Multi-Project UX:**
  - *Single window with tabs/split panes only:* Fast switching, no multi-monitor separation.
  - *Strict one Electron window per project (VS Code style):* Good multi-monitor support, heavy OS window clutter for quick checks.
  - **Hybrid (Chosen):** Single window switches instantaneously between live projects (with unified cross-project running/approval badges) + tabbed/split-pane chats inside a project + pop-out any project or chat into its own Electron window, all attached to the shared daemon.
- **Same-Project Parallel Chat File Isolation:**
  - *Auto-worktree for every second concurrent chat:* Zero disk collisions, but heavy `node_modules`/untracked-env overhead and forced merge step even for read-only/disjoint chats.
  - *Shared workspace only (no user-chat worktrees):* Simple, but parallel feature chats collide on builds/tests.
  - **Shared by Default + Live File-Collision Guard + Opt-In Per-Chat Worktree (Chosen):** Zero friction for planning/reviewing/disjoint work, protected by active file-lease collision detection, plus one-click **Isolated Worktree** toggle per chat/branch with diff preview and merge-back via `@matrix/vcs-provenance`.

#### Decided Design & Proposed Engineering Calls
- **`WorkspaceRuntimePool` (Engineering Call):** Replaces singleton `WorkspaceRuntime` (`workspace-runtime.ts`) with a `Map<workspaceId, WorkspaceRuntime>` managed by the daemon. Every IPC/API request passes explicit `workspaceId`. Idle workspaces with zero attached clients, active turns, sub-agents, background tasks, or due schedules evict cleanly after TTL (default 15m) to prevent Windows SQLite/handle lock accumulation.
- **Per-Node Concurrency Guard & Steer/Queue (Engineering Call):** Enforce strictly one active turn run per `nodeId`/`conversationId`. Submitting while streaming offers **Queue next** or **Steer now** instead of overwriting `activeRunByScope`.
- **Advisory/Gated File-Lease Collision Guard (Engineering Call):** Track active modified file claims (`workspaceId -> filePath -> runId`) in shared-tree mode across both structured file-editing tools (pre-execution) and `run_shell` (post-execution git/provenance diff check). If Run B attempts to edit a file actively modified by running Run A, pause with an approval/conflict prompt offering *Wait*, *Proceed anyway*, or *Fork into Isolated Worktree* (which migrates any uncommitted edits by Run B into the new git worktree via patch/stash transfer; disabled if non-git).
- **Multi-Window Electron Shell (Engineering Call):** Upgrade `electron-main.mjs` from single `mainWin` to a `Set<BrowserWindow>` where each window opens with query params (`?workspaceId=...&view=...&nodeId=...` — never `sessionToken`) and subscribes to daemon events for live cross-project status badges.
- **Worktree Memory Identity & Windows Cleanup (Engineering Call):** All opt-in chat and `#5` swarm worktrees inherit the parent `workspaceId` and parent `<ws>` canonical path for `.ag-memory-mcp` calls (preventing clone-disambiguation conflicts), and terminate any worktree-scoped `BackgroundTaskManager` or MCP child processes before running `git worktree remove` to prevent Windows `EBUSY` locks.

---

### 6.2 Subsystem `#6` — Matrix-Native MCP System

#### Approaches Considered
- **Lean Matrix-Native MCP Manager + Plugins (`#2`) Handle Distribution (Chosen):** Matrix owns `~/.matrix/mcp.json` (global) and `<ws>/.matrix/mcp.json` (workspace) with zero passive Antigravity scanning. Servers are added via UI form, standard `mcpServers` JSON paste, or an explicit one-time Import Wizard (Claude Desktop, Cursor, VS Code, Codex, Antigravity). Curated catalogs and bundled MCPs live in `#2` Plugins—avoiding two competing marketplaces.
- **Full Standalone MCP Marketplace Hub (Rejected):** Duplicates discovery, trust review, and versioning across both MCP and Plugins.
- **Bundled First-Party MCPs Inside Core (Rejected):** Tightly couples core desktop releases to external tool lifecycles; first-party integrations can ship cleanly as Tier 1/2 official plugins later.

#### Decided Design & Proposed Engineering Calls
- **Remove Stubs & Passive Scanning (Engineering Call):** Delete non-runnable `CORE_MCP_SERVERS` stubs and remove automatic `discoverHostMcpServers()` calls from `McpRegistryService.loadMerged()`. Repurpose `mcp-host-discovery.helper.ts` strictly as a one-time, user-initiated Import Wizard (`mcp:importFromHost`).
- **Vault-Backed Secrets & OAuth 2.1 (Engineering Call):** Prohibit plaintext secrets in `mcp.json`; support `${vault:KEY_NAME}` interpolation in `env` and `headers` resolved at spawn/request time via `VaultEnclave` (with migration prompt for existing plaintext entries). Add OAuth 2.1 + PKCE loopback callback flow in the daemon for remote `streamable-http`/`sse` servers, storing encrypted tokens in `VaultEnclave`.
- **Scope-Aware Pooling & Diagnostics (Engineering Call):** `global` MCP servers share a daemon-level session pool by default (unless `perWorkspace: true`); `workspace` servers pool per `workspaceId` and dispose on workspace eviction. Add Streamable HTTP session management (`Mcp-Session-Id`), health states (`connected`, `auth_required`, `error`, `stopped`), restart controls, and stderr/protocol log inspection.
- **Protocol Completeness & Prefix-Cache Preservation (Engineering Call):** Keep `lazy` meta-tools (`inspect_mcp_tool`, `call_mcp_tool`, `read_mcp_resource`, plus new `get_mcp_prompt`) as default; lock opt-in `eager` MCP tools (and enabled Plugin tools/rules) deterministically (sorted by ID) at session scope; expose MCP `prompts` as `/mcp:<server>:<prompt>` slash commands; place dynamic per-turn MCP `instructions` inside `<turn_context>` on the `user` message—never mutating byte-stable `messages[0]`.
- **Annotation-Aware Approval Policy (Engineering Call):** Keep ADR D12 SHA-256 `pinTools` anti-rug-pull verification and workspace stdio trust gates; add per-server approval policies (`ask-all`, `auto-read-only` honoring MCP `readOnlyHint`/`destructiveHint`, `allow-all`).

---

### 6.3 Subsystem `#4` — Built-In Agent Task System

#### Approaches Considered
- **Chat-Scoped Ephemeral Checklist (Rejected):** Simple UI, but tasks cannot survive DAG branches, coordinate `#5` swarms, or feed `#7` Automation review inboxes.
- **Unified Workspace Task Graph, Chat-Scoped by Default (Chosen):** Persistent SQLite task graph in `.matrix/matrix.db` supporting hierarchy (`parentTaskId`), dependencies (`blockedBy`), assignees (`user` | `nodeId` | `subagentId`), and statuses (`pending`, `in_progress`, `blocked`, `completed`, `skipped`, `failed`). Inside any chat, agents autonomously create and check off a live checklist (Antigravity-style create-and-execute behavior) while both users and agents can edit, reorder, carry across handoffs, or view tasks workspace-wide.
- **Always-Gated Plan-Then-Execute (Rejected):** Adds friction on routine multi-step tasks; Matrix's existing Step 0 Confidence Gate already pauses when uncertainty is high.

#### Decided Design & Proposed Engineering Calls
- **SQLite Schema (Engineering Call):** Add `workspace_tasks` (`id`, `project_id`, `node_id`, `parent_task_id`, `title`, `description`, `status`, `owner_kind`, `owner_id`, `sort_order`, `result_summary`, `source_kind`, `source_id`, `created_at`, `updated_at`, `completed_at`) and `task_dependencies` (`task_id`, `blocked_by_task_id`) to `.matrix/matrix.db`.
- **Token-Efficient Native Tools (Engineering Call):** Expose 3 tools (`set_tasks` batch upsert/reorder in a single round-trip, `update_task` single-item transition/assignment/summary, `list_tasks` filtered query with readiness status) in `PROJECT_TOOLS` (and checklist-only in `IMPROMPTU_TOOLS`).
- **Prefix-Cache-Safe Agent Behavior (Engineering Call):** Inject concise behavioral instructions into the static `system` prompt: skip tasks for 1–2 step answers; call `set_tasks` upfront for 3+ step tasks; transition tasks `in_progress` → `completed`/`failed`/`blocked` live as work runs; auto-reconcile any dangling `in_progress` items on turn end/abort so stale spinners never persist.
- **UI & Handoff Integration (Engineering Call):** Render a pinned collapsible checklist bar in the harness, subtle inline milestone rows in the transcript, and a filterable Workspace Tasks drawer/tab. Users can add/edit/reorder/skip tasks mid-run (injected into `<turn_context>` on the next `user`/step boundary—never mutating `messages[0]`). On DAG branch or Cognitive Handoff, incomplete tasks are **cloned** as independent rows scoped to the new `node_id` (preserving `sourceTaskId` lineage) so parallel branches and rollbacks never corrupt each other's checklist state.

---

### 6.4 Subsystem `#5` — Advanced Sub-Agent, Swarm & IPC Bridge

#### Approaches Considered
- **Dual-Mode: Lightweight Sub-Agents + Task-Bound Swarm Teams over a Unified IPC Bus (Chosen, with hard token-efficiency & lossless-output constraint):** Keep low-overhead sub-agents for focused delegations (upgraded with live bidirectional parent↔child messaging and optional worktrees) alongside named peer Swarms coordinated over `#4` tasks and a selective-routing IPC bus.
- **Strict Hub-and-Spoke (Rejected):** Prevents peer-to-peer coordination on coupled tasks, bottlenecking the coordinator context.
- **Always-Mesh Swarm (Rejected):** Imposes unnecessary coordination token overhead on simple one-off delegations.

#### Decided Design & Proposed Engineering Calls
- **Selective-Routing IPC Mailbox (Zero Broadcast Bloat — Engineering Call):** Persist `swarm_sessions`, `swarm_workers`, `agent_messages`, and `agent_artifacts` in `.matrix/matrix.db`. Messages sent via `send_agent_message` route strictly to either a direct recipient (`to: "@backend"`) or a task channel (`task:<id>`, delivered only to agents assigned to or blocked on that task). Never broadcast full swarm transcripts into unrelated worker contexts.
- **Pointer-Based Lossless Artifacts (Token Efficiency + Zero Output Loss — Engineering Call):** IPC envelopes stay compact and structured (`kind: 'contract' | 'question' | 'blocker' | 'handoff' | 'status'`, concise summary, `artifactIds[]`, `filePaths[]`). Full lossless model outputs, diffs, reasoning, and tool logs are persisted to artifacts/SQLite; receiving agents read exact slices on demand via `read_artifact` / `read_agent_output` (or `read_file`), preserving 100% model fidelity without bloating input contexts.
- **Reactive Zero-Token Wakeup & Circuit Breakers (Engineering Call):** Waiting workers enter a zero-cost `WAITING` state and wake reactively when a matching IPC message or `blockedBy` task resolves (zero polling turns). Cap peer-to-peer back-and-forth per task (`maxPeerRounds`, default 5) before escalating to the coordinator. Keep worker system prefixes byte-stable for prompt caching.
- **Isolation & Existing Provenance Integration (Engineering Call):** Workers run in `shared` mode (read-only or tightly coupled work protected by `#1` file leases) or `worktree` mode (wiring `GitProvenanceAdapter.createIsolatedWorkspace` and `SwarmMergeReconciler` in `@matrix/vcs-provenance` so parallel writers merge cleanly with full AST provenance, and following `#1`'s shared worktree lifecycle: parent `<ws>` `.ag-memory-mcp` binding and child-process cleanup before removal). When parallel worktree edits produce conflicts that `SwarmMergeReconciler` cannot auto-merge, the swarm pauses in a `CONFLICT` state preserving all worker worktrees and lets the coordinator/user either spawn a dedicated conflict-resolver agent turn or resolve manually in the diff UI (User Decision).
- **Budgets, Hardware Guard & Human Oversight (Engineering Call):** Enforce per-swarm USD/token caps and `HardwareGuard` concurrency limits across workers. Expose a live Swarm Inspector with clickable lossless worker transcripts, live IPC feed, direct human-to-worker messaging, and single-worker pause/cancel/revert.

---

### 6.5 Subsystem `#3` — Matrix API & Event Bus

#### Approaches Considered
- **Option 1 (Chosen): Full Local-First Platform API (`127.0.0.1`) — Basic + Advanced.** Versioned REST `/api/v1/*`, WebSocket/SSE Event Bus, scoped Bearer tokens (securing `/api/ipc` too), OpenAPI 3.1, `@matrix/sdk`, daemon-attached CLI, **Matrix-as-an-MCP-Server**, inbound/outbound webhooks, and daemon-hosted metered LLM proxy.
- **Option 2 (Rejected): Lean Local API Only.** Omits external-agent MCP server and webhook integrations needed for industry-grade ecosystem interop.
- **Option 3 (Deferred): Native Remote/LAN Access (TLS + device pairing).** Explicitly deferred for a later milestone; auth/scope architecture remains transport-agnostic so remote access can layer cleanly later.

#### Decided Design & Proposed Engineering Calls
- **Zero-Trust Auth Middleware (Engineering Call):** Require Bearer auth on **all** control-plane endpoints including `/api/ipc`, `/api/v1/*`, SSE, and WS:
  - Internal daemon session token (`~/.matrix/daemon.json`, `0600`) for Electron & local `matrix` CLI.
  - User-created **Scoped API Tokens** (SHA-256 hashed in `~/.matrix/global.db`) with explicit scopes: `workspaces:read`, `turns:read`, `turns:write`, `tasks:read`, `tasks:write`, `swarms:read`, `swarms:write`, `mcp:invoke`, `provenance:read`, `finops:read`, `automations:trigger`, `approvals:resolve`, `proxy:invoke`, plus Tier 2 plugin capability scopes (`hooks:policy`, `hooks:observe`, `tools:register`, `providers:register`, `ui:panel`).
  - **Hard invariant:** Raw `VaultEnclave` secrets/API keys are never readable through any API route.
- **Explicitly Workspace-Scoped REST & SDK (Engineering Call):** Standardize routes under `/api/v1/workspaces/:wsId/{nodes,turns,tasks,swarms,mcp,provenance,automations}` plus `/api/v1/{workspaces,finops,hardware,tokens,events,openapi.json}`. Ship thin typed `@matrix/sdk` and attach `apps/cli` to the daemon by default (keeping `--standalone` for offline/CI runs).
- **Unified Typed Event Bus (Engineering Call):** One daemon event bus feeds Electron windows, `#2` Plugins, `#7` Automations, and external `/api/v1/events` (WS/SSE) subscribers with topic filters (`turn.*`, `task.*`, `swarm.*`, `approval.required`, `finops.alert`).
- **Advanced Integrations (Engineering Call):**
  - **Matrix-as-MCP-Server:** `matrix mcp-serve` (stdio) + `/api/v1/mcp` (Streamable HTTP) using scoped tokens, exposing high-level tools (`matrix_list_workspaces`, `matrix_dispatch_turn`, `matrix_manage_tasks`, `matrix_spawn_swarm`, `matrix_query_provenance`, `matrix_get_finops`).
  - **Webhooks:** HMAC-signed inbound trigger routes (`/api/v1/webhooks/:hookId`) that invoke a designated `#7` Automation's on-demand "Run Now" entrypoint passing the verified JSON payload as `{{input}}` (zero local file/git watchers) + outbound event webhooks (Slack/Discord/ntfy/custom URLs on approval requests, swarm completions, or budget thresholds).
  - **Daemon Metered LLM Proxy:** Host `packages/llm-gateway/src/local-proxy` as an opt-in daemon service authenticated via `proxy:invoke` scoped tokens, so third-party coding tools gain Matrix Vault protection, smart routing, and FinOps tracking (attributing spend via optional `X-Matrix-Workspace-Id` header or `/proxy/:wsId/...` path, falling back to a `"proxy-unattributed"` global bucket).

---

### 6.6 Subsystem `#2` — Matrix Plugin System

#### Approaches Considered
- **Option 1 (Chosen): Two-Tier Plugin Architecture (Declarative Bundles + Sandboxed Executable Plugins).** Tier 1 (`matrix-plugin.json`) bundles zero-code Skills, Rules, MCP servers (`#6`), Sub-Agent Roles, Slash Commands, Automation/Macro templates (`#7`), and CSS Themes. Tier 2 adds isolated JS/TS executable plugins with `#3` scoped permissions, lifecycle hooks, custom tools/providers, and sandboxed UI slots.
- **Option 2 (Rejected): Declarative + Shell Hooks Only.** Lacks custom UI panels and rich programmatic tool/provider extensions.
- **Option 3 (Rejected): Code-First Extension Host Only.** Unnecessary friction for packaging simple skills/rules/MCP bundles.

#### Decided Design & Proposed Engineering Calls
- **Unified Manifest & Storage (Engineering Call):** Store global plugins in `~/.matrix/plugins/<id>` and workspace plugins in `<ws>/.matrix/plugins/<id>`, replacing passive `~/.gemini/config/plugins/*` scanning (plus an optional one-time importer for existing Antigravity/Claude skills & rules). `matrix-plugin.json` declares `id`, `version`, `tier`, `permissions` (reusing `#3` API scopes), `contributes`, and optional `entry`.
- **Install Sources & Permission/Integrity Gate (Engineering Call):** Support local folder/symlink (with dev hot-reload), Git URL, tarball/zip, and configurable JSON registry URLs (including private/team catalogs). Every install or workspace-plugin enablement displays a **Permission & Integrity Review** card (requested scopes, bundled MCP launch commands, executable entry) and pins a SHA-256 manifest digest.
- **Tier 2 Process Isolation & Hook Safety (Engineering Call):** Run executable plugins in an isolated Node child process communicating via JSON-RPC using a scoped `#3` token (no direct SQLite or raw Vault access). Hooks split into two pipelines: (a) sequential **fail-closed** policy pipeline (`beforeToolCall` runs *before* `DlpSecretFirewall`, Tier-4 AST, and user approval so mutated arguments are always re-validated), and (b) parallel **fail-open** observability pipeline (`beforeTurn`, `afterTurn`, `afterToolCall`, `onTaskUpdate`, `onSwarmMessage`, `onWorkspaceOpen`) with timeouts and auto-disable on crash. Custom `providers` register LLM adapters into `@matrix/llm-gateway` via streaming JSON-RPC, with daemon-side `VaultEnclave` credential injection into outbound requests and `@matrix/metering` usage callbacks.
- **Sandboxed UI Slots (Engineering Call):** Mount plugin UI panels in sandboxed `<iframe>` containers (`sandbox="allow-scripts"`) injected with Matrix's active CSS theme variables and communicating through a typed `postMessage` bridge limited strictly to the plugin's `#3` scopes.
- **Phased Rollout (Engineering Call):** Ship Tier 1 first using the final manifest schema; light up Tier 2 (`entry`, `hooks`, `tools`, `providers`, `uiPanels`) incrementally without breaking Tier 1 plugins.

---

### 6.7 Subsystem `#7` — Automation & Macros Overhaul

#### Approaches Considered
- **Option 1 (Rejected for now): Full Event/Git/File Watchers + Webhooks + Cron.** Risk of noisy background triggers before core scheduled and manual workflows are proven.
- **Option 2 (Chosen): Practical Developer Macros + Scheduled/On-Demand Automations.** Focused directly on real high-value workflows: scheduled daily/on-demand automations (e.g., daily scan of new repo PRs producing a summary + `#4` review task list) and instant on-demand developer macros (e.g., *Commit & Push*, *Start Dev Server*, *Debug Failed GitHub Actions Run*).
- **Option 3 (Rejected): Visual Node-Graph Workflow Editor.** Heavy UI complexity not justified over clean step-list forms + YAML.

#### Decided Design & Proposed Engineering Calls
- **Delete Stub Implementation (Engineering Call):** Replace stubbed `AutomationsService` (`automations-service.ts`) and hardcoded `0.0018 / 420` metrics (`workbench-ipc-handlers.ts`). Every agent/sub-agent step runs through real `AgentTurnRunner` / `SubAgentManager` with accurate FinOps usage recording. On first Phase 7 boot, automatically migrate legacy `<ws>/.matrix/automations.json` entries to the new YAML format and archive the old file as `automations.json.bak`.
- **Three Composable Step Primitives (Engineering Call):** Both Macros and Automations share a lightweight ordered step pipeline stored in readable YAML (`~/.matrix/{macros,automations}/` global, `<ws>/.matrix/{macros,automations}/` workspace, plus `#2` Plugin templates):
  1. `shell` — foreground or background (`BackgroundTaskManager`) deterministic command (`$0` LLM cost).
  2. `mcp` — direct `#6` MCP tool call (e.g., fetch new PRs via GitHub MCP).
  3. `agent` / `subagent` — real LLM execution with role/model config, context variables (`{{input}}`, `{{git_diff}}`, `{{branch}}`, `{{selected_files}}`, `{{steps.<id>.output}}`), and lightweight guards (`when: always | on_fail | on_non_empty`).
- **Daemon Scheduler, Safety & Review Inbox (Engineering Call):**
  - Cron + manual "Run Now" scheduler lives in the `#1` Persistent Daemon, storing schedule definitions, `last_run_at`/`next_run_at`, and Automation Runs Inbox summaries in `~/.matrix/global.db` (alongside workspace FinOps rollups) so cross-workspace queries and cron ticks never require opening evicted `matrix.db` files until a run executes. Missed-run policy defaults to `catch_up_once` (per-automation configurable to `skip`) so sleeping laptops run at most one catch-up without storming.
  - Every background automation enforces a configurable **max USD / step cap** and defaults to **`read-only` or `worktree` isolation** so unattended runs never mutate the active working tree.
  - Outcomes land in an **Automation Runs Inbox** linking the structured summary, generated `#4` review tasks (with one-click *"Open in Chat"* / *"Dispatch to Agent"*), actual cost/duration, and optional `#3` toast/webhook notification.
- **Macro Ergonomics & Starter Templates (Engineering Call):** Invocable via `/macro:<name>`, `Cmd+K`, or pinned harness header buttons (prompting for `{{input}}` if declared). Ship opt-in editable starter templates: *Commit & Push*, *Start Dev Server*, *Debug Failed GitHub Action*, and *Daily PR Triage*.

---

## 7. Shared Platform Contracts (Cross-Subsystem Glue)

To prevent drift across the 7 phases, all subsystem plans must conform to these shared primitives:
1. **`WorkspaceId` Scoping:** Every resource (DAG nodes, turns, tasks, sub-agents, swarms, workspace MCPs, automations, provenance spans) is explicitly addressed by `workspaceId` (stable UUID mapped in `~/.matrix/global.db` `workspace_registry`).
2. **Unified `MatrixEvent` Envelope:** `{ id, timestamp, workspaceId?, topic, source, payload }` emitted across the daemon Event Bus, UI SSE/WS streams, Plugin hooks, and Outbound Webhooks.
3. **Unified `PermissionScope` Enum:** Shared across `#3` Scoped API Tokens, `#3` Matrix-as-MCP-Server clients, and `#2` Plugin manifests—one authorization engine enforces all three (`workspaces:read`, `turns:read`, `turns:write`, `tasks:read`, `tasks:write`, `swarms:read`, `swarms:write`, `mcp:invoke`, `provenance:read`, `finops:read`, `automations:trigger`, `approvals:resolve`, `proxy:invoke`, `hooks:policy`, `hooks:observe`, `tools:register`, `providers:register`, `ui:panel`).
4. **Unified `VaultRef` (`${vault:KEY_NAME}`) & Workspace Trust (Engineering Call):** Shared across `#6` MCP configs, `#2` Plugin settings, and `#7` Automation webhook/env configs; resolved strictly inside daemon memory and scrubbed by `DlpSecretFirewall`. Repo-local `.matrix/{mcp.json,plugins,automations}` are blocked until the user explicitly trusts the workspace, and workspace configs can only resolve global `VaultEnclave` keys explicitly granted in a per-workspace allowlist in `global.db` (default: empty).
5. **Unified `TaskId` & `ArtifactId` References:** `#4` Tasks and `#5` Lossless Artifacts share stable IDs referenced by `#5` IPC messages, `#7` Automation Inbox reports, and `#3` API responses.

---

## 8. Explicitly Left to Per-Subsystem Design Specs & Builders

This master architecture locks cross-cutting boundaries, user decisions, and shared contracts. The following details are intentionally deferred to each subsystem's dedicated implementation spec & plan (created one phase at a time in dependency order):
- Exact SQLite migration version numbering and index tuning per phase (`packages/storage/src/schema-v2-migration.helper.ts`).
- Exact file splits under `apps/desktop/src/` and `packages/*` to satisfy the `<= 200` LOC modularity check.
- Exact UI CSS classes, keyboard shortcuts, and DOM component hierarchies inside `apps/desktop/src/ui/`.
- Exact CLI flag ergonomics for `matrix daemon`, `matrix mcp-serve`, `matrix plugin`, and `matrix macro/automation`.
- Detailed test matrices (unit, integration, and E2E harnesses) per subsystem.
