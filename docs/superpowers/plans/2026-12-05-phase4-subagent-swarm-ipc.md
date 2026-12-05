# Phase 4 (`#5`): Advanced Sub-Agent, Swarm & IPC Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Evolve Matrix's one-shot shared-tree sub-agents into a dual-mode orchestration system supporting both upgraded bidirectional sub-agents (with optional Git worktrees and lossless artifacts) and task-bound peer Swarms coordinated over a selective-routing IPC mailbox, reactive zero-token wakeup, `SwarmMergeReconciler` worktree reconciliation, budget/HardwareGuard controls, and a live Swarm Inspector UI.

**Architecture:** Persist `swarm_sessions`, `swarm_workers`, `agent_messages`, and `agent_artifacts` in workspace `.matrix/matrix.db`. Route compact structured IPC envelopes strictly to direct recipients (`@worker`, `coordinator`, `subagent:<id>`) or task channels (`task:<taskId>`) while storing full lossless outputs/diffs/reasoning in `agent_artifacts` for paginated on-demand reads. Run workers in `shared` mode (`#1` `FileLeaseGuard`) or `worktree` mode (`ChatWorktreeService` + `SwarmMergeReconciler`, pausing in `CONFLICT` with all worktrees preserved on merge conflicts), waking `WAITING` workers reactively with zero polling turns and enforcing per-swarm USD/token caps plus `WorkloadAdmissionController` concurrency throttling.

**Tech Stack:** Node.js `>= 24.0.0` native ESM TypeScript (`--experimental-strip-types`), built-in `node:sqlite` (`DatabaseSync` WAL), `@matrix/vcs-provenance` (`GitProvenanceAdapter`, `SwarmMergeReconciler`), `@matrix/hardware-guard` (`WorkloadAdmissionController`), `@matrix/security-vault` (`DlpSecretFirewall`), Vanilla ES-module JS/CSS UI (`apps/desktop/src/ui/`), zero new external npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (§3, §6.4, §7)

## Global Constraints

- Node.js `>= 24.0.0` native ESM TypeScript (`--experimental-strip-types`); zero new external npm dependencies.
- Strict `<= 200` LOC per `.ts`, `.js`, `.css`, `.html` file across `packages/`, `apps/`, `scripts/`, `tests/` (`npm run check:modularity` must pass after every task).
- Never import `@google/generative-ai` (always `@google/genai`).
- Byte-stable `messages[0]` (`system`, `cacheBreakpoint: true`) on all sub-agents and swarm workers; dynamic incoming IPC envelopes and unblocked task updates go strictly into `<turn_context>` on `user` messages.
- All outputs/artifacts returned to agents or UI must be scrubbed by `DlpSecretFirewall`.
- Worktrees must pin `.ag-memory-mcp` to the parent workspace canonical directory (`memoryWorkspaceDir`) and kill worktree-scoped child processes before `git worktree remove` (Windows `EBUSY` safety).
- UI modals/drawers must avoid `.view-stack` (`min-height: 100%`) and `.topbar-left` on list rows; use explicit `flex-direction: column` and `flex-shrink: 0` on scrollable lists.
- All `git add` / `git commit` commands run from the controller with `BypassSandbox: true`; implementer subagents do not commit.

## Review Focus

- **Selective-routing isolation:** Sending a message to `@backend` or `task:<id>` must never leak into an unrelated `@frontend` worker's inbox or context; verified in Task 2 tests.
- **Peer ping-pong loop (`maxPeerRounds`):** Two peer workers exchanging more than `maxPeerRounds` (default 5) messages on the same task must trigger the circuit breaker, block further peer delivery, and escalate a `blocker` envelope to `coordinator`; verified in Task 2 tests.
- **Worktree merge conflict preservation:** When two parallel worktree workers edit overlapping lines of the same file, `SwarmMergeReconciler` must transition the swarm to `CONFLICT`, leave BOTH worker worktrees intact on disk, and record `mergeReport` with conflict paths and involved worker IDs; verified in Task 3 tests.
- **Zero-token `WAITING` wakeup & budget cutoff:** A worker blocked on an incomplete `#4` `blockedBy` task must remain in `WAITING` with 0 LLM steps until the blocker completes, and a swarm exceeding `budgetUsd` or `budgetTokens` must halt remaining workers cleanly without launching new LLM steps; verified in Task 4 tests.
- **Impromptu mode isolation & non-git worktree fallback:** Calling swarm tools in `impromptu` mode must be rejected, and requesting `isolation: 'worktree'` in a non-git directory must fail fast with a clear error rather than leaving partial DB rows or orphaned directories; verified in Task 3 & Task 6 tests.

---

### Task 1: Swarm SQLite Schema & Repository (`@matrix/storage`)

**Files:**
- Create: `packages/storage/src/swarm-ddl.ts`
- Create: `packages/storage/src/repositories/swarm-types.ts`
- Create: `packages/storage/src/repositories/swarm.repo.ts`
- Modify: `packages/storage/src/schema-ddl.ts:1-107`
- Modify: `packages/storage/src/index.ts:1-69`
- Test: `packages/storage/tests/swarm.repo.test.ts`

**Interfaces:**
- Consumes: `MatrixDatabase` from `packages/storage/src/connection.ts`
- Produces:
  - `SWARM_DDL: string` in `packages/storage/src/swarm-ddl.ts`
  - Types in `packages/storage/src/repositories/swarm-types.ts`: `SwarmStatus` (`'RUNNING' | 'CONFLICT' | 'COMPLETED' | 'FAILED' | 'ABORTED'`), `SwarmWorkerStatus` (`'QUEUED' | 'RUNNING' | 'WAITING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'ABORTED'`), `SwarmIsolationMode` (`'shared' | 'worktree'`), `AgentMessageKind` (`'contract' | 'question' | 'blocker' | 'handoff' | 'status'`), `AgentArtifactKind` (`'output' | 'diff' | 'reasoning' | 'tool_log' | 'contract' | 'merge_report'`), `SwarmSessionRecord`, `SwarmWorkerRecord`, `AgentMessageRecord`, `AgentArtifactRecord`, `CreateSwarmSessionInput`, `CreateSwarmWorkerInput`, `CreateAgentMessageInput`, `CreateAgentArtifactInput`
  - `SwarmRepository` in `packages/storage/src/repositories/swarm.repo.ts`:
    - `createSession(input: CreateSwarmSessionInput): SwarmSessionRecord`
    - `getSession(swarmId: string): SwarmSessionRecord | null`
    - `listSessions(projectId: string, parentNodeId?: string): SwarmSessionRecord[]`
    - `updateSession(swarmId: string, patch: Partial<Pick<SwarmSessionRecord, 'status' | 'spentUsd' | 'spentTokens' | 'contractLockJson' | 'mergeReportJson' | 'completedAt'>>): SwarmSessionRecord`
    - `addSpend(swarmId: string, deltaUsd: number, deltaTokens: number): SwarmSessionRecord`
    - `createWorker(input: CreateSwarmWorkerInput): SwarmWorkerRecord`
    - `getWorker(workerId: string): SwarmWorkerRecord | null`
    - `listWorkers(swarmId: string): SwarmWorkerRecord[]`
    - `updateWorker(workerId: string, patch: Partial<Pick<SwarmWorkerRecord, 'status' | 'taskId' | 'worktreePath' | 'vcsBranch' | 'baseRevisionId' | 'editedFiles' | 'totalTokens' | 'costUsd' | 'outputArtifactId' | 'error' | 'completedAt'>>): SwarmWorkerRecord`
    - `appendMessage(input: CreateAgentMessageInput): AgentMessageRecord`
    - `listMessages(filter: { projectId: string; swarmId?: string; toTarget?: string; taskId?: string; limit?: number }): AgentMessageRecord[]`
    - `countPeerRounds(swarmId: string, taskId: string | null, agentA: string, agentB: string): number`
    - `markMessageDelivered(messageId: string, recipientId: string): void`
    - `saveArtifact(input: CreateAgentArtifactInput): AgentArtifactRecord`
    - `getArtifact(artifactId: string): AgentArtifactRecord | null`
    - `listArtifacts(filter: { projectId: string; swarmId?: string; ownerAgentId?: string; kind?: AgentArtifactKind }): Array<Omit<AgentArtifactRecord, 'content'>>`

- [ ] **Step 1: Write the failing test in `packages/storage/tests/swarm.repo.test.ts`**

Write tests using `node:test` and `node:assert/strict` with in-memory `MatrixDatabase(':memory:')` + `applyMigrations(db)` verifying:
1. `createSession`, `getSession`, `listSessions`, `addSpend`, `updateSession` persist and update `spentUsd`, `spentTokens`, `status`, and `mergeReportJson`.
2. `createWorker`, `listWorkers`, `updateWorker` persist worker `name`, `role`, `status`, `isolationMode`, `worktreePath`, `editedFiles`, and `outputArtifactId`.
3. `appendMessage`, `listMessages` (filtered by `swarmId`, `toTarget`, `taskId`), `markMessageDelivered`, and `countPeerRounds` accurately count peer exchanges on a task.
4. `saveArtifact` computes `byteLength` and `sha256` digest, `getArtifact` returns full lossless content, and `listArtifacts` returns metadata without content.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test packages/storage/tests/swarm.repo.test.ts`
Expected: FAIL (module not found / `SwarmRepository` undefined).

- [ ] **Step 3: Implement `swarm-ddl.ts`, `swarm-types.ts`, `swarm.repo.ts`, and wire into `schema-ddl.ts` & `index.ts`**

- `swarm-ddl.ts`: Idempotent `CREATE TABLE IF NOT EXISTS` for `swarm_sessions`, `swarm_workers` (FK to `swarm_sessions(id) ON DELETE CASCADE`), `agent_messages`, and `agent_artifacts`, plus indexes on `(project_id, parent_node_id)`, `(swarm_id, name)`, `(swarm_id, to_target, created_at)`, and `(project_id, owner_agent_id)`.
- `swarm.repo.ts`: Use `node:crypto` `randomUUID` and `createHash('sha256')`, JSON serialization for array columns (`edited_files_json`, `artifact_ids_json`, `file_paths_json`, `delivered_to_json`), and `db.transaction(...)` for atomic updates. Keep every file `<= 200` LOC.
- `schema-ddl.ts`: Execute `SWARM_DDL` inside `applyMigrations(db)` right after `TASKS_DDL`.
- `index.ts`: Export `SwarmRepository` and all types from `swarm-types.ts`.

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test packages/storage/tests/swarm.repo.test.ts`
Run: `npm run check:modularity`
Expected: PASS (all tests green, 0 modularity violations).

---

### Task 2: Selective-Routing IPC Mailbox & Lossless Artifact Service

**Files:**
- Create: `apps/desktop/src/server/swarm/swarm-artifact-store.ts`
- Create: `apps/desktop/src/server/swarm/swarm-ipc-mailbox.ts`
- Test: `apps/desktop/tests/swarm-ipc-mailbox.test.ts`

**Interfaces:**
- Consumes:
  - `SwarmRepository`, `WorkspaceTasksRepository` from `packages/storage/src/index.ts`
  - `DlpSecretFirewall` from `packages/security-vault/src/index.ts`
  - `DaemonEventBus` from `apps/desktop/src/server/daemon/daemon-event-bus.ts`
- Produces:
  - `SwarmArtifactStore` in `apps/desktop/src/server/swarm/swarm-artifact-store.ts`:
    - `save(input: { projectId: string; swarmId?: string | null; ownerAgentId: string; kind: AgentArtifactKind; title: string; content: string }): AgentArtifactRecord`
    - `readSlice(artifactId: string, opts?: { offset?: number; limit?: number }): { ok: boolean; artifactId: string; kind: AgentArtifactKind; title: string; totalChars: number; offset: number; nextOffset: number | null; content: string; sha256: string }`
    - `readLatestAgentOutput(projectId: string, ownerAgentId: string, opts?: { offset?: number; limit?: number }): ReturnType<SwarmArtifactStore['readSlice']>`
  - `SwarmIpcEnvelope` (`{ id: string; swarmId: string | null; fromAgentId: string; fromName: string; toTarget: string; taskId: string | null; kind: AgentMessageKind; summary: string; artifactIds: string[]; filePaths: string[]; roundNumber: number; createdAt: string }`)
  - `SwarmIpcMailbox` in `apps/desktop/src/server/swarm/swarm-ipc-mailbox.ts`:
    - `registerRecipient(recipientKey: string, onDeliver: (env: SwarmIpcEnvelope) => void): () => void`
    - `send(input: { projectId: string; workspaceId?: string; swarmId?: string | null; fromAgentId: string; fromName: string; to: string; taskId?: string | null; kind: AgentMessageKind; summary: string; artifactIds?: string[]; filePaths?: string[]; maxPeerRounds?: number }): { ok: boolean; escalated?: boolean; message: SwarmIpcEnvelope; deliveredTo: string[]; escalationMessage?: SwarmIpcEnvelope }`
    - `getInbox(recipientKey: string, swarmId?: string): SwarmIpcEnvelope[]`
    - `drainInbox(recipientKey: string): SwarmIpcEnvelope[]`
    - `listSwarmFeed(projectId: string, swarmId: string, limit?: number): SwarmIpcEnvelope[]`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/swarm-ipc-mailbox.test.ts`**

Write tests verifying:
1. **Selective direct routing:** `send({ to: '@backend', ... })` delivers ONLY to `@backend`'s listener/inbox and NEVER to `@frontend`.
2. **Task-channel selective routing:** `send({ to: 'task:t-1', taskId: 't-1', ... })` resolves workers assigned to `t-1` (`ownerId`) and workers owning tasks `blockedBy` `t-1` via `WorkspaceTasksRepository`, delivering ONLY to those recipients and not to an unrelated worker on `t-99`.
3. **Envelope capping & DLP scrubbing:** `summary` is capped at `<= 600` chars and scrubbed through `DlpSecretFirewall`; `artifactIds` & `filePaths` are preserved intact.
4. **Circuit breaker (`maxPeerRounds`):** Sending `6` alternating peer messages between `@backend` and `@frontend` on `task:t-1` with `maxPeerRounds: 5` delivers rounds 1–5 normally and on round 6 returns `{ ok: false, escalated: true }`, blocks delivery to the peer, persists & delivers a `blocker` escalation message to `coordinator`, and publishes `swarm.escalated` on `DaemonEventBus`.
5. **Lossless artifact slicing:** `SwarmArtifactStore.save` stores a 12,000-char payload losslessly; `readSlice(id, { offset: 0, limit: 4000 })` and subsequent `offset: nextOffset` reconstruct the exact original string (DLP-scrubbed) with matching `totalChars` and `sha256`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-ipc-mailbox.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `swarm-artifact-store.ts` and `swarm-ipc-mailbox.ts`**

- `swarm-artifact-store.ts`: Scrub `content` via `DlpSecretFirewall` on read/write; default `limit = 4000` (clamped `1..16000`), `offset >= 0`; compute `nextOffset = offset + slice.length < totalChars ? offset + slice.length : null`.
- `swarm-ipc-mailbox.ts`: Resolve targets:
  - `@<name>` -> matching worker in `swarmRepo.listWorkers(swarmId)` (or direct `recipientKey` if standalone).
  - `coordinator` -> `'coordinator'` (and `swarm:<swarmId>:coordinator`).
  - `subagent:<id>` -> `'subagent:<id>'`.
  - `task:<taskId>` -> query `tasksRepo.listTasks({ projectId })` to find the task's `ownerId` and any tasks whose `blockedBy` includes `taskId`, map their `ownerId`s (excluding `fromAgentId`), and deliver exclusively to those recipients.
  - Peer round check: when `swarmId` is set, sender is not `coordinator`, and target is a peer worker (`@name` or `task:<id>`), compute `roundNumber = swarmRepo.countPeerRounds(...) + 1`; if `roundNumber > maxPeerRounds` (default 5), persist a `blocker` message to `coordinator`, publish `swarm.escalated`, and return `{ ok: false, escalated: true, ... }`.
  - Publish `swarm.message` on `DaemonEventBus` for every persisted message.

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-ipc-mailbox.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 3: Swarm Worktree Coordinator & `SwarmMergeReconciler` Wiring

**Files:**
- Create: `apps/desktop/src/server/swarm/swarm-worktree-coordinator.ts`
- Test: `apps/desktop/tests/swarm-worktree-coordinator.test.ts`

**Interfaces:**
- Consumes:
  - `ChatWorktreeService` from `apps/desktop/src/server/workspace/chat-worktree-service.ts`
  - `SwarmMergeReconciler`, `GitProvenanceAdapter` from `packages/vcs-provenance/src/index.ts`
  - `ProvenanceRepository` from `packages/storage/src/index.ts`
- Produces:
  - `SwarmWorkerWorktree` (`{ workerId: string; workerName: string; rootWorkspaceDir: string; worktreePath: string; branch: string; baseRevisionId?: string; memoryWorkspaceDir: string }`)
  - `SwarmReconcileResult` (`{ status: 'MERGED' | 'CONFLICT'; report: TrialMergeReport; appliedFiles: string[]; conflictFiles: string[]; preservedWorktrees: SwarmWorkerWorktree[] }`)
  - `SwarmWorktreeCoordinator` in `apps/desktop/src/server/swarm/swarm-worktree-coordinator.ts`:
    - `provisionWorkerWorktree(params: { workspaceDir: string; swarmId: string; workerId: string; workerName: string }): Promise<SwarmWorkerWorktree>`
    - `reconcileAndApply(params: { workspaceDir: string; projectId: string; swarmId: string; workers: SwarmWorkerWorktree[]; contractLockFiles?: string[]; provRepo?: ProvenanceRepository; stopScopedProcesses?: (worktreePath: string) => Promise<void> | void }): Promise<SwarmReconcileResult>`
    - `cleanupWorktrees(params: { workspaceDir: string; workers: SwarmWorkerWorktree[]; stopScopedProcesses?: (worktreePath: string) => Promise<void> | void }): Promise<{ removedCount: number }>`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/swarm-worktree-coordinator.test.ts`**

Using a real temporary Git repository (`mkdtempSync` + `git init` + initial commit), write tests verifying:
1. **Non-git fail-fast:** `provisionWorkerWorktree` on a non-git directory throws a clear error (`not a Git repository`) without creating stray folders.
2. **Parent memory pinning:** Provisioned `SwarmWorkerWorktree` has `worktreePath !== workspaceDir` and `memoryWorkspaceDir === workspaceDir`.
3. **Clean parallel merge:** Worker A edits lines 1–2 of `shared.ts` (and adds `a.ts`); Worker B edits lines 10–12 of `shared.ts` (and adds `b.ts`). `reconcileAndApply` runs `SwarmMergeReconciler.performTrialMerge`, returns `{ status: 'MERGED' }`, writes merged `shared.ts`, `a.ts`, and `b.ts` to root workspace, records provenance spans if `provRepo` provided, invokes `stopScopedProcesses` before removal, and removes both worker worktrees.
4. **Conflict preservation:** Worker A and Worker B both modify line 1 of `shared.ts` differently. `reconcileAndApply` returns `{ status: 'CONFLICT', conflictFiles: ['shared.ts'], preservedWorktrees: [workerA, workerB] }` and leaves BOTH worktree directories intact on disk without corrupting root `shared.ts`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-worktree-coordinator.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `swarm-worktree-coordinator.ts`**

- Reuse `GitProvenanceAdapter.detect` / `createIsolatedWorkspace` and `ChatWorktreeService.removeWorktree` (always calling `stopScopedProcesses(worktreePath)` prior to removal for Windows `EBUSY` safety).
- In `reconcileAndApply`:
  - Determine `baseFiles` from `git show <baseRevisionId>:<relPath>` (or root file at base) for all modified/untracked files across `workers`.
  - Read each worker's modified/untracked files into `TrialMergeBranchInput[]` (`nodeId: worker.workerId`).
  - If `contractLockFiles?.length`, build `SwarmContractLock` from `baseFiles`.
  - Run `new SwarmMergeReconciler().performTrialMerge({ scopeId: swarmId, baseFiles, branches, contractLock })`.
  - If `!report.clean`: return `{ status: 'CONFLICT', report, appliedFiles: [], conflictFiles: report.conflicts.map(c => c.filePath), preservedWorktrees: workers }` immediately without touching root or deleting worktrees.
  - If `report.clean`: write each changed file from `report.mergedFiles` into `workspaceDir`, record provenance spans (best-effort via `provRepo` when provided), then call `cleanupWorktrees(...)`.

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-worktree-coordinator.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 4: Swarm Orchestrator — Reactive Wakeup, Budgets & HardwareGuard

**Files:**
- Create: `apps/desktop/src/server/swarm/swarm-admission.helper.ts`
- Create: `apps/desktop/src/server/swarm/swarm-worker-runner.ts`
- Create: `apps/desktop/src/server/swarm/swarm-orchestrator.ts`
- Test: `apps/desktop/tests/swarm-orchestrator.test.ts`

**Interfaces:**
- Consumes:
  - `SwarmRepository`, `WorkspaceTasksRepository` from `packages/storage/src/index.ts`
  - `WorkloadAdmissionController` from `packages/hardware-guard/src/index.ts`
  - `SwarmArtifactStore`, `SwarmIpcMailbox`, `SwarmWorktreeCoordinator` from Tasks 2–3
  - `runSubAgentDelegation`, `SubAgentDelegationParams` from `apps/desktop/src/server/subagents/subagent-runner.ts`
  - `DaemonEventBus` from `apps/desktop/src/server/daemon/daemon-event-bus.ts`
- Produces:
  - `SwarmAdmissionGuard` in `apps/desktop/src/server/swarm/swarm-admission.helper.ts`:
    - `checkBudget(session: SwarmSessionRecord): { ok: boolean; reason?: string }`
    - `canDispatchWorker(opts: { activeWorkers: number; maxConcurrentWorkers: number; isLocalModel: boolean; modelId: string; hardwareSnapshot?: HardwareSnapshot }): { allowed: boolean; reason: string }`
  - `SwarmWorkerRunner` in `apps/desktop/src/server/swarm/swarm-worker-runner.ts`:
    - `runWorkerLoop(params: SwarmWorkerRunParams): Promise<void>` (supports zero-cost `WAITING` promise woken reactively by `wake()`, `pause()`, `resume()`, `cancel()`, byte-stable `messages[0]`, `<turn_context>` IPC/task delta injection, and lossless artifact saving)
  - `SwarmOrchestrator` in `apps/desktop/src/server/swarm/swarm-orchestrator.ts`:
    - `spawnSwarm(input: SpawnSwarmInput): Promise<SwarmSnapshot>`
    - `getSwarm(swarmId: string): SwarmSnapshot | null`
    - `listSwarms(parentNodeId?: string): SwarmSnapshot[]`
    - `sendHumanMessage(swarmId: string, workerNameOrId: string, text: string): Promise<{ ok: boolean; wokeWorker: boolean }>`
    - `pauseWorker(swarmId: string, workerId: string): { ok: boolean }`
    - `resumeWorker(swarmId: string, workerId: string): { ok: boolean }`
    - `cancelWorker(swarmId: string, workerId: string): Promise<{ ok: boolean }>`
    - `revertWorker(swarmId: string, workerId: string): Promise<{ ok: boolean; restoredFiles: string[] }>`
    - `cancelSwarm(swarmId: string): Promise<{ ok: boolean }>`
    - `resolveConflict(swarmId: string, input: { strategy: 'manual' | 'agent'; instructions?: string }): Promise<SwarmSnapshot>`
    - `dispose(): void`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/swarm-orchestrator.test.ts`**

With a mock `resolveAdapter` (deterministic fake LLM stream) and in-memory SQLite + `DaemonEventBus`, write tests verifying:
1. **Reactive zero-token `WAITING` wakeup on `#4` task dependency:** Spawn a 2-worker swarm where Worker B's task `t-2` is `blockedBy: ['t-1']` (owned by Worker A). Verify Worker B enters `WAITING` with `0` LLM calls until Worker A marks `t-1` `completed`, at which point Worker B wakes reactively and completes `t-2`.
2. **Reactive wakeup on IPC message & human message:** A worker that yields waiting for a reply enters `WAITING` (0 polling turns) and wakes immediately when `sendHumanMessage` or a peer IPC message arrives, receiving the message inside `<turn_context>` while `messages[0]` remains byte-identical.
3. **Budget cap enforcement (`budgetUsd` / `budgetTokens`):** A swarm with `budgetTokens: 100` halts cleanly once spend crosses 100 tokens, marking remaining queued/waiting workers `ABORTED` and session `FAILED`/`ABORTED` with budget reason.
4. **HardwareGuard concurrency throttle:** When `WorkloadAdmissionController` returns `QUEUE` (e.g., RAM 96%) or `activeWorkers >= maxConcurrentWorkers`, excess workers stay `QUEUED` and dispatch only when slots free up / host pressure drops.
5. **Single-worker Pause / Resume / Cancel and `CONFLICT` resolution:** Verify `pauseWorker` -> `resumeWorker` transitions, `cancelWorker` aborts only that worker, and `resolveConflict({ strategy: 'manual' })` cleans up preserved worktrees and transitions session to `COMPLETED`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-orchestrator.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `swarm-admission.helper.ts`, `swarm-worker-runner.ts`, and `swarm-orchestrator.ts`**

- Keep each file `<= 200` LOC.
- `swarm-worker-runner.ts`: Maintain a `waitResolver: (() => void) | null` per worker so `WAITING` consumes zero CPU/tokens; `wake()` resolves the pending wait immediately. Record full lossless output + reasoning + tool log into `SwarmArtifactStore` and update `swarmRepo.updateWorker(..., { outputArtifactId })`.
- `swarm-orchestrator.ts`: Subscribe to `DaemonEventBus` (`task.updated`) to reactively wake any `WAITING` worker whose `taskId` now has `isReady === true` in `WorkspaceTasksRepository`. When all workers reach terminal states in `worktree` mode, invoke `SwarmWorktreeCoordinator.reconcileAndApply` and transition session to `COMPLETED` or `CONFLICT`, publishing `swarm.updated` / `swarm.conflict` / `swarm.completed` on `DaemonEventBus`.

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-orchestrator.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 5: Upgrade SubAgentManager for Bidirectional IPC, Optional Worktree & Lossless Artifacts

**Files:**
- Modify: `apps/desktop/src/server/subagents/subagent-manager.ts:1-197`
- Modify: `apps/desktop/src/server/subagents/subagent-context.helper.ts:1-127`
- Modify: `apps/desktop/src/server/subagents/turn-subagent-wiring.helper.ts:1-85`
- Modify: `apps/desktop/src/ipc/rules-subagent-contracts.ts:59-82`
- Test: `apps/desktop/tests/subagent-ipc-worktree.test.ts`

**Interfaces:**
- Consumes: `SwarmArtifactStore`, `SwarmIpcMailbox`, `SwarmWorktreeCoordinator` from Tasks 2–3
- Produces:
  - Extended `SubAgentSpawnParams`: optional `isolation?: 'shared' | 'worktree'`, `artifactStore?: SwarmArtifactStore`, `mailbox?: SwarmIpcMailbox`, `worktreeCoordinator?: SwarmWorktreeCoordinator`
  - Extended `SubAgentRunView`: optional `isolation?: 'shared' | 'worktree'`, `worktreePath?: string`, `outputArtifactId?: string`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/subagent-ipc-worktree.test.ts`**

Write tests verifying:
1. Spawning a lightweight sub-agent persists its full lossless output into `SwarmArtifactStore` and returns `outputArtifactId` on the run & compact tool output.
2. Bidirectional IPC: a running sub-agent registered in `SwarmIpcMailbox` (`subagent:<id>`) receives live messages sent via `mailbox.send({ to: 'subagent:<id>', ... })` into its `pendingUserInputs` and can send structured IPC messages back to `coordinator`.
3. Spawning a sub-agent with `isolation: 'worktree'` in a Git repo runs its file edits inside an isolated worktree (with `memoryWorkspaceDir` pinned to parent workspace) and merges/cleans up cleanly on completion (or preserves worktree on conflict).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/subagent-ipc-worktree.test.ts`
Expected: FAIL.

- [ ] **Step 3: Update `subagent-manager.ts`, `subagent-context.helper.ts`, `turn-subagent-wiring.helper.ts`, and `rules-subagent-contracts.ts`**

- Keep every modified file `<= 200` LOC (extract a tiny helper `subagent-worktree.helper.ts` if needed to stay well under 200 LOC).
- Preserve all existing `SubAgentManager` tests and behavior when `isolation` is omitted (defaults to `'shared'`).

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/subagent-ipc-worktree.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 6: Agent Swarm & IPC Tools + WorkspaceRuntime Wiring

**Files:**
- Create: `apps/desktop/src/server/turns/agent-tools-swarm.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-schemas.helper.ts:149-166`
- Modify: `apps/desktop/src/server/turns/agent-tools-defs.ts:39-53`
- Modify: `apps/desktop/src/server/turns/agent-tools-executor.ts:52-186`
- Modify: `apps/desktop/src/server/workspace/workspace-runtime.ts:1-197`
- Test: `apps/desktop/tests/agent-tools-swarm.test.ts`

**Interfaces:**
- Consumes: `SwarmOrchestrator`, `SwarmIpcMailbox`, `SwarmArtifactStore` from Tasks 2 & 4
- Produces:
  - `SWARM_COORDINATOR_TOOLS: NormalizedToolDefinition[]` (`spawn_swarm`, `check_swarm`, `cancel_swarm`, `send_agent_message`, `read_artifact`, `read_agent_output`, `resolve_swarm_conflict`)
  - `SWARM_WORKER_TOOLS: NormalizedToolDefinition[]` (`send_agent_message`, `read_artifact`, `read_agent_output`, `wait_for_message`)
  - `isSwarmTool(name: string): boolean`
  - `executeSwarmTool(ctx: ToolExecContext, call: NormalizedToolCall): Promise<string>`
  - `WorkspaceRuntime.swarmRepo`, `WorkspaceRuntime.swarmArtifactStore`, `WorkspaceRuntime.swarmMailbox`, `WorkspaceRuntime.swarmOrchestrator`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/agent-tools-swarm.test.ts`**

Write tests verifying:
1. All swarm tools are present in `PROJECT_TOOLS` and absent from `IMPROMPTU_TOOLS`; calling any swarm tool in `impromptu` mode throws a clear denial error.
2. `executeAgentTool` dispatches `spawn_swarm`, `check_swarm`, `send_agent_message`, `read_artifact`, `read_agent_output`, `resolve_swarm_conflict`, and `cancel_swarm` with DLP scrubbing on outputs.
3. `WorkspaceRuntime` initializes `swarmRepo`, `swarmArtifactStore`, `swarmMailbox`, and `swarmOrchestrator` on workspace open and disposes them cleanly on `close()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/agent-tools-swarm.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `agent-tools-swarm.helper.ts` and wire into defs, executor, and `WorkspaceRuntime`**

- Add `isolation: { type: 'string', enum: ['shared', 'worktree'], ... }` to `spawn_subagent` in `agent-tools-schemas.helper.ts`.
- Keep `workspace-runtime.ts` and `agent-tools-executor.ts` strictly `<= 200` LOC (extract helper if approaching 195 lines).

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/agent-tools-swarm.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 7: Swarm IPC Contracts, Server Handlers, Preload Bridge & Real-Time Events

**Files:**
- Create: `apps/desktop/src/ipc/swarm-contracts.ts`
- Create: `apps/desktop/src/server/ipc/swarm-ipc-handlers.ts`
- Modify: `apps/desktop/src/ipc/ipc-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts:20-48`
- Modify: `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts`
- Test: `apps/desktop/tests/swarm-ipc-handlers.test.ts`

**Interfaces:**
- Consumes: `SwarmOrchestrator`, `SwarmArtifactStore`, `WorkspaceRuntime`, `DaemonEventBus`
- Produces:
  - `SwarmIpcChannelMap` in `apps/desktop/src/ipc/swarm-contracts.ts`:
    - `swarm:list`, `swarm:get`, `swarm:spawn`, `swarm:cancel`, `swarm:sendMessage`, `swarm:pauseWorker`, `swarm:resumeWorker`, `swarm:cancelWorker`, `swarm:revertWorker`, `swarm:getArtifact`, `swarm:resolveConflict`
  - `createSwarmIpcHandlers(deps)` in `apps/desktop/src/server/ipc/swarm-ipc-handlers.ts`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/swarm-ipc-handlers.test.ts`**

Write tests verifying:
1. All 11 `swarm:*` channels are present in `ALLOWED_DESKTOP_IPC_CHANNELS`.
2. `createSwarmIpcHandlers` resolves explicit `workspaceId`, invokes `swarmOrchestrator` / `swarmArtifactStore`, and returns typed responses for `swarm:list`, `swarm:get`, `swarm:sendMessage`, `swarm:pauseWorker`, `swarm:resumeWorker`, `swarm:cancelWorker`, `swarm:revertWorker`, `swarm:getArtifact`, `swarm:resolveConflict`, and `swarm:cancel`.
3. `swarm.*` events published on `DaemonEventBus` are forwarded to SSE/renderer subscribers.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-ipc-handlers.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `swarm-contracts.ts`, `swarm-ipc-handlers.ts`, and wire into `ipc-contracts.ts`, `preload-bridge.ts`, and `workbench-ipc-handlers.ts`**

- Enforce explicit `workspaceId` scoping via the same workspace resolver used by `agentTasks:*` handlers.
- Keep all modified files `<= 200` LOC.

- [ ] **Step 4: Run tests and modularity check**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-ipc-handlers.test.ts`
Run: `npm run check:modularity`
Expected: PASS.

---

### Task 8: Live Swarm Inspector UI & End-to-End Verification

**Files:**
- Create: `apps/desktop/src/ui/components/inspector-swarm-panel.js`
- Create: `apps/desktop/src/ui/components/swarm-artifact-modal.js`
- Create: `apps/desktop/src/ui/styles/swarm-inspector.css`
- Modify: `apps/desktop/src/ui/components/harness-inspector-tabs.js:32-96`
- Modify: `apps/desktop/src/ui/components/harness-side-drawer.js:104-174`
- Modify: `apps/desktop/src/ui/index.html`
- Test: `apps/desktop/tests/swarm-inspector-ui.test.ts`

**Interfaces:**
- Consumes: `swarm:*` IPC channels from Task 7 and live `swarm.*` SSE events
- Produces:
  - `renderInspectorSwarmSection(host, { node, ctx, onRefresh })` in `inspector-swarm-panel.js`
  - `openSwarmArtifactModal({ ctx, artifactId, title })` in `swarm-artifact-modal.js`

- [ ] **Step 1: Write the failing test in `apps/desktop/tests/swarm-inspector-ui.test.ts`**

Write tests (using lightweight DOM stub or pure state/render helpers) verifying:
1. `inspector-swarm-panel.js` formats swarm status badges (`RUNNING`, `WAITING`, `PAUSED`, `CONFLICT`, `COMPLETED`), budget utilization meter, worker controls (Pause/Resume/Cancel/Revert), IPC feed entries, direct human-to-worker message submission (`swarm:sendMessage`), and `CONFLICT` banner actions (`swarm:resolveConflict` with `'agent'` or `'manual'`).
2. `swarm-artifact-modal.js` paginates lossless artifact slices via `swarm:getArtifact` (`offset` / `nextOffset`) and appends slices without truncation.
3. `harness-side-drawer.js` updates the `Agents` tab badge and refreshes live on `swarm.*` SSE events without polling delay.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --test apps/desktop/tests/swarm-inspector-ui.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `inspector-swarm-panel.js`, `swarm-artifact-modal.js`, `swarm-inspector.css`, and wire into `harness-inspector-tabs.js`, `harness-side-drawer.js`, and `index.html`**

- Follow Matrix's bounded-container CSS invariant (explicit `flex-direction: column` and `flex-shrink: 0` on list rows; no `.view-stack` / `.topbar-left` inside drawers/modals).
- Keep every file `<= 200` LOC.

- [ ] **Step 4: Run full verification suite**

Run: `npm run check:modularity`
Run: `npm test`
Expected: PASS (0 modularity violations, 100% of unit & integration tests green).
