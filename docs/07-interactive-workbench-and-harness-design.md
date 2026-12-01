# 07 — Interactive Workbench, Graphical Node Canvas, Full-Viewport Streaming Harness & Customizations Design (ADR D14)

> **Status:** Validated Design Specification (`ADR D14`)
> **Workspace:** `D:\Media\Projects\Gemini\Matrix`
> **Architecture Baseline:** Option A — Modular Monolith + Unidirectional SSE + Hybrid SQLite & File Config

---

## 1. Understanding Summary

- **What is being built:** A cohesive usability, persistence, and runtime upgrade across Matrix's five perspectives:
  1. **Projects & Launchpad (`launchpad.view.js`, default startup view `Ctrl+0`):** Native OS folder picker (`Browse…`) paired with a Warm Obsidian Glass in-app directory browser fallback on every path field; globally persisted **Impromptu Conversations** (isolated, zero graph or workspace provisioned) accessible from both the Launchpad and Sidebar Rail (`QUICK CHATS`) with **Promote to Project** (create new folder or attach to an existing folder and provision its graph); non-destructive **Archive / Restore** management for both Projects and Impromptu Conversations.
  2. **Graphical Node-Programming Canvas (`dag-canvas.view.js`):** Single-click select, `Shift+Click` and marquee box multi-select, persisted `(x, y)` node dragging, interactive draggable **Group Holsters** (dragging a holster header moves all member nodes; dropping a node into or outside a holster updates `groupId`), five auto-sort layout modes (`Topology`, `Phase`, `Group`, `Chronological`, `Provider`) + `Reset Auto-Layout`, magnetic bottom output-port drag-to-link wires (`36px` snap to top input ports), an inline `(+)` quick-spawn child button that opens the new node directly into the harness, edge selection with 1-click `Unlink ×` / `Delete` removal, and top-level **Automations & Macros** management across the Graph toolbar, Sidebar Rail, Command Palette (`⌘K`), and Harness.
  3. **Full-Viewport Node Harness & Live SSE Agent Engine (`node-harness.view.js`):** Double-click, `Open ⤢`, or `Enter` launches a full-viewport workspace covering `#main-view` (shared by Project DAG Nodes and Impromptu Conversations). Features SQLite-persisted transcripts and trace events, safe DOM markdown/code-block rendering, `@file` linking, local/external file attachments for model inspection, `/skill`, `/auto:`, and MCP server/tool selection, bidirectionally synced Topbar + inline LLM Switcher (`vault:listAvailableModels` + live Ollama `/api/tags`), and live SSE streaming via `packages/llm-gateway` (`@google/genai`, Anthropic, OpenAI, OpenRouter, Ollama + labeled offline fallback) displaying live **Thought Process** accordions and **Tool / Skill / MCP / File-Edit Diff** activity logs.
  4. **Customizations CRUD, Dual-Scope Memory & FinOps Filtering:** Workspace and global **MCP Server Registry** CRUD with 3-second JSON-RPC `initialize` + `tools/list` live discovery and ADR D12 SHA-256 schema pinning; workspace and global **Skills (`SKILL.md`)** creator, editor, importer, and delete controls; unified **Project + Global `.ag-memory-mcp` Explorer** surfacing all memory categories (`architecture`, `decision`, `session`, `note`, `pattern`, `dead_end`) across `<workspace>/.ag-memory-mcp/memory.db` and `~/.ag-memory-mcp/global.db` with search, scope/category filters, and a full-content reader modal; real backend timeframe filtering (`live`, `today`, `7d`, `30d`, `all`) in FinOps.
- **Why it exists:** Eliminates cramped 420px sidebar prompting, error-prone manual path entry, static non-draggable graph cards, hidden automation controls, hardcoded read-only MCP/Skill catalogs, partial memory visibility, and simulated-only turns—bringing Matrix to Codex/Antigravity workbench parity.
- **Who it is for:** Single-user local developer operating Matrix's desktop shell and loopback control plane (`127.0.0.1:4173`).
- **Key Constraints:**
  - Pure Node.js `>= 24.0.0` native ESM (`--experimental-strip-types`) and built-in `node:sqlite` (`DatabaseSync`).
  - Vanilla JavaScript DOM UI served under strict CSP (`script-src 'self'`, zero inline `<script>` tags, zero external CDNs, zero frontend bundler rewrite).
  - Mandatory `@google/genai` SDK invariant for Gemini (never `@google/generative-ai`).
  - Automated modularity gate (`scripts/check-modularity.ts`): every `.ts`, `.js`, `.css`, and `.html` source file across `packages/`, `apps/`, `scripts/`, and `tests/` must remain `<= 200` lines.
- **Explicit Non-Goals:** Multi-user collaboration or cloud sync, replacing the vanilla ESM UI with React/Vite/Tailwind build pipelines, or relaxing Tier-4 AST shell checks, Zero-Trust AES-256-GCM Vault isolation, DLP firewall scrubbing, or ADR D12 MCP schema hash verification.

---

## 2. Non-Functional Requirements & Explicit Assumptions

| Category | Target / Invariant |
| :--- | :--- |
| **Performance** | Canvas pan, zoom, node/holster dragging, and live Bezier wire preview run at 60 FPS in memory; `(x, y)` coordinates persist on `pointerup` via `conversation:saveLayout`. SSE turn events append incrementally to the DOM without re-rendering full transcript history. SQLite reads/writes complete in `< 50 ms` for single-user workloads. |
| **Scale Bounds (Assumed)** | Up to ~100 registered workspaces, ~200 nodes per feature graph, ~500 impromptu conversations, ~250 discovered skills (`MAX_SKILLS = 250`), and ~30 MCP servers. Local file attachments are capped at `2 MiB` for text inspection and `5 MiB` for binary attachments. |
| **Security & Privacy** | Loopback-only HTTP (`127.0.0.1` / `localhost`) with strict `Origin` validation; write-only AES-256-GCM Key Vault (zero plaintext keys in Renderer or logs); bidirectional DLP secret scrubbing across prompts, tool outputs, MCP payloads, and SSE streams; ADR D12 SHA-256 schema hash pinning on MCP tools; path-traversal and null-byte guards on `workspace:listDir`, `workspace:createDir`, local attachments, and skill slugs (`^[a-z0-9-]+$`); fail-closed Tier-4 AST shell command classification. |
| **Agent Tool Policy (Assumed)** | Inside a **Project** DAG node, model file-edit tool calls execute automatically after taking a pre-turn `WorkspaceCheckpointer` snapshot (emitting inline `- / +` unified diffs, `DIRTY` provenance spans, and 1-click Rollback), while shell commands strictly obey Tier-4 AST `AUTO_APPROVE` / `REQUIRE_ELEVATION` / `BLOCK` rules. Inside **Impromptu** conversations (no project root), workspace file-write and shell execution tools are disabled by default—limiting tools to user-attached files (read-only inspection), loaded skills, configured MCP tools, and global `.ag-memory-mcp` knowledge. |
| **Reliability & Fallbacks** | All transcripts, thought traces, tool/diff events, custom node coordinates, impromptu threads, archive flags, MCP configs, and `SKILL.md` manifests persist on disk across server/app restarts. Active streaming turns support mid-flight cancellation (`POST /api/turns/:runId/abort`). When a selected cloud provider lacks an active Vault key or local Ollama is offline, `agent-turn-runner.ts` executes a clearly labeled simulation fallback while still emitting structured trace events. |
| **Testing & Modularity** | `npm run check:modularity` (`<= 200` lines/file, `0` banned SDK imports) and `npm test` (existing + new unit and E2E suites) must pass 100% after implementation. |

---

## 3. Decision Log (`ADR D14` / `D14.1`–`D14.8`)

| ID | Decision | Alternatives Considered | Rationale & Key Invariants |
| :--- | :--- | :--- | :--- |
| **D14.1** | **Full Live Streaming Agent Engine via `packages/llm-gateway`** (`@google/genai`, Anthropic, OpenAI, OpenRouter, Ollama + labeled offline fallback) | 1. Structured deterministic/Ollama-only executor first<br>2. UI-first prototype with simulated events only | Delivers genuine Codex/Antigravity parity immediately by reusing Matrix's existing `packages/llm-gateway` adapters and `SmartRouter`, with bounded tool loops and real thought/diff streaming. |
| **D14.2** | **Option A: Modular Monolith + Unidirectional SSE + Hybrid SQLite/Config** (`matrix.db` additive `node_turns`/`node_turn_events`, `~/.matrix/global.db`, `.matrix/mcp.json`, `~/.matrix/mcp.json`, `SKILL.md`) | **Option B:** Stateful WebSocket event bus + single centralized global SQLite DB<br>**Option C:** `POST /api/ipc` 250ms polling + flat JSON transcript files | Unidirectional SSE (`EventSource`) streams live tokens, thoughts, and diffs natively with zero new npm dependencies; keeps per-project `.matrix/` directories portable while cleanly isolating global impromptu threads and archives in `~/.matrix/global.db`, and keeps MCP/Skill definitions human-editable on disk. |
| **D14.3** | **Dual Folder Picker** (Native OS folder dialog via `dialog:pickFolder` + Warm Obsidian Glass in-app directory browser fallback via `workspace:listDir`/`createDir` + editable input) | 1. In-app directory browser modal only<br>2. Native OS folder dialog only | Gives desktop users native OS browsing while guaranteeing headless, Linux/WSL, and automated E2E environments work seamlessly without OS dialog hangs. |
| **D14.4** | **Global Impromptu Conversations (`~/.matrix/global.db`), Rail Access, Promote to New/Existing Folder & Archive/Restore** | 1. Persisted Launchpad-only threads (promote to new folder only)<br>2. Ephemeral unpersisted scratchpad | Impromptu chats remain available everywhere via Launchpad + Sidebar Rail `QUICK CHATS`, preserve full history on promotion to either a new or existing project folder, and keep Launchpad uncluttered via non-destructive Archive/Restore filters. |
| **D14.5** | **Graphical Node-Programming Canvas Interaction Model** (Click select / `Shift+Click` & marquee multi-select, drag nodes + Group Holsters, double-click/`Open ⤢`/`Enter` opens Harness, magnetic bottom output port drag-to-link + `(+)` child spawner, edge select/unlink, 5 auto-sort modes) | 1. Toolbar mode toggle (`Interact / Open` vs `Arrange / Wire`)<br>2. Single-click floating bottom inspector bar | Matches standard node-graph editors (Figma/React Flow/Blender/ComfyUI) without forcing mode switches for everyday dragging and wiring, while keeping double-click / `Open ⤢` instant for prompting. |
| **D14.6** | **First-Class Automations & Macros Entry Points** (Graph toolbar button, Sidebar Rail quick button, `⌘K` palette, and Harness `/auto:` via `automations-modal.js`) | Keeping automations solely inside tab #2 of the node drawer | Surfaces existing `AutomationsService` capabilities at the workspace level so users can create, edit, delete, and launch sub-agent tasks or macros without hunting inside a node tab. |
| **D14.7** | **Customizations CRUD & Dual-Scope `.ag-memory-mcp` Explorer** (Workspace/Global MCP CRUD + 3s JSON-RPC probe/ADR D12 pin; Workspace/Global `SKILL.md` CRUD; Project + Global SQLite memory search across all categories) | Read-only scanner catalogs and project-architecture/5-session-only memory views | Unlocks self-service MCP and skill authoring on disk and exposes the complete `.ag-memory-mcp` knowledge graph (`architecture`, `decision`, `session`, `note`, `pattern`, `dead_end`, plus `~/.ag-memory-mcp/global.db`). |
| **D14.8** | **Bundled Codebase Audit Fixes** (Dynamic Topbar LLM Switcher synced with Harness, real FinOps timeframe windowing, Launchpad default startup view) | Leaving static 5-model switcher, cosmetic FinOps timeframe pills, and `dag` boot view | Eliminates disjoint UX state across views so model selection, cost windows, and onboarding flow behave accurately end-to-end. |

---

## 4. Final Detailed Design

### 4.1 Launchpad, Dual Folder Picker, Impromptu Conversations & Archive

- **Default Perspective (`app-shell.js`):** Application startup loads `launchpad` (`Ctrl+0`) first, presenting the active workspace hero card (when a workspace is loaded), 3 project actions (`Initialize New Project`, `Open Local Workspace`, `Clone Remote Repo`), the **Impromptu Conversations** panel, and **Recent Workspaces**—all styled in Warm Obsidian Glass.
- **Dual Folder Picker (`fs-dialog-service.ts`, `folder-picker-modal.js`):**
  - Every path field (`Parent Directory`, `Local Folder Path`, `Destination Path` in Launchpad; `Workspace Switcher`; `Promote to Project`) retains a manual text input and adds a `Browse…` button plus an `In-App Browser` option.
  - `dialog:pickFolder` attempts the native OS folder dialog (Electron `dialog.showOpenDialog` when available, falling back to PowerShell `FolderBrowserDialog` on Windows, `osascript` on macOS, or `zenity`/`kdialog` on Linux).
  - Cancellation returns `{ cancelled: true, path: null }`. Headless/unavailable environments return `{ fallbackRequired: true, reason }`, automatically opening `folder-picker-modal.js`.
  - `folder-picker-modal.js` calls `workspace:listDir` (root drive enumeration on Windows / `/` on POSIX, folder-only entries sorted alphabetically, hidden-folder toggle, path breadcrumbs) and `workspace:createDir` (`+ New Folder`), validating against null bytes and invalid segments.
- **Global Registry & Impromptu Conversations (`global-registry-service.ts`):**
  - Manages `~/.matrix/global.db` via Node 24 `node:sqlite` (WAL mode, `busy_timeout = 5000`, `MATRIX_GLOBAL_DB_PATH` override supported for isolated tests).
  - **Sidebar Rail & Launchpad:** Launchpad displays a `+ Quick Chat` button and active/archived Impromptu Conversations list; the sidebar rail renders a compact **QUICK CHATS** list beneath `ACTIVE EPICS` so users can jump into or start an impromptu thread from any perspective.
  - **Archive / Restore:** Both `workspace_registry` and `impromptu_conversations` carry an `archived_at` column (`NULL` = active). Launchpad provides segmented **`Active` | `Archived (N)`** filter pills and per-item `Archive` / `Restore` actions via `workspace:setArchived` and `impromptu:setArchived`. Archiving never deletes files or database records.
  - **Promote to Project (`impromptu:promoteToProject`):** Available from the Impromptu Harness header and Launchpad row. Lets the user pick an existing directory or create a new project folder (`Browse…` / in-app browser), optionally run `git init`, switches/bootstraps the workspace control plane, creates a Feature epic + root `ConversationNodeRecord`, copies `impromptu_turns` and `impromptu_events` into the project's `matrix.db` (`node_turns` + `node_turn_events`), sets `promoted_workspace_dir` + `archived_at` on the impromptu record, and opens the provisioned Conversation Graph (or navigates straight into the promoted node).

---

### 4.2 Graphical Node-Programming Canvas, Sorting & Automations

- **Canvas Pointer State Machine (`dag-canvas-interactions.js` + `dag-canvas.view.js`):**
  - **Selection:** Single-click selects one node (`selectedIds = new Set([id])`); `Shift+Click` toggles membership in `selectedIds`; toggling the toolbar **Pan / Marquee Select** mode (or `Shift+Drag` on empty canvas) renders a rubber-band selection rectangle to multi-select intersecting nodes.
  - **Opening the Harness:** Double-clicking a node, pressing `Enter` when a node is focused/selected, or clicking the node card's `Open ⤢` button opens the Full-Viewport Node Harness for that node.
  - **60 FPS Node & Multi-Node Dragging:** Dragging beyond a `4px` deadzone moves every node in `selectedIds` smoothly in memory, updating connected Bezier paths and bounding Group Holsters each animation frame; `pointerup` persists `{ [nodeId]: { x, y } }` into `.matrix/conversation-graph.json` via `conversation:saveLayout`.
  - **Interactive Group Holsters:** Group holster title bars have `pointer-events: auto` and a drag cursor. Dragging a holster header moves the holster and all member nodes together and persists updated positions. Dragging an individual node into a holster bounds highlights that holster and updates `groupId` on drop (`conversation:updateNode`); dragging a node outside clears or reassigns `groupId`.
  - **Magnetic Port Wiring:** Every node renders an interactive top input port and bottom output port. Dragging from a bottom output port draws a live temporary Bezier curve following the pointer; entering a `36px` radius of any distinct node's top port magnetically snaps and highlights the target port (rejecting self-loops and duplicate edges), committing `conversation:linkNodes` on release.
  - **Inline `(+)` Child Spawner:** Next to the bottom output port, a `+` button spawns a linked downstream conversation node (`conversation:createNode` with `parentNodeId` set and collision-free offset below the parent) and immediately opens it into the Full-Viewport Node Harness so the user can begin prompting in one click.
  - **Edge Selection & Removal:** Each rendered Bezier edge includes a `14px` transparent hit-path. Clicking an edge highlights it and reveals a floating `Unlink ×` pill at its midpoint (or accepts `Delete`/`Backspace`), calling `conversation:unlinkNodes`.
- **Auto-Sort & Layout Engine (`dag-layout-engine.js`):**
  - When custom `nodePositions` exist in `.matrix/conversation-graph.json`, `dag-canvas.view.js` uses them instead of overwriting positions on refresh; `buildReactFlowGraph` supplies default BFS coordinates for unpositioned nodes.
  - A **`Sort / Layout ▾`** toolbar menu computes clean non-overlapping coordinates and persists them via `conversation:saveLayout`, then auto-fits the viewport:
    1. **Topology (BFS)** — hierarchical depth tiers from Feature Epic roots.
    2. **Phase Columns** — four vertical lanes (`DESIGN` | `PLAN` | `EXECUTE` | `REVIEW`).
    3. **Group Clusters** — spatial cluster packing grouped by `groupId` + ungrouped shelf.
    4. **Chronological** — left-to-right / row-wrapped creation order.
    5. **Provider Lanes** — horizontal or vertical swimlanes by `provider` (`gemini`, `anthropic`, `openai`, `openrouter`, `ollama`).
    6. **Reset Auto-Layout** — clears manual overrides and restores fresh BFS layout.
- **First-Class Automations & Macros (`automations-modal.js`):**
  - Promoted from buried drawer tab #2 to a top-level **`Automations ⚡`** button on the Graph toolbar, a quick button in the Sidebar Rail footer, a Command Palette (`⌘K`) entry, and `/auto:` insertion in the Harness.
  - Supports creating, editing (`automation:update` or upsert), deleting, and running `SUB_AGENT` tasks and `MACRO` shell commands (binding execution results to the active project node when invoked from the graph/harness).

---

### 4.3 Full-Viewport Node Harness, Live SSE Agent Engine & Synced LLM Switcher

- **Full-Viewport Harness UI (`node-harness.view.js`, `harness-stream-renderer.js`, `harness-composer.js`):**
  - Replaces the 420px `.dag-workbench` side panel with a full-viewport workspace inside `#main-view` (leaving sidebar rail + topbar intact, with a `← Back to Graph` / `← Back to Launchpad` navigation bar).
  - **Shared Project & Impromptu Modes:**
    - *Header:* Back button, inline editable conversation title, active provider/model chip synced with the Topbar LLM Switcher, cumulative tokens & USD cost meter.
    - *Project Mode Actions:* Phase selector, Group selector, `Temp (No Memory)` toggle, `Hot-Swap ⚡`, `Fork Arena ⚔️`, `Automations ⚡`, and a toggleable **`Sandbox & Rollback`** slide-over utility panel (`sandbox:execCommand` + `sandbox:rollbackCheckpoint` + checkpoint list).
    - *Impromptu Mode Actions:* `Promote to Project` button, `Archive` toggle, and an explicit read-only indicator (`Isolated Chat · No Graph / No Repo Writes`).
  - **Readable Trail & Live Reasoning/Tool Timeline (`harness-stream-renderer.js`):**
    - Safe DOM-based Markdown renderer (headings, lists, inline code, fenced code blocks with copy button; zero `innerHTML` to satisfy strict CSP and prevent XSS).
    - Collapsible live execution blocks attached to each turn:
      - **Thought Process:** Streams `thought_delta` chunks in real time and records thinking duration/tokens.
      - **Tool & Activity Timeline:** Chronological cards for `file_read`, `file_edit` (with compact inline `- / +` unified diff hunk preview), `skill_load`, `mcp_call` (server, tool, ADR D12 pin badge, scrubbed result), `shell_exec` (Tier-4 AST decision + stdout/stderr), and `memory_query`.
  - **Rich Composer (`harness-composer.js`):**
    - Auto-resizing prompt textarea (`Ctrl+Enter` / `Cmd+Enter` submit; switches to `Stop ⏹` button while a run is active).
    - Attachment chips & pickers:
      - Workspace **`@file`** multi-picker (in Project mode).
      - **`+ Attach File`** picker (`<input type="file">` or workspace browser) allowing users to add external or local text/code/image/doc files (`<= 2 MiB` text, `<= 5 MiB` binary) for the model to inspect; persisted on turn context.
      - **`/skill`** picker (loads selected `SKILL.md` instructions into system/context prompt).
      - **`MCP Tools`** selector (pins specific enabled MCP servers/tools into the turn toolset).
      - **`/auto:`** automation trigger picker.
      - **Confidence Gate `%`** numeric control (default `95%`, triggering `CLARIFICATION_REQUIRED` pause when below workspace threshold).
- **Live Streaming Agent Engine (`agent-turn-runner.ts`, `agent-tools-executor.ts`, `turns.repo.ts`):**
  - **Execution Flow:**
    1. UI calls `POST /api/ipc` -> `orchestrator:startTurn` (accepts either `{ mode: 'project', featureId, nodeId, ... }` or `{ mode: 'impromptu', conversationId, ... }`).
    2. Backend evaluates Step 0 Confidence Gate; if paused, persists the `PAUSED_GATE` system entry and returns `{ status: 'CLARIFICATION_REQUIRED', ... }`.
    3. In Project mode, snapshots workspace via `WorkspaceCheckpointer` (`ckpt-...`), creates a `node_turns` record (`status: 'STREAMING'`), starts async execution on `AgentTurnRunner`, and immediately returns `{ status: 'STARTED', runId, turnId }`.
    4. UI opens `new EventSource('/api/turns/' + encodeURIComponent(runId) + '/stream')` (`GET /api/turns/:runId/stream`). Past events for `runId` replay from memory/SQLite before live chunks stream (`turn_started`, `thought_delta`, `tool_start`, `tool_diff`, `tool_result`, `assistant_delta`, `turn_completed`, `turn_error`, `turn_aborted`).
    5. User cancellation hits `POST /api/turns/:runId/abort`, triggering the turn's `AbortController` and recording partial output + `ABORTED` status.
  - **Bounded Tool Loop & Provider Transport:**
    - Runs up to `8` tool-call iterations per turn using `packages/llm-gateway` (`GeminiAdapter` strictly using `@google/genai`, `AnthropicAdapter`, `OpenAIAdapter`, `OpenRouterAdapter`, `UnifiedLocalAdapter`), honoring encrypted Vault keys + `SmartRouter` + DLP scrubbing on all inputs and outputs.
    - Exposed tools (scoped by mode):
      - *Project Mode:* `read_file`, `list_files`, `search_files`, `edit_file` (applies edit inside workspace root, computes unified diff, inserts `DIRTY` `provenance_spans` row), `run_shell` (Tier-4 AST classifier + `SandboxExecutor`), `load_skill`, `call_mcp_tool` (ADR D12 pin check), `search_memory`.
      - *Impromptu Mode:* `inspect_attachment`, `load_skill`, `call_mcp_tool`, `search_global_memory` (`edit_file` and `run_shell` omitted/denied).
    - *Graceful Offline / Keyless Fallback:* If a cloud provider has no active Vault key or local Ollama is unreachable, `AgentTurnRunner` emits a clearly tagged fallback trace (`thought_delta` + `tool_start`/`tool_result` for attached files/skills/MCPs + `assistant_delta`) so the harness remains testable and transparent without fake silent claims.
- **Synced Dynamic LLM Switcher (`llm-switcher.js` + `vault:listAvailableModels`):**
  - Replaces the hardcoded 5-model array with `vault:listAvailableModels`, merging Vault `discovered_models` for all `ACTIVE` sealed keys, live Ollama `/api/tags` models (when reachable), and curated default descriptors so users always have baseline choices.
  - Selecting a model updates `ctx.state` and, when a Project Node Harness or Impromptu Harness is open, persists the active provider/model to that conversation (`conversation:updateNode` / `impromptu:update`) and updates the Harness header badge; switching model inside the Harness likewise syncs the Topbar pill.

---

### 4.4 Customizations CRUD, Dual-Scope Memory & FinOps Timeframes

- **MCP Server Registry CRUD (`mcp-registry-service.ts`, `mcp-skill-modals.js`):**
  - Config files: `<workspace>/.matrix/mcp.json` (workspace scope) and `~/.matrix/mcp.json` (global scope), merged with Matrix's built-in core entries (`CORE_MCP_SERVERS`).
  - **`+ Add MCP Server` / `Edit` Modal:** Server ID (`^[a-z0-9_-]+$`), Scope (`workspace` | `global`), Transport (`stdio` with command, args array, env keys; or `sse` / `streamable-http` with URL & header placeholders), Activation Mode (`eager` | `lazy`), Enabled toggle, and optional manual fallback tool definitions.
  - **Live Discovery & ADR D12 Pinning (`mcp:probeTools`):** Spawns stdio or queries HTTP MCP endpoints with a `3000ms` timeout using `clean-env` secret isolation (`createCleanProcessEnv`), executes JSON-RPC `initialize` + `tools/list`, registers schemas through `UniversalMcpHost` to compute canonical SHA-256 `pinnedHash` per tool, and persists pinned hashes into `mcp.json`. If offline or probe fails, shows actionable diagnostics and retains manual/cached tool schemas without breaking registry view.
  - **Harness Tool Execution (`call_mcp_tool`):** Invokes enabled MCP server tools after verifying runtime schema hash matches the ADR D12 pin (failing closed on tool-poisoning drift).
- **Skills (`SKILL.md`) Manager (`skills-manager-service.ts`, `mcp-skill-modals.js`):**
  - **`+ New Skill` & `Import Skill`:** Writes valid YAML frontmatter (`name`, `description`) + Markdown body to `.matrix/skills/<slug>/SKILL.md` (workspace) or `~/.gemini/config/skills/<slug>/SKILL.md` (global).
  - Strictly validates `slug` against `^[a-z0-9-]+$` and resolves canonical paths inside the target root to block path traversal.
  - User-owned workspace/global skills expose `View / Edit` and `Delete` actions; plugin/builtin skills open in a read-only preview modal. `CustomizationsScanner.MAX_SKILLS` increases from `100` to `250`.
- **Dual-Scope `.ag-memory-mcp` Explorer (`direct-sqlite-reader.ts`, `memory-inspector.js`):**
  - Extends `AgMemorySqliteReader` with:
    - `listProjectMemory(options?: { category?: AgMemoryCategory | 'all'; query?: string; limit?: number })` querying **all** categories (`architecture`, `decision`, `session`, `note`, `pattern`, `dead_end`) from `<workspace>/.ag-memory-mcp/memory.db`.
    - `searchGlobalKnowledge(query?: string, limit?: number)` reading `~/.ag-memory-mcp/global.db` (inspecting SQLite schema dynamically via `sqlite_master` / `PRAGMA table_info` so both v3.1 global schemas and test fixtures load cleanly without brittle column assumptions).
  - `customizations-tabs.js` + `memory-inspector.js` render **Scope Pills (`All` | `Project` | `Global`)**, **Category Filter Chips**, instant full-text filtering across titles/summaries/tags/files, a **Full-Content Node Reader Modal** showing complete markdown and anchored file paths, and the existing Dead-Ends Reopen manager.
- **FinOps Timeframe Filtering (`finops-dashboard.vm.ts`, `finops-hardware.view.js`):**
  - `dashboard:getFinOpsSummary` accepts optional `timeframe?: 'live' | 'today' | '7d' | '30d' | 'all'`.
  - Computes `[startIso, endIso]` window on `usage_ledger` and `provenance_spans` queries (`live` = last 24h / active session, `today` = current `dateDay`, `7d` = trailing 7 days, `30d` = trailing 30 days / `dateMonth`, `all` = unbounded) so clicking timeframe pills updates KPI cards, quotas, ROI leaderboard, and CSV exports accurately.

---

### 4.5 Database Schemas

#### A. Additive Workspace Tables (`packages/storage/src/turns-ddl.ts` in `.matrix/matrix.db`)

```sql
CREATE TABLE IF NOT EXISTS node_turns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  conversation_node_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL, -- 'user' | 'assistant' | 'system'
  status TEXT NOT NULL, -- 'STREAMING' | 'COMPLETED' | 'PAUSED_GATE' | 'ABORTED' | 'FAILED'
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  content TEXT NOT NULL,
  reasoning_text TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]', -- [{ kind: 'file'|'skill'|'mcp'|'auto', name, path?, sizeBytes? }]
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_json TEXT NOT NULL DEFAULT '[]',
  checkpoint_id TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_node_turns_node ON node_turns(conversation_node_id, turn_index, created_at);

CREATE TABLE IF NOT EXISTS node_turn_events (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES node_turns(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL, -- 'thought_delta' | 'tool_start' | 'tool_diff' | 'tool_result' | 'assistant_delta' | 'status'
  tool_name TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_events_turn ON node_turn_events(turn_id, seq);
```

#### B. Global Registry & Impromptu Store (`~/.matrix/global.db`)

```sql
CREATE TABLE IF NOT EXISTS workspace_registry (
  workspace_dir TEXT PRIMARY KEY,
  workspace_name TEXT NOT NULL,
  vcs_kind TEXT DEFAULT 'git',
  last_opened_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ws_reg_opened ON workspace_registry(archived_at, last_opened_at DESC);

CREATE TABLE IF NOT EXISTS impromptu_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  total_cost_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  promoted_workspace_dir TEXT,
  promoted_feature_id TEXT,
  promoted_node_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_impromptu_updated ON impromptu_conversations(archived_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS impromptu_turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES impromptu_conversations(id) ON DELETE CASCADE,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  content TEXT NOT NULL,
  reasoning_text TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_json TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_imp_turns_conv ON impromptu_turns(conversation_id, turn_index, created_at);

CREATE TABLE IF NOT EXISTS impromptu_events (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES impromptu_turns(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  tool_name TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_imp_events_turn ON impromptu_events(turn_id, seq);
```

---

### 4.6 IPC & HTTP SSE Contracts

#### IPC Channels (`apps/desktop/src/ipc/workbench-contracts.ts` + `preload-bridge.ts` allowlist)

| Channel | Request Payload | Response Summary |
| :--- | :--- | :--- |
| `dialog:pickFolder` | `{ title?: string; defaultPath?: string }` | `{ cancelled: boolean; path: string \| null; fallbackRequired?: boolean; reason?: string }` |
| `workspace:listDir` | `{ dirPath?: string; includeHidden?: boolean }` | `{ currentPath: string; parentPath: string \| null; roots: string[]; entries: Array<{ name: string; path: string; isGitRepo: boolean }> }` |
| `workspace:createDir` | `{ parentPath: string; name: string }` | `{ createdPath: string; name: string }` |
| `workspace:setArchived` | `{ workspaceDir: string; archived: boolean }` | `{ workspaceDir: string; archivedAt: string \| null }` |
| `impromptu:list` | `{ includeArchived?: boolean }` | `{ active: ImpromptuSummary[]; archived: ImpromptuSummary[] }` |
| `impromptu:create` | `{ title?: string; provider?: ProviderId; modelId?: string }` | `{ conversation: ImpromptuConversation }` |
| `impromptu:update` | `{ conversationId: string; title?: string; provider?: ProviderId; modelId?: string }` | `{ conversation: ImpromptuConversation }` |
| `impromptu:setArchived` | `{ conversationId: string; archived: boolean }` | `{ conversationId: string; archivedAt: string \| null }` |
| `impromptu:getTranscript` | `{ conversationId: string }` | `{ conversation: ImpromptuConversation; transcript: PersistedTurnView[] }` |
| `impromptu:promoteToProject` | `{ conversationId: string; mode: 'NEW' \| 'LOCAL'; path: string; name?: string; initGit?: boolean; featureTitle?: string }` | `{ workspace: WorkspaceContextPayload; featureId: string; nodeId: string; migratedTurns: number }` |
| `conversation:saveLayout` | `{ positions: Record<string, { x: number; y: number }>; reset?: boolean }` | `{ savedCount: number; positions: Record<string, { x: number; y: number }> }` |
| `automation:update` | `{ id: string; title?: string; kind?: AutomationKind; description?: string; commandOrPrompt?: string; provider?: ProviderId; modelId?: string }` | `AutomationRecord` |
| `orchestrator:startTurn` | `{ mode: 'project' \| 'impromptu'; featureId?: string; nodeId?: string; conversationId?: string; prompt: string; provider?: ProviderId; modelId?: string; confidencePct?: number; skillNames?: string[]; filePaths?: string[]; mcpServerIds?: string[]; attachments?: AttachmentInput[] }` | `{ status: 'STARTED' \| 'CLARIFICATION_REQUIRED'; runId?: string; turnId: string; clarificationPrompt?: string; transcript?: PersistedTurnView[] }` |
| `vault:listAvailableModels` | `undefined` | `{ models: AvailableModelOption[]; defaultProvider: ProviderId; defaultModelId: string }` |
| `mcp:upsertServer` | `{ scope: 'workspace' \| 'global'; serverId: string; transport: 'stdio' \| 'sse' \| 'streamable-http'; mode: 'eager' \| 'lazy'; enabled?: boolean; command?: string; args?: string[]; envKeys?: string[]; url?: string; headers?: Record<string, string>; manualTools?: ToolDefInput[] }` | `McpServerCatalogItem` |
| `mcp:deleteServer` | `{ serverId: string; scope: 'workspace' \| 'global' }` | `{ deleted: boolean; serverId: string }` |
| `mcp:probeTools` | `{ serverId: string; scope?: 'workspace' \| 'global' }` | `{ serverId: string; ok: boolean; source: 'live' \| 'fallback'; pinnedTools: PinnedToolInfo[]; error?: string }` |
| `skills:upsert` | `{ scope: 'workspace' \| 'global'; slug: string; name?: string; description: string; body: string }` | `ScannedSkillItem` |
| `skills:delete` | `{ scope: 'workspace' \| 'global'; slug: string }` | `{ deleted: boolean; skillPath: string }` |
| `skills:read` | `{ skillPath: string }` | `{ name: string; description: string; body: string; source: string; editable: boolean }` |
| `memory:searchAll` | `{ scope?: 'all' \| 'project' \| 'global'; category?: string; query?: string; limit?: number }` | `{ projectInitialized: boolean; globalAvailable: boolean; projectNodes: MemoryNodeView[]; globalNodes: MemoryNodeView[]; deadEnds: DeadEndView[] }` |
| `dashboard:getFinOpsSummary` | `{ dateDay: string; dateMonth: string; timeframe?: 'live' \| 'today' \| '7d' \| '30d' \| 'all' }` | `FinOpsDashboardPayload` |

#### HTTP Loopback Endpoints (`apps/desktop/src/server/control-plane-server.ts`)

- **`GET /api/turns/:runId/stream`** — `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`. Enforces loopback/origin validation; replays buffered turn events for `runId`, then emits live SSE frames (`event: <type>\ndata: <DLP-scrubbed JSON>\n\n`) until terminal `turn_completed`, `turn_error`, or `turn_aborted`.
- **`POST /api/turns/:runId/abort`** — Enforces loopback/origin check; triggers `AbortController.abort()` for `runId` and returns `{ ok: true, runId, aborted: boolean }`.

---

### 4.7 Module Decomposition Blueprint (`<= 200` Lines/File Gate)

To adhere strictly to `scripts/check-modularity.ts` (`MAX_LINES = 200`), new functionality is split across focused, single-responsibility modules:

- **Storage (`packages/storage`, `packages/memory-bridge`):**
  - `packages/storage/src/turns-ddl.ts` — Additive `node_turns` & `node_turn_events` schema applied in `schema-ddl.ts`.
  - `packages/storage/src/repositories/turns.repo.ts` — Typed CRUD & event append/replay for persisted turns.
  - `packages/memory-bridge/src/direct-sqlite-reader.ts` (+ helper `global-memory-reader.ts` if needed to stay `<= 200` lines) — Project all-category queries + dynamic `~/.ag-memory-mcp/global.db` search.
- **Desktop Backend Services (`apps/desktop/src/server/`):**
  - `fs-dialog-service.ts` — OS native folder picker bridge + safe `listDir` / `createDir` traversal guards.
  - `global-registry-service.ts` — `~/.matrix/global.db` manager for workspaces, archives, impromptu chats, and Promote-to-Project migration.
  - `agent-turn-runner.ts` — Async turn coordinator, SSE run registry, abort controller, and gateway streaming loop.
  - `agent-tools-executor.ts` — Bounded tool dispatch (`read_file`, `edit_file` + unified diff + provenance, `run_shell` Tier-4 AST, `load_skill`, `call_mcp_tool`, `search_memory`) respecting Project vs. Impromptu permissions.
  - `mcp-registry-service.ts` — Workspace/Global `.matrix/mcp.json` CRUD, 3s JSON-RPC probe (`initialize`/`tools/list`), and ADR D12 SHA-256 pinning.
  - `skills-manager-service.ts` — Workspace/Global `SKILL.md` read/write/delete with strict slug & root-path validation.
- **Desktop UI (`apps/desktop/src/ui/`):**
  - `components/folder-picker-modal.js` — Reusable Warm Obsidian directory browser modal + inline `Browse…` helper attached across Launchpad & modals.
  - `components/dag-canvas-interactions.js` — Node selection, marquee multi-select, node & holster drag, magnetic port wiring, and edge hit-testing.
  - `components/dag-layout-engine.js` — 5 auto-sort algorithms (`Topology`, `Phase`, `Group`, `Chronological`, `Provider`) + reset layout.
  - `components/automations-modal.js` — Top-level Automations & Macros CRUD + invocation dialog.
  - `views/node-harness.view.js` — Full-viewport shared harness shell (Project & Impromptu modes, header, Sandbox drawer toggle, Promote modal trigger).
  - `components/harness-stream-renderer.js` — CSP-safe markdown/code renderer, collapsible Thought Process accordions, and Tool/Diff/MCP activity cards.
  - `components/harness-composer.js` — Prompt input (`Ctrl+Enter`, `Stop ⏹`), `@file`, local file reader/uploader, `/skill`, MCP tool selector, `/auto:`, and Confidence `%` controls.
  - `components/mcp-skill-modals.js` — Add/Edit/Probe MCP Server & Create/Edit/Import `SKILL.md` modals.
  - `components/memory-inspector.js` — Unified Project + Global `.ag-memory-mcp` search, scope/category pills, and full-content reader modal.

---

### 4.8 Error Handling, Security Edge Cases & Verification Strategy

- **Error Handling & Security Edge Cases:**
  - *Path Traversal & Invalid Paths:* `listDir`, `createDir`, `skills:upsert`, `skills:read`, and `edit_file` normalize via `path.resolve()` + `realpathSync()` and reject null bytes, `..` escapes outside authorized roots, or non-matching skill slugs (`^[a-z0-9-]+$`).
  - *Attachment Oversize / Binary Safety:* Attachments exceeding `2 MiB` (text) or `5 MiB` (binary) are rejected cleanly with a toast before IPC transmission (`MAX_BODY_BYTES` on `/api/ipc` raised appropriately or attachment chunked/guarded cleanly).
  - *MCP Rug-Pull Defense (ADR D12):* Before `agent-tools-executor.ts` dispatches `call_mcp_tool`, the live tool schema hash is verified against the stored `pinnedHash`; mismatch aborts the call with an explicit security alert in the tool log.
  - *SSE Reconnect / Late Attach:* `agent-turn-runner.ts` buffers emitted `node_turn_events` sequentially; late SSE subscribers receive all prior sequence numbers immediately before live chunks, preventing lost thoughts or tokens.
  - *Impromptu Sandbox Hardening:* Impromptu runs omit `edit_file` and `run_shell` from the model's tool schema and reject any direct invocation server-side.
- **Verification Strategy:**
  1. **Modularity & SDK Gate:** `npm run check:modularity` must pass with `0` files over `200` lines and `0` imports of `@google/generative-ai`.
  2. **CSP & Syntax Checks:** `node --check` on every new/edited `.js` file; strict `script-src 'self'` header enforcement verified in E2E tests.
  3. **Automated Unit & E2E Suites (`npm test`):**
     - `storage`: `node_turns` / `node_turn_events` CRUD & sequence replay.
     - `memory-bridge`: All-category `.ag-memory-mcp` project queries + `~/.ag-memory-mcp/global.db` dynamic reader.
     - `desktop` & `e2e`: Folder browser traversal guards & `createDir`; Global registry archive/restore + Impromptu CRUD + `promoteToProject` transcript migration; `conversation:saveLayout` coordinate persistence & layout engine invariants; `orchestrator:startTurn` -> `GET /api/turns/:runId/stream` SSE event delivery -> `POST /api/turns/:runId/abort` -> SQLite reload parity; MCP server CRUD + mock/offline `probeTools` + ADR D12 pin mismatch block; Skill `SKILL.md` create/edit/delete; FinOps timeframe windowing (`live`/`today`/`7d`/`30d`/`all`).
