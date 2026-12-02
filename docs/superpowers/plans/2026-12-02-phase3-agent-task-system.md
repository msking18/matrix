# Matrix v2 Phase 3: Built-In Agent Task System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Matrix's persistent, workspace-native Agent Task System (`#4`) with a SQLite task graph (`workspace_tasks` + `task_dependencies` in `.matrix/matrix.db`, plus checklist-only `impromptu_tasks` in `~/.matrix/global.db`), token-efficient native agent tools (`set_tasks`, `update_task`, `list_tasks`), prefix-cache-safe behavioral prompt & `<turn_context>` live user-edit sync, automatic `in_progress` reconciliation on turn completion/error/abort, isolated task cloning across DAG branches/handoffs/arena forks/impromptu promotion, a pinned collapsible harness checklist bar + inline transcript milestones, and a filterable Workspace Tasks Inspector tab.

**Architecture:** Grounded in `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (§6.3 & §7). Project chats persist a hierarchical, dependency-aware task graph (`workspace_tasks`, `task_dependencies`) inside `.matrix/matrix.db` scoped by `(project_id, node_id)`. Impromptu chats persist lightweight checklist-only rows (`impromptu_tasks`) inside `~/.matrix/global.db`. To avoid colliding with Matrix's existing `tasks:*` background-shell IPC namespace (`BackgroundTaskManager`), all Agent Task System IPC channels use the dedicated `agentTasks:*` prefix. Static behavioral instructions live in `messages[0]`, while dynamic task state and mid-run user edits inject strictly into `<turn_context>` on `user` messages / step boundaries so LLM prompt prefix caching stays intact. On any DAG branch, Cognitive Handoff hot-swap, Arena fork, or Impromptu promotion, incomplete tasks are cloned as independent rows with `source_kind`/`source_id` lineage and remapped intra-branch parent/blocker IDs.

**Tech Stack:** Node.js `>= 24.0.0` native ESM TypeScript (`--experimental-strip-types`), built-in `node:sqlite` (`DatabaseSync` WAL), `DaemonEventBus`, Electron 45 Vanilla ES-module JS/CSS UI (`apps/desktop/src/ui/`), and `node:test`. **Zero new external npm dependencies.**

---

## Global Constraints

1. **Strict `<= 200` LOC Modularity Gate:** `npm run check:modularity` audits EVERY `.ts`, `.js`, `.css`, `.html` file in `packages/`, `apps/`, `scripts/`, and `tests/`. Every file MUST remain `<= 200` lines. Proactively split helpers — `node-harness.view.js` (199), `harness-stream-renderer.js` (200), `impromptu-store.ts` (196), `agent-turn-runner.ts` (197), `agent-turn-fallback.ts` (197), and `workspace-runtime.ts` (195) are already at/near 200 LOC.
2. **Forbidden SDK Check:** NEVER import `@google/generative-ai`; always use `@google/genai`.
3. **Zero New External Packages (Supply-Chain Guard `STRICT`):** Use Node 24 built-ins only (`node:sqlite`, `node:crypto`, etc.).
4. **Prefix-Cache Stability:** Never mutate `messages[0]` (`system`) with dynamic task lists or mid-run user edits. Keep static concise task guidance in `messages[0]` and place live task state + mid-run user task deltas strictly inside `<turn_context>`.
5. **Branch Isolation & Cycle Safety:** Parallel DAG branches, Cognitive Handoff hot-swaps, and Arena forks MUST clone incomplete tasks as independent rows (preserving `source_kind` / `source_id` lineage and remapping intra-branch `parent_task_id` & `blockedBy` IDs while dropping external completed blockers). Dependency cycles and self-dependencies MUST be rejected atomically.
6. **Windows PowerShell & Sandbox:** Use `;` (never `&&`) in PowerShell 5.1 commands. Run `node --test` and `npm run check:modularity` inside the sandbox; do not retry failed sandbox `git commit` calls — the controller commits cleanly outside the sandbox (`BypassSandbox: true`).

## Review Focus (Critical Failure Modes)

1. **Stale `in_progress` spinners after turn end/error/abort:** Every turn termination path (`finalizeTurnSuccess`, `finalizeTurnFailure`, user abort, stream disconnect) MUST reconcile dangling `in_progress` tasks (transitioning them to `pending` or `failed` as appropriate) and emit `task.updated` + `TASK_LIST_UPDATED`.
2. **Branch/rollback state corruption:** Editing, completing, or deleting a task in Branch B MUST never mutate Branch A's rows; cloning MUST preserve intra-branch hierarchy and blocker edges cleanly.
3. **Dependency cycles & broken readiness calculation:** `set_tasks` / `update_task` / `agentTasks:*` MUST reject self-dependencies and cyclic `blockedBy` graphs atomically; `isReady` MUST be `true` iff `status === 'pending'` and every blocker in `blockedBy` has status `'completed'` or `'skipped'`.
4. **Prefix-cache busting from dynamic task lists:** `messages[0]` (`system`) MUST remain byte-identical regardless of task count, edits, or mid-run user checklist changes.
5. **Channel collision & 200-LOC gate regression:** Use `agentTasks:*` (never overwriting background-shell `tasks:*`), allowlist all new channels in `preload-bridge.ts`, and keep every file `<= 200` LOC (`npm run check:modularity` + `npm test`).

---

## File Map

| File | Responsibility | Action | Target LOC |
| --- | --- | --- | --- |
| `packages/storage/src/tasks-ddl.ts` | `workspace_tasks` & `task_dependencies` SQLite DDL + indexes | Add | <= 60 |
| `packages/storage/src/repositories/workspace-tasks-graph.helper.ts` | Row mapping, cycle detection, `isReady` computation, branch clone remapping | Add | <= 170 |
| `packages/storage/src/repositories/workspace-tasks.repo.ts` | `WorkspaceTasksRepository` (`listTasks`, `setTasks`, `createTask`, `updateTask`, `deleteTask`, `reorderTasks`, `reconcileDanglingInProgress`, `cloneIncompleteTasksForBranch`) | Add | <= 190 |
| `packages/storage/src/schema-ddl.ts` | Include `TASKS_DDL` in `applyMigrations` | Modify | <= 115 |
| `packages/storage/src/index.ts` | Export `WorkspaceTasksRepository` & task types | Modify | <= 75 |
| `apps/desktop/src/server/registry/impromptu-tasks-store.ts` | `impromptu_tasks` schema & checklist-only CRUD in `global.db` | Add | <= 170 |
| `apps/desktop/src/server/registry/impromptu-store.ts` | Expose `tasks: ImpromptuTasksStore` on `ImpromptuStore` | Modify | <= 199 |
| `apps/desktop/src/server/workspace/workspace-runtime.ts` | Instantiate `tasksRepo: WorkspaceTasksRepository` on `WorkspaceRuntime` | Modify | <= 198 |
| `apps/desktop/src/server/turns/agent-tools-tasks.helper.ts` | `AGENT_TASK_TOOLS`, `IMPROMPTU_TASK_TOOLS`, `runSetTasks`, `runUpdateTask`, `runListTasks` | Add | <= 185 |
| `apps/desktop/src/server/turns/agent-tools-defs.ts` | Register Project & Impromptu task tools | Modify | <= 105 |
| `apps/desktop/src/server/turns/agent-tools-executor.ts` | Dispatch `set_tasks`, `update_task`, `list_tasks` with DLP scrubbing | Modify | <= 195 |
| `apps/desktop/src/server/turns/turn-tasks-sync.helper.ts` | `TaskMutationTracker`, `formatTaskTurnContext`, `injectMidTurnTaskEdits`, `reconcileTurnTasksOnEnd` | Add | <= 165 |
| `apps/desktop/src/server/turns/agent-turn-fallback.ts` | Static behavioral prompt in `messages[0]`; dynamic task state in `<turn_context>` | Modify | <= 199 |
| `apps/desktop/src/server/turns/agent-turn-runner.ts` | Inject mid-run user task edits & reconcile dangling `in_progress` in `finally` | Modify | <= 199 |
| `apps/desktop/src/ipc/agent-tasks-contracts.ts` | `agentTasks:*` IPC request/response & `TaskView` types | Add | <= 95 |
| `apps/desktop/src/ipc/workbench-contracts.ts` | Merge `AgentTasksIpcChannelMap` | Modify | <= 170 |
| `apps/desktop/src/preload/preload-bridge.ts` | Allowlist `agentTasks:*` channels | Modify | <= 150 |
| `apps/desktop/src/server/ipc/agent-tasks-ipc-handlers.ts` | Handle `agentTasks:{list,set,create,update,reorder,delete,cloneForBranch}` + `TaskMutationTracker` | Add | <= 175 |
| `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts` | Register `agentTasks:*` handlers & clone on `conversation:createNode` with `parentNodeId` | Modify | <= 195 |
| `apps/desktop/src/server/ipc/import-ipc-handlers.ts` | Clone incomplete tasks on `conversation:forkNode` | Modify | <= 95 |
| `apps/desktop/src/server/workspace/workspace-bootstrap.ts` | Wire `TaskMutationTracker` & clone on `dag:hotSwapNodeModel` / `dag:forkArena` | Modify | <= 198 |
| `apps/desktop/src/server/registry/impromptu-promote.ts` | Clone incomplete `impromptu_tasks` into `workspace_tasks` on promote | Modify | <= 150 |
| `apps/desktop/src/ui/styles/harness-tasks.css` | Styles for pinned collapsible checklist bar, inline milestones & Inspector tab | Add | <= 155 |
| `apps/desktop/src/ui/index.html` | Load `styles/harness-tasks.css` | Modify | <= 35 |
| `apps/desktop/src/ui/components/harness-task-bar.js` | Pinned collapsible checklist bar (progress pill, inline edit/add/reorder/skip/status) | Add | <= 190 |
| `apps/desktop/src/ui/components/harness-task-milestone.js` | Subtle inline `TASK_MILESTONE` transcript row renderer | Add | <= 85 |
| `apps/desktop/src/ui/views/node-harness.view.js` | Mount `harness-task-bar`, hydrate initial tasks & live `TASK_LIST_UPDATED` | Modify | <= 199 |
| `apps/desktop/src/ui/components/harness-stream-renderer.js` | Render `TASK_MILESTONE` / `TASK_LIST_UPDATED` SSE events in transcript | Modify | <= 199 |
| `apps/desktop/src/ui/components/inspector-tasks-tab.js` | Filterable Workspace Tasks Inspector tab (`This Chat` / `All Workspace`, status filter, jump-to-chat) | Add | <= 175 |
| `apps/desktop/src/ui/components/harness-side-drawer.js` | Add `Tasks` tab, active badge, and `task.updated` live refresh | Modify | <= 165 |

---

## Task 1: SQLite Task Graph Storage (`workspace_tasks`, `task_dependencies`, & `impromptu_tasks`)

**Files:**
- Add: `packages/storage/src/tasks-ddl.ts`
- Add: `packages/storage/src/repositories/workspace-tasks-graph.helper.ts`
- Add: `packages/storage/src/repositories/workspace-tasks.repo.ts`
- Modify: `packages/storage/src/schema-ddl.ts`
- Modify: `packages/storage/src/index.ts`
- Add: `apps/desktop/src/server/registry/impromptu-tasks-store.ts`
- Modify: `apps/desktop/src/server/registry/impromptu-store.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-runtime.ts`
- Test: `packages/storage/tests/phase3-workspace-tasks.test.ts`

- [ ] **Step 1: Write the failing test (`packages/storage/tests/phase3-workspace-tasks.test.ts`)**
  - Test 1 (`workspace_tasks` + `task_dependencies` CRUD & `setTasks`): `applyMigrations` creates `workspace_tasks` and `task_dependencies`; `setTasks` batch-creates/replaces ordered tasks for `(projectId, nodeId)` including parent hierarchy and `blockedBy` dependencies.
  - Test 2 (`isReady` & Cycle Rejection): `listTasks` computes `isReady === true` only when `status === 'pending'` and every blocker in `blockedBy` is `'completed'` or `'skipped'`; self-dependencies and multi-hop cycles (`A -> B -> A`) throw atomically and roll back without partial writes.
  - Test 3 (`reconcileDanglingInProgress`): transitions all `'in_progress'` tasks for a `nodeId` back to `'pending'` (or `'failed'` when specified) and returns the updated rows.
  - Test 4 (`cloneIncompleteTasksForBranch`): clones only non-terminal tasks (`pending`, `in_progress` normalized to `pending`, `blocked`) from `sourceNodeId` to `targetNodeId` with fresh UUIDs, `source_kind: 'branch_clone'`, `source_id: origTask.id`, and remaps intra-branch `parentTaskId` & `blockedBy` links (dropping completed external blockers); mutating cloned tasks does not affect `sourceNodeId`.
  - Test 5 (`ImpromptuTasksStore`): `impromptu_tasks` supports checklist-only create/set/update/delete/reconcile/list and cascade-deletes when the parent `impromptu_conversations` row is deleted.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test packages/storage/tests/phase3-workspace-tasks.test.ts`
  - Expected: FAIL (`WorkspaceTasksRepository` / `tasks-ddl.ts` not found).

- [ ] **Step 3: Implement Task 1 cleanly (all files `<= 200` LOC)**
  - Implement `tasks-ddl.ts` (`workspace_tasks` + `task_dependencies` + indexes on `(project_id, node_id, sort_order)` and `task_dependencies(blocked_by_task_id)`).
  - Implement `workspace-tasks-graph.helper.ts` (`detectDependencyCycle`, `computeTaskReadiness`, `mapTaskRow`, `remapClonedTasks`).
  - Implement `workspace-tasks.repo.ts` (`listTasks`, `getTaskById`, `setTasks`, `createTask`, `updateTask`, `reorderTasks`, `deleteTask`, `reconcileDanglingInProgress`, `cloneIncompleteTasksForBranch`).
  - Implement `impromptu-tasks-store.ts` (`impromptu_tasks` table with `ON DELETE CASCADE` to `impromptu_conversations`, checklist CRUD + `reconcileDanglingInProgress` + `listForConversation`), wire `tasks: ImpromptuTasksStore` onto `ImpromptuStore` and `tasksRepo: WorkspaceTasksRepository` onto `WorkspaceRuntime`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test packages/storage/tests/phase3-workspace-tasks.test.ts; npm run check:modularity`
  - Expected: All 5 tests PASS, `0` modularity violations.

---

## Task 2: Agent Task Tools (`set_tasks`, `update_task`, `list_tasks`) & Static Prompt Guidance

**Files:**
- Add: `apps/desktop/src/server/turns/agent-tools-tasks.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-defs.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-executor.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-fallback.ts`
- Test: `apps/desktop/tests/phase3-agent-task-tools.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase3-agent-task-tools.test.ts`)**
  - Test 1: `getModeToolDefinitions('project')` exposes full `set_tasks`, `update_task`, `list_tasks` (with `parentTaskId`, `blockedBy`, `ownerKind`, `ownerId`), while `getModeToolDefinitions('impromptu')` exposes checklist-only `set_tasks`, `update_task`, `list_tasks`.
  - Test 2: Executing `set_tasks`, `update_task`, and `list_tasks` via `executeAgentTool` persists rows in `WorkspaceTasksRepository` / `ImpromptuTasksStore`, computes `isReady`, DLP-scrubs output, emits `TASK_LIST_UPDATED` + `TASK_MILESTONE` via `ctx.emitStatus`, and publishes `task.updated` on `DaemonEventBus`.
  - Test 3: `buildAgentMessages` includes static task-system behavioral instructions in `messages[0]` (`system`) identically for empty or populated task graphs.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase3-agent-task-tools.test.ts`
  - Expected: FAIL (`agent-tools-tasks.helper.ts` not found).

- [ ] **Step 3: Implement Task 2 cleanly**
  - In `agent-tools-tasks.helper.ts`: define `PROJECT_TASK_TOOLS` and `IMPROMPTU_TASK_TOOLS` (using `def(...)` from `agent-tools-schemas.helper.ts`), and implement `runSetTasks`, `runUpdateTask`, `runListTasks` working uniformly against `tasksRepo` (Project) or `impromptuTasks` (Impromptu), emitting `TASK_LIST_UPDATED` / `TASK_MILESTONE` and `eventBus.publish({ topic: 'task.updated', ... })`.
  - Register tools in `agent-tools-defs.ts` and dispatch in `agent-tools-executor.ts` (`tasksRepo`, `impromptuTasks`, `eventBus` on `ToolExecContext`).
  - Add concise static task guidance to `projectToolGuide` / Impromptu system prompt in `agent-turn-fallback.ts` (skip for 1–2 step answers, `set_tasks` upfront for 3+ steps, update live as work runs, never fabricate completion).

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase3-agent-task-tools.test.ts apps/desktop/tests/phase1-tools-capabilities.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 3: Live Turn Lifecycle — Dangling `in_progress` Auto-Reconcile & Mid-Run User Edits via `<turn_context>`

**Files:**
- Add: `apps/desktop/src/server/turns/turn-tasks-sync.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-fallback.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-runner.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-bootstrap.ts`
- Modify: `apps/desktop/src/server/workspace/bootstrap-pool.helper.ts`
- Test: `apps/desktop/tests/phase3-turn-tasks-lifecycle.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase3-turn-tasks-lifecycle.test.ts`)**
  - Test 1: `buildAgentMessages` keeps `messages[0].content` byte-identical with 0 tasks vs 5 tasks, placing active tasks strictly inside `<turn_context>` on the `user` message.
  - Test 2: During a multi-step agent turn, if a user edits/adds/skips a task via `TaskMutationTracker.recordUserEdit(scopeKey, summary)`, the next step injects a `<turn_context>` user delta message without mutating `messages[0]`.
  - Test 3: When a turn completes, errors, or aborts while tasks remain `in_progress`, `reconcileTurnTasksOnEnd` transitions dangling `in_progress` tasks to `pending` (or `failed` on error if requested, default `pending` on abort/finish so user can resume) and emits `TASK_LIST_UPDATED` + `task.updated`.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase3-turn-tasks-lifecycle.test.ts`
  - Expected: FAIL (`turn-tasks-sync.helper.ts` not found).

- [ ] **Step 3: Implement Task 3 cleanly**
  - In `turn-tasks-sync.helper.ts`: implement `TaskMutationTracker` (queues pending user task edits per `scopeKey`), `formatTaskTurnContext` (compact bounded summary `<= 1500` chars), `injectMidTurnTaskEdits`, and `reconcileTurnTasksOnEnd`.
  - Wire `tasksRepo` / `impromptuTasks` / `taskMutationTracker` into `AgentTurnRunner`, `buildAgentMessages` (`<turn_context>` only), `ToolExecContext`, and `finally` reconciliation in `agent-turn-runner.ts`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase3-turn-tasks-lifecycle.test.ts apps/desktop/tests/phase2-mcp-protocol-agent.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 4: Branch/Handoff/Arena/Promote Task Cloning & `agentTasks:*` IPC/Preload Contracts

**Files:**
- Add: `apps/desktop/src/ipc/agent-tasks-contracts.ts`
- Modify: `apps/desktop/src/ipc/workbench-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts`
- Add: `apps/desktop/src/server/ipc/agent-tasks-ipc-handlers.ts`
- Modify: `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts`
- Modify: `apps/desktop/src/server/ipc/import-ipc-handlers.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-bootstrap.ts`
- Modify: `apps/desktop/src/server/registry/impromptu-promote.ts`
- Test: `apps/desktop/tests/phase3-tasks-handoff-ipc.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase3-tasks-handoff-ipc.test.ts`)**
  - Test 1: `agentTasks:{list,set,create,update,reorder,delete,cloneForBranch}` work for both Project and Impromptu modes, record user edits into `TaskMutationTracker`, publish `task.updated` on `DaemonEventBus`, and never collide with background-shell `tasks:*` channels.
  - Test 2: Calling `conversation:forkNode`, `conversation:createNode` (with `parentNodeId`), `dag:hotSwapNodeModel`, `dag:forkArena`, and `impromptu:promoteToProject` clones incomplete tasks to the new node(s) as independent rows, leaving source branch tasks untouched when the child branch updates them.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase3-tasks-handoff-ipc.test.ts`
  - Expected: FAIL (`agent-tasks-contracts.ts` / `agentTasks:*` handlers not found).

- [ ] **Step 3: Implement Task 4 cleanly**
  - Create `agent-tasks-contracts.ts` & `agent-tasks-ipc-handlers.ts`, merge into `workbench-contracts.ts`, `workbench-ipc-handlers.ts`, and `ALLOWED_DESKTOP_IPC_CHANNELS` in `preload-bridge.ts`.
  - Wire `cloneIncompleteTasksForBranch` in `conversation:forkNode`, `conversation:createNode` (when `parentNodeId` set), `dag:hotSwapNodeModel`, `dag:forkArena` (per contender node), and `impromptu:promoteToProject` (`impromptu_tasks` -> `workspace_tasks` with `source_kind: 'impromptu_promote'`).

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase3-tasks-handoff-ipc.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 5: Harness UI — Pinned Collapsible Checklist Bar & Inline Transcript Milestones

**Files:**
- Add: `apps/desktop/src/ui/styles/harness-tasks.css`
- Modify: `apps/desktop/src/ui/index.html`
- Add: `apps/desktop/src/ui/components/harness-task-bar.js`
- Add: `apps/desktop/src/ui/components/harness-task-milestone.js`
- Modify: `apps/desktop/src/ui/views/node-harness.view.js`
- Modify: `apps/desktop/src/ui/components/harness-stream-renderer.js`
- Test: `apps/desktop/tests/phase3-tasks-ui-harness.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase3-tasks-ui-harness.test.ts`)**
  - Test 1: `createHarnessTaskBar` renders collapsed/expanded checklist states, progress count (`1/3 done`), status toggle (`pending`/`in_progress`/`completed`/`skipped`), inline add/edit/reorder/delete calling `agentTasks:*` IPC, and updates live on `applyTaskListUpdate`.
  - Test 2: `renderTaskMilestoneRow` & `harness-stream-renderer.js` render subtle inline `TASK_MILESTONE` rows in the transcript and forward `TASK_LIST_UPDATED` to the checklist bar.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase3-tasks-ui-harness.test.ts`
  - Expected: FAIL (`harness-task-bar.js` not found).

- [ ] **Step 3: Implement Task 5 cleanly (keep `node-harness.view.js` and `harness-stream-renderer.js` `<= 200` LOC)**
  - Build `harness-task-bar.js`, `harness-task-milestone.js`, and `harness-tasks.css` (Warm Obsidian tokens).
  - Mount `harness-task-bar` between `header.el` and `main` in `node-harness.view.js`, load initial tasks via `agentTasks:list`, and wire `TASK_LIST_UPDATED` / `TASK_MILESTONE` events in `harness-stream-renderer.js`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase3-tasks-ui-harness.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 6: Filterable Workspace Tasks Inspector Tab, Cross-Window Live Sync & Full Regression

**Files:**
- Add: `apps/desktop/src/ui/components/inspector-tasks-tab.js`
- Modify: `apps/desktop/src/ui/components/harness-side-drawer.js`
- Test: `apps/desktop/tests/phase3-tasks-workspace-drawer.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase3-tasks-workspace-drawer.test.ts`)**
  - Test 1: `buildHarnessSideDrawer` includes the `Tasks` tab with an active task count badge; `renderInspectorTasksTab` supports `This Chat` vs `All Workspace` scope toggle, status filter (`all` | `pending` | `in_progress` | `blocked` | `completed`), dependency blocker pills, and clicking a workspace task's chat badge jumps to that node (`openNodeHarness`).
  - Test 2: Live `task.updated` daemon event triggers drawer & task bar refresh.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase3-tasks-workspace-drawer.test.ts`
  - Expected: FAIL (`inspector-tasks-tab.js` not found).

- [ ] **Step 3: Implement Task 6 cleanly**
  - Implement `inspector-tasks-tab.js` and wire into `harness-side-drawer.js` + `node-harness.view.js` (daemon event subscription for `task.updated` if window event bus is present).

- [ ] **Step 4: Run full Phase 3 & monorepo verification**
  - Run: `npm run check:modularity`
  - Run: `npm test`
  - Expected: `npm run check:modularity` exits `0` (`0` files over 200 LOC, `0` forbidden SDK imports) and ALL test suites in `npm test` pass (`0` failed, `0` skipped).
