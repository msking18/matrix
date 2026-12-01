# Phase 1: Persistent Daemon, Multi-Project Runtime Pool & Multi-Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Matrix's single-workspace, unauthenticated desktop-bound server with a persistent, Bearer-authenticated local daemon managing a pooled multi-workspace runtime (`WorkspaceRuntimePool`), an internal `DaemonEventBus`, per-node queue/steer and file-lease collision guards, opt-in per-chat Git worktrees, and a hybrid multi-window / multi-chat UI.

**Architecture:** A single loopback daemon (`127.0.0.1:4173`, discoverable via ACL-hardened `daemon.json`) owns `GlobalRegistryService`, `WorkspaceRuntimePool` (`Map<workspaceId, WorkspaceRuntime>`), `DaemonEventBus`, `ToolApprovalBroker`, and a workspace-aware `AgentTurnRunner`. Electron windows (`Set<BrowserWindow>`) and `matrix` CLI attach as peer clients authenticated via `sessionToken` (delivered via Electron `preload` / `HttpOnly` cookie, never URLs), while `ControlPlaneServer` stays instantiable in-process with an injectable test token for fast tests.

**Tech Stack:** Node.js `>= 24.0.0` native ESM TypeScript (`--experimental-strip-types`), built-in `node:sqlite` (`DatabaseSync` WAL), `node:http` (REST + SSE), Electron 45 (`BrowserWindow`, `Tray`, `contextBridge`), Vanilla ES-module JS/CSS UI, `@matrix/vcs-provenance` (`GitProvenanceAdapter`).

**Spec:** `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (Approved — Sections 3, 4, 5, 6.1, 7)

## Global Constraints
- Node.js `>= 24.0.0` native TypeScript execution (`--experimental-strip-types`); zero new external npm dependencies added in Phase 1.
- Strict modularity gate (`npm run check:modularity`): every `.ts`, `.js`, `.css`, and `.html` file across `packages/`, `apps/`, `scripts/`, and `tests/` MUST remain `<= 200` lines.
- Loopback-only binding (`127.0.0.1` / `localhost`); `sessionToken` MUST never appear in URLs, query strings, logs, or `/api/health`.
- Electron `BrowserWindow` MUST keep `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict CSP.
- Preserve byte-stable `messages[0]` (`system`, `cacheBreakpoint: true`) and all existing unit/E2E tests (`npm test`).
- Never use `@google/generative-ai`; preserve `@google/genai`.

## Review Focus
1. **Stale `daemon.json` after hard crash:** When a dead PID (or unreachable port) is left in `daemon.json`, startup must detect it, replace `daemon.json` with a fresh `sessionToken`, and boot cleanly without hanging. *(Pinned in Task 1 & Task 7)*
2. **Unauthenticated loopback call with `Origin: undefined`:** Local curl/script requests without a valid Bearer token or session cookie must receive HTTP `401` on `/api/ipc`, `/api/turns/*`, `/api/nodes/*`, `/api/events`, `/api/attachments`, and `/api/provenance/*`, while `GET /api/health` returns minimal liveness without secrets. *(Pinned in Task 6)*
3. **Idle eviction while work is active:** `WorkspaceRuntimePool.evictIdle()` must refuse to evict an unattached workspace while any turn, sub-agent, or background shell task is running, and evict cleanly once idle past TTL. *(Pinned in Task 3)*
4. **Cross-window concurrent approval resolution:** When two Electron windows click Approve/Deny simultaneously on the same `approvalId`, only the first call resolves the turn; the second returns `{ resolved: false }` cleanly and `approval.resolved` broadcasts to dismiss all windows. *(Pinned in Task 2)*
5. **Non-git worktree fork & Windows `EBUSY` cleanup:** Forking a chat to a worktree in a non-git workspace returns a structured error without modifying files; removing a worktree terminates worktree-scoped child processes before `git worktree remove --force`. *(Pinned in Task 5)*

---

## File Map (All Files Strictly `<= 200` LOC)

**Created:**
- `apps/desktop/src/server/daemon/daemon-lock.ts` — `daemon.json` lockfile read/write/remove, POSIX `0600` & Windows `icacls` user-SID ACLs, PID liveness probe.
- `apps/desktop/src/server/daemon/daemon-event-bus.ts` — Unified `MatrixEvent` envelope, topic-prefix pub/sub, bounded ring replay.
- `apps/desktop/src/server/daemon/matrix-daemon.ts` — Persistent daemon bootstrap, `ensureDaemonRunning()`, keep-alive lease evaluation, graceful shutdown.
- `apps/desktop/src/server/workspace/workspace-runtime-pool.ts` — `Map<workspaceId, PoolEntry>` runtime pool, client refcounting, idle TTL eviction.
- `apps/desktop/src/server/turns/run-queue.helper.ts` — Per-`(workspaceId, nodeId)` active-run guard, queued turn FIFO, live steer message buffer.
- `apps/desktop/src/server/turns/file-lease-guard.ts` — Shared-tree file-write lease tracker (`workspaceId -> path -> runId`), pre-edit & post-shell diff collision checks.
- `apps/desktop/src/server/workspace/chat-worktree-service.ts` — Opt-in per-chat Git worktree create/diff/merge/remove, dirty-patch migration, parent `.ag-memory-mcp` binding, pre-removal child cleanup.
- `apps/desktop/src/server/http/daemon-auth.helper.ts` — Bearer token & `HttpOnly; SameSite=Strict` cookie middleware + timing-safe comparison.
- `apps/desktop/src/server/http/sse-events-route.ts` — `GET /api/events` SSE handler streaming `DaemonEventBus` topics with heartbeat.
- `apps/desktop/src/server/ipc/pool-worktree-handlers.ts` — IPC handlers for `workspace:openPooled`, `workspace:listOpen`, `workspace:getActivity`, `worktree:*`, `approvals:listPending`.
- `apps/cli/src/commands/daemon-lifecycle.cmd.ts` — `matrix daemon start|stop|status` CLI subcommands.
- `apps/desktop/src/main/window-manager.mjs` — Electron `Set<BrowserWindow>` pop-out manager, session cookie + preload token wiring, OS `Tray` keep-alive controller.
- `apps/desktop/src/ui/components/auth-client.js` — Renderer Bearer auth + explicit `workspaceId` injection for `invokeIpc` and SSE EventSource/fetch helpers.
- `apps/desktop/src/ui/components/project-bar.js` — Top live project switcher bar with cross-project running/approval badges and pop-out button.
- `apps/desktop/src/ui/components/chat-tabs-manager.js` — Per-project multi-chat tabs, 2-pane split view, worktree toggle badge, queue/steer & file-lease conflict banners.
- `apps/desktop/src/ui/styles/multi-workspace.css` — Styling for project bar, chat tabs, split panes, and approval/conflict badges.

**Modified:**
- `apps/desktop/src/ipc/harness-contracts.ts` — Add `workspaceId` to `WorkspaceRegistryItem`, `StartTurnInput`, `concurrencyMode`, worktree/pool/approval IPC contracts.
- `apps/desktop/src/server/registry/global-registry-service.ts` — Add `workspace_id` column migration, UUID backfill, `getWorkspaceById(id)`, `resolveWorkspaceId(dir)`.
- `apps/desktop/src/server/turns/tool-approval-broker.ts` — Add `workspaceId`, atomic first-wins `resolveApproval`, `interactive` (no forced timeout) vs `unattended` fail-closed mode, `DaemonEventBus` broadcast.
- `apps/desktop/src/server/turns/agent-turn-runner.ts` — Resolve workspace by `workspaceId`, integrate `RunQueueHelper` (`queue`/`steer`) and `FileLeaseGuard`, scope `activeRunByScope` by `workspaceId`.
- `apps/desktop/src/server/workspace/workspace-bootstrap.ts` — Wire `WorkspaceRuntimePool`, `DaemonEventBus`, `FileLeaseGuard`, `ChatWorktreeService`, and `resolveRuntime(workspaceId)`.
- `apps/desktop/src/server/http/control-plane-server.ts` — Enforce `daemon-auth.helper.ts`, mount `/api/events`, support injectable `authToken` for tests.
- `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts` — Accept optional `workspaceId` on workspace-scoped channels (falling back to default for backward compatibility), merge `pool-worktree-handlers.ts`.
- `apps/desktop/src/preload/electron-preload.cjs` — Expose `getSessionToken`, `openPopoutWindow`, `quitDaemon`.
- `apps/desktop/src/main/electron-main.mjs` — Delegate multi-window & tray lifecycle to `window-manager.mjs`, attach to persistent daemon.
- `apps/desktop/src/ui/index.html` & `apps/desktop/src/ui/app-shell.js` — Mount `project-bar.js`, `chat-tabs-manager.js`, `auth-client.js`, and `/api/events` subscription.
- `apps/cli/src/cli-dispatch.helper.ts` & `apps/cli/src/cli-runner.ts` — Register `daemon` command.

---

### Task 1: Stable `workspaceId` Registry & ACL-Hardened `daemon.json` Lockfile

**Files:**
- Create: `apps/desktop/src/server/daemon/daemon-lock.ts`
- Modify: `apps/desktop/src/ipc/harness-contracts.ts:32-36`
- Modify: `apps/desktop/src/server/registry/global-registry-service.ts:24-128`
- Test: `apps/desktop/tests/phase1-daemon-lock-registry.test.ts`

**Interfaces:**
- Produces (`daemon-lock.ts`):
  - `export interface DaemonLockInfo { pid: number; host: string; port: number; sessionToken: string; startedAt: string; version: string; }`
  - `export function resolveDaemonLockPath(overridePath?: string): string`
  - `export function writeDaemonLock(info: DaemonLockInfo, lockPath?: string): string`
  - `export function readDaemonLock(lockPath?: string): DaemonLockInfo | null`
  - `export function removeDaemonLock(lockPath?: string, expectedPid?: number): boolean`
  - `export function isDaemonProcessAlive(pid: number): boolean`
  - `export function readLiveDaemonLock(lockPath?: string): DaemonLockInfo | null` (removes stale lockfile if PID is dead and returns `null`)
- Produces (`global-registry-service.ts`):
  - `WorkspaceRegistryItem` gains `workspaceId: string`
  - `GlobalRegistryService.getWorkspaceById(workspaceId: string): WorkspaceRegistryItem | null`
  - `GlobalRegistryService.resolveWorkspaceId(dir: string): string | null`

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-daemon-lock-registry.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeDaemonLock, readLiveDaemonLock, removeDaemonLock } from '../src/server/daemon/daemon-lock.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('writeDaemonLock persists info and readLiveDaemonLock purges stale dead PIDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-lock-'));
  try {
    const lockPath = join(dir, 'daemon.json');
    writeDaemonLock({ pid: process.pid, host: '127.0.0.1', port: 4173, sessionToken: 'tok-live', startedAt: new Date().toISOString(), version: '0.1.0' }, lockPath);
    assert.equal(readLiveDaemonLock(lockPath)?.sessionToken, 'tok-live');
    writeDaemonLock({ pid: 999999, host: '127.0.0.1', port: 4173, sessionToken: 'tok-dead', startedAt: new Date().toISOString(), version: '0.1.0' }, lockPath);
    assert.equal(readLiveDaemonLock(lockPath), null);
    assert.equal(existsSync(lockPath), false);
    assert.equal(removeDaemonLock(lockPath), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GlobalRegistryService assigns stable workspaceId UUID and resolves by ID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-reg-'));
  const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db') });
  try {
    const a = reg.syncWorkspaceOpened(join(dir, 'proj-a'), 'Proj A', 'git');
    const a2 = reg.syncWorkspaceOpened(join(dir, 'proj-a'), 'Proj A Renamed', 'git');
    assert.ok(a.workspaceId && a.workspaceId.length >= 12);
    assert.equal(a2.workspaceId, a.workspaceId);
    assert.equal(reg.getWorkspaceById(a.workspaceId)?.workspaceName, 'Proj A Renamed');
    assert.equal(reg.resolveWorkspaceId(join(dir, 'proj-a')), a.workspaceId);
  } finally { reg.close(); rmSync(dir, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-daemon-lock-registry.test.ts`
Expected: FAIL (`Cannot find module '../src/server/daemon/daemon-lock.ts'`).

- [ ] **Step 3: Implement `daemon-lock.ts` and `workspace_id` migration in `global-registry-service.ts`**
  - In `apps/desktop/src/server/daemon/daemon-lock.ts` (`<= 120` LOC): write JSON atomically (`.tmp` + rename); apply `chmodSync(path, 0o600)` on non-Windows; on `win32`, apply best-effort `execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME || ''}:(F)`], { windowsHide: true, timeout: 2000, stdio: 'ignore' })` when `USERNAME` is set; check PID via `process.kill(pid, 0)`.
  - In `apps/desktop/src/ipc/harness-contracts.ts`: add `workspaceId: string` to `WorkspaceRegistryItem`.
  - In `apps/desktop/src/server/registry/global-registry-service.ts`: add `workspace_id TEXT` column via `PRAGMA table_info(workspace_registry)` idempotent `ALTER TABLE`, backfill `randomUUID()` for any null rows, add `UNIQUE INDEX IF NOT EXISTS idx_workspace_registry_id ON workspace_registry(workspace_id)`, include `workspaceId` in `mapWorkspaceRow`, and add `getWorkspaceById` / `resolveWorkspaceId`.

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-daemon-lock-registry.test.ts && npm run check:modularity`
Expected: PASS (2/2 tests, modularity check 0 violations).

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/daemon/daemon-lock.ts apps/desktop/src/ipc/harness-contracts.ts apps/desktop/src/server/registry/global-registry-service.ts apps/desktop/tests/phase1-daemon-lock-registry.test.ts && git commit -m "feat(phase1): add stable workspaceId registry and ACL-hardened daemon lockfile"`

---

### Task 2: Internal `DaemonEventBus` & Atomic Cross-Window Approval Queue

**Files:**
- Create: `apps/desktop/src/server/daemon/daemon-event-bus.ts`
- Modify: `apps/desktop/src/server/turns/tool-approval-broker.ts:1-147`
- Test: `apps/desktop/tests/phase1-event-bus-approvals.test.ts`

**Interfaces:**
- Produces (`daemon-event-bus.ts`):
  - `export interface MatrixEvent<T = Record<string, unknown>> { id: string; timestamp: string; workspaceId?: string; topic: string; source: string; payload: T; }`
  - `export class DaemonEventBus`:
    - `publish<T extends Record<string, unknown>>(input: Omit<MatrixEvent<T>, 'id' | 'timestamp'>): MatrixEvent<T>`
    - `subscribe(topics: string[] | '*', listener: (evt: MatrixEvent) => void): () => void` (supports exact match and trailing `.*` prefix wildcard)
    - `recent(limit?: number, topics?: string[]): MatrixEvent[]`
- Produces (`tool-approval-broker.ts`):
  - `PendingToolApproval` gains `workspaceId?: string`, `conflictKind?: 'capability' | 'file_lease'`
  - `ToolApprovalDecision` gains `action?: 'approve' | 'deny' | 'wait' | 'proceed' | 'fork_worktree'`
  - `ToolApprovalBroker` constructor accepts optional `eventBus?: DaemonEventBus`; `requestApproval` accepts `workspaceId?: string`, `interactive?: boolean` (interactive defaults to no forced timeout; unattended defaults to fail-closed timeout); `resolveApprovalAtomic(approvalId, decision): { resolved: boolean; approval: PendingToolApproval | null }` (first call wins and publishes `approval.resolved`, second returns `{ resolved: false, approval: null }`); `listPending(workspaceId?: string): PendingToolApproval[]`.

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-event-bus-approvals.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ToolApprovalBroker } from '../src/server/turns/tool-approval-broker.ts';

test('DaemonEventBus routes wildcard topics and retains bounded replay', () => {
  const bus = new DaemonEventBus(3);
  const seen: string[] = [];
  const unsub = bus.subscribe(['approval.*', 'workspace.opened'], (e) => seen.push(e.topic));
  bus.publish({ topic: 'approval.required', source: 'broker', workspaceId: 'ws-1', payload: { id: 'a1' } });
  bus.publish({ topic: 'turn.started', source: 'runner', workspaceId: 'ws-1', payload: {} });
  bus.publish({ topic: 'workspace.opened', source: 'pool', workspaceId: 'ws-1', payload: {} });
  bus.publish({ topic: 'approval.resolved', source: 'broker', workspaceId: 'ws-1', payload: { id: 'a1' } });
  unsub();
  assert.deepEqual(seen, ['approval.required', 'workspace.opened', 'approval.resolved']);
  assert.equal(bus.recent(10).length, 3);
});

test('ToolApprovalBroker enforces atomic first-wins resolution across windows', async () => {
  const bus = new DaemonEventBus();
  const events: string[] = [];
  bus.subscribe(['approval.*'], (e) => events.push(e.topic));
  const broker = new ToolApprovalBroker(bus);
  const { approval, decision } = broker.requestApproval({
    workspaceId: 'ws-a', runId: 'r1', nodeId: 'n1', capability: 'fileWrite', toolName: 'edit_file', targetPreview: 'a.ts', interactive: true,
  });
  assert.equal(broker.listPending('ws-a').length, 1);
  const first = broker.resolveApprovalAtomic(approval.approvalId, { approved: true });
  const second = broker.resolveApprovalAtomic(approval.approvalId, { approved: false });
  assert.equal(first.resolved, true);
  assert.equal(second.resolved, false);
  assert.equal((await decision).approved, true);
  assert.deepEqual(events, ['approval.required', 'approval.resolved']);
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-event-bus-approvals.test.ts`
Expected: FAIL (`Cannot find module '../src/server/daemon/daemon-event-bus.ts'`).

- [ ] **Step 3: Implement `daemon-event-bus.ts` and upgrade `tool-approval-broker.ts`**
  - Keep both files `<= 190` LOC.
  - Preserve existing `resolveApproval(id, decision)` signature as a thin wrapper around `resolveApprovalAtomic` so all existing tests stay green.
  - When `interactive === true`, omit the 120s auto-reject timer (resolves only on user decision, abort signal, or daemon shutdown); when `interactive === false`, enforce timeout (default `30_000`ms or `timeoutMs`) fail-closed.

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-event-bus-approvals.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/daemon/daemon-event-bus.ts apps/desktop/src/server/turns/tool-approval-broker.ts apps/desktop/tests/phase1-event-bus-approvals.test.ts && git commit -m "feat(phase1): add DaemonEventBus and atomic cross-window ToolApprovalBroker"`

---

### Task 3: `WorkspaceRuntimePool` (Multi-Project Concurrent Lifecycle & Idle Eviction)

**Files:**
- Create: `apps/desktop/src/server/workspace/workspace-runtime-pool.ts`
- Test: `apps/desktop/tests/phase1-workspace-pool.test.ts`

**Interfaces:**
- Consumes: `GlobalRegistryService`, `WorkspaceRuntime`, `DaemonEventBus`
- Produces (`workspace-runtime-pool.ts`):
  - `export interface PooledWorkspaceSummary { workspaceId: string; workspaceDir: string; workspaceName: string; attachedClients: number; activeTurns: number; activeSubagents: number; activeBgTasks: number; lastActivityAt: string; }`
  - `export class WorkspaceRuntimePool`:
    - `constructor(opts: WorkspaceRuntimePoolOptions)` (accepts `globalRegistry`, `eventBus`, `idleTtlMs?: number` default `15 * 60_000`, `runtimeOptions`, `getActiveTurnCount?: (workspaceId: string) => number`)
    - `open(dirOrWorkspaceId: string, forcedDbPath?: string): { workspaceId: string; runtime: WorkspaceRuntime }`
    - `get(workspaceId: string): WorkspaceRuntime | null`
    - `getDefault(): WorkspaceRuntime | null` (most recently focused open workspace, or `null`)
    - `setFocused(workspaceId: string): void`
    - `attachClient(clientId: string, workspaceId: string): void`
    - `detachClient(clientId: string): void`
    - `touch(workspaceId: string): void`
    - `listOpen(): PooledWorkspaceSummary[]`
    - `evictIdle(nowMs?: number): string[]` (closes & removes entries where `attachedClients === 0 && activeTurns === 0 && activeSubagents === 0 && activeBgTasks === 0 && nowMs - lastActivityMs >= idleTtlMs`)
    - `closeAll(): void`

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-workspace-pool.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { WorkspaceRuntimePool } from '../src/server/workspace/workspace-runtime-pool.ts';

test('WorkspaceRuntimePool keeps two projects open simultaneously without aborting either', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-pool-'));
  const dirA = join(root, 'proj-a'), dirB = join(root, 'proj-b');
  mkdirSync(dirA); mkdirSync(dirB);
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: new DaemonEventBus(), idleTtlMs: 100 });
  try {
    const a = pool.open(dirA);
    const b = pool.open(dirB);
    assert.notEqual(a.workspaceId, b.workspaceId);
    assert.equal(pool.get(a.workspaceId)?.hasWorkspace, true);
    assert.equal(pool.get(b.workspaceId)?.hasWorkspace, true);
    assert.equal(pool.listOpen().length, 2);
  } finally { pool.closeAll(); reg.close(); rmSync(root, { recursive: true, force: true }); }
});

test('WorkspaceRuntimePool refuses to evict workspaces with active turns or attached clients', () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-evict-'));
  const dirA = join(root, 'proj-a');
  mkdirSync(dirA);
  let activeTurns = 1;
  const reg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db') });
  const pool = new WorkspaceRuntimePool({ globalRegistry: reg, eventBus: new DaemonEventBus(), idleTtlMs: 50, getActiveTurnCount: () => activeTurns });
  try {
    const a = pool.open(dirA);
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), []);
    activeTurns = 0;
    pool.attachClient('win-1', a.workspaceId);
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), []);
    pool.detachClient('win-1');
    assert.deepEqual(pool.evictIdle(Date.now() + 5000), [a.workspaceId]);
    assert.equal(pool.get(a.workspaceId), null);
  } finally { pool.closeAll(); reg.close(); rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-workspace-pool.test.ts`
Expected: FAIL (`Cannot find module '../src/server/workspace/workspace-runtime-pool.ts'`).

- [ ] **Step 3: Implement `apps/desktop/src/server/workspace/workspace-runtime-pool.ts`**
  - Keep `<= 190` LOC.
  - On `open(dirOrId)`: resolve via `globalRegistry.getWorkspaceById(dirOrId)` or `syncWorkspaceOpened(resolve(dirOrId))`; if already open, `touch()` and return existing `WorkspaceRuntime`; otherwise construct `new WorkspaceRuntime({ ...runtimeOptions, workspaceDir, globalVault: globalRegistry.vault, getGlobalSettings: () => globalRegistry.settings.getGlobalSettings() })` and publish `workspace.opened` on `DaemonEventBus`.
  - Run a periodic unref'd eviction timer (`Math.min(60_000, idleTtlMs)`) cleared in `closeAll()`.

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-workspace-pool.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/workspace/workspace-runtime-pool.ts apps/desktop/tests/phase1-workspace-pool.test.ts && git commit -m "feat(phase1): implement WorkspaceRuntimePool with multi-project lifecycle and idle eviction"`

---

### Task 4: Per-Node Concurrency Guard (`Queue`/`Steer`) & Shared-Tree File-Lease Collision Guard

**Files:**
- Create: `apps/desktop/src/server/turns/run-queue.helper.ts`
- Create: `apps/desktop/src/server/turns/file-lease-guard.ts`
- Modify: `apps/desktop/src/ipc/harness-contracts.ts:82-95`
- Modify: `apps/desktop/src/server/turns/agent-turn-runner.ts:31-168`
- Test: `apps/desktop/tests/phase1-concurrency-file-leases.test.ts`

**Interfaces:**
- Produces (`run-queue.helper.ts`):
  - `export type TurnConcurrencyMode = 'reject' | 'queue' | 'steer';`
  - `export class RunQueueManager`:
    - `enqueue(scopeKey: string, input: StartTurnInput): { position: number; queueLength: number }`
    - `shiftNext(scopeKey: string): StartTurnInput | undefined`
    - `pushSteer(runId: string, prompt: string): number`
    - `drainSteers(runId: string): string[]`
    - `clearScope(scopeKey: string): void`
- Produces (`file-lease-guard.ts`):
  - `export interface FileLeaseClaim { workspaceId: string; filePath: string; runId: string; nodeId: string; acquiredAt: string; }`
  - `export class FileLeaseGuard`:
    - `constructor(approvalBroker?: ToolApprovalBroker, eventBus?: DaemonEventBus)`
    - `claimForEdit(params: { workspaceId: string; workspaceDir: string; filePath: string; runId: string; nodeId: string; signal?: AbortSignal }): Promise<{ allowed: boolean; action: 'claimed' | 'wait' | 'proceed' | 'fork_worktree' | 'denied'; holder?: FileLeaseClaim }>`
    - `checkShellDiffCollisions(params: { workspaceId: string; workspaceDir: string; modifiedPaths: string[]; runId: string; nodeId: string }): FileLeaseClaim[]`
    - `releaseRun(runId: string): void`
    - `listActiveLeases(workspaceId: string): FileLeaseClaim[]`
- Modifies (`agent-turn-runner.ts`):
  - `StartTurnInput` gains optional `workspaceId?: string`, `concurrencyMode?: TurnConcurrencyMode`
  - `StartTurnResult` status gains `'QUEUED' | 'STEERED'` with optional `queuePosition?: number`
  - `AgentTurnRunnerDeps` gains optional `getWorkspaceById?: (workspaceId?: string) => ActiveWorkspaceRunnerView | null`, `eventBus?: DaemonEventBus`, `fileLeaseGuard?: FileLeaseGuard`
  - Scope key becomes `project:${workspaceId}:${nodeId}` (preserving backward-compatible lookup when `workspaceId` is omitted).

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-concurrency-file-leases.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ToolApprovalBroker } from '../src/server/turns/tool-approval-broker.ts';
import { FileLeaseGuard } from '../src/server/turns/file-lease-guard.ts';
import { RunQueueManager } from '../src/server/turns/run-queue.helper.ts';

test('RunQueueManager queues follow-up turns FIFO and drains steer prompts', () => {
  const q = new RunQueueManager();
  const r1 = q.enqueue('project:ws1:n1', { mode: 'project', nodeId: 'n1', prompt: 'first' });
  const r2 = q.enqueue('project:ws1:n1', { mode: 'project', nodeId: 'n1', prompt: 'second' });
  assert.equal(r1.position, 1);
  assert.equal(r2.position, 2);
  assert.equal(q.shiftNext('project:ws1:n1')?.prompt, 'first');
  assert.equal(q.shiftNext('project:ws1:n1')?.prompt, 'second');
  q.pushSteer('run-1', 'change direction');
  assert.deepEqual(q.drainSteers('run-1'), ['change direction']);
  assert.deepEqual(q.drainSteers('run-1'), []);
});

test('FileLeaseGuard detects cross-run edit conflict and supports proceed / fork_worktree / release', async () => {
  const bus = new DaemonEventBus();
  const broker = new ToolApprovalBroker(bus);
  const guard = new FileLeaseGuard(broker, bus);
  const c1 = await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runA', nodeId: 'nodeA' });
  assert.equal(c1.allowed, true);
  assert.equal(c1.action, 'claimed');

  const p2 = guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runB', nodeId: 'nodeB' });
  const pending = broker.listPending('ws1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].conflictKind, 'file_lease');
  broker.resolveApprovalAtomic(pending[0].approvalId, { approved: true, action: 'fork_worktree' });
  const c2 = await p2;
  assert.equal(c2.action, 'fork_worktree');
  assert.equal(c2.allowed, false);

  guard.releaseRun('runA');
  const c3 = await guard.claimForEdit({ workspaceId: 'ws1', workspaceDir: '/repo', filePath: 'src/app.ts', runId: 'runB', nodeId: 'nodeB' });
  assert.equal(c3.allowed, true);
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-concurrency-file-leases.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `run-queue.helper.ts`, `file-lease-guard.ts`, and wire into `agent-turn-runner.ts`**
  - Keep every edited/new file `<= 200` LOC (delegate queue/steer/lease helpers out of `agent-turn-runner.ts` so `agent-turn-runner.ts` stays under 200 lines!).
  - In `agent-turn-runner.ts`:
    - When `activeRunByScope.get(scopeKey)` is active: if `concurrencyMode === 'steer'`, push into `runQueue.pushSteer(activeRunId, prompt)` and return `{ status: 'STEERED', runId: activeRunId, turnId: activeRunId }`; if `concurrencyMode === 'queue'` (or default when busy), enqueue and return `{ status: 'QUEUED', turnId: randomUUID(), queuePosition }`; if `'reject'`, throw a clear busy error.
    - Inside step loop: drain `runQueue.drainSteers(runId)` and append `{ role: 'user', content }` before next model step.
    - In `finally`: call `fileLeaseGuard?.releaseRun(runId)`, emit `turn.completed`/`turn.failed` on `DaemonEventBus`, and if `runQueue.shiftNext(scopeKey)` returns a queued input, dispatch `void this.startTurn(next)`.
  - Wire `fileLeaseGuard.claimForEdit(...)` before structured file mutations (`write_file`, `edit_file`, `multi_edit`, `move_file`, `delete_file`) and `checkShellDiffCollisions(...)` after `run_shell` in shared-tree mode (skipped when running inside an isolated worktree!).

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-concurrency-file-leases.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/turns/run-queue.helper.ts apps/desktop/src/server/turns/file-lease-guard.ts apps/desktop/src/ipc/harness-contracts.ts apps/desktop/src/server/turns/agent-turn-runner.ts apps/desktop/tests/phase1-concurrency-file-leases.test.ts && git commit -m "feat(phase1): add per-node queue/steer concurrency guard and shared-tree file-lease collision guard"`

---

### Task 5: Opt-In Per-Chat Git Worktrees (Dirty Migration, Parent Memory Binding & Windows `EBUSY` Cleanup)

**Files:**
- Create: `apps/desktop/src/server/workspace/chat-worktree-service.ts`
- Test: `apps/desktop/tests/phase1-chat-worktree.test.ts`

**Interfaces:**
- Consumes: `GitProvenanceAdapter` (`packages/vcs-provenance/src/adapters/git-jj.adapter.ts`), `BackgroundTaskManager`
- Produces (`chat-worktree-service.ts`):
  - `export interface ChatWorktreeInfo { nodeId: string; rootWorkspaceDir: string; worktreePath: string; branch: string; baseRevisionId?: string; migratedDirtyFiles: string[]; }`
  - `export class ChatWorktreeService`:
    - `createForNode(params: { workspaceDir: string; nodeId: string; migrateDirtyFiles?: string[] }): Promise<ChatWorktreeInfo>` (throws clear error if non-git; creates worktree under `.matrix/worktrees/chat-<nodeId>`; if `migrateDirtyFiles?.length`, transfers dirty diffs cleanly into worktree via `git diff` + `git apply`)
    - `getDiffPreview(workspaceDir: string, worktreePath: string): Promise<{ files: string[]; diffText: string }>`
    - `mergeIntoRoot(info: ChatWorktreeInfo): Promise<{ merged: boolean; conflictFiles: string[]; summary: string; revisionId?: string }>`
    - `removeWorktree(params: { workspaceDir: string; worktreePath: string; branch?: string; stopScopedProcesses?: () => Promise<void> | void }): Promise<{ removed: boolean }>` (invokes `stopScopedProcesses()` **before** `git worktree remove --force` + fallback `rmSync` + `git branch -D` cleanup)
    - `resolveExecutionDirs(parentWorkspaceDir: string, worktreePath?: string | null): { fsWorkingDir: string; memoryWorkspaceDir: string }` (guarantees `.ag-memory-mcp` always receives `parentWorkspaceDir`!)

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-chat-worktree.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatWorktreeService } from '../src/server/workspace/chat-worktree-service.ts';

test('ChatWorktreeService rejects non-git directories cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-nongit-'));
  try {
    const svc = new ChatWorktreeService();
    await assert.rejects(() => svc.createForNode({ workspaceDir: dir, nodeId: 'node-1' }), /not a Git repository/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ChatWorktreeService creates, migrates dirty file, binds parent memory root, merges, and cleans up processes before removal', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'matrix-wt-'));
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@matrix.local'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Matrix Test'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, 'app.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, 'app.txt'), 'v2-dirty\n', 'utf8');

    const svc = new ChatWorktreeService();
    const info = await svc.createForNode({ workspaceDir: repo, nodeId: 'node-abc', migrateDirtyFiles: ['app.txt'] });
    assert.equal(readFileSync(join(info.worktreePath, 'app.txt'), 'utf8'), 'v2-dirty\n');
    const dirs = svc.resolveExecutionDirs(repo, info.worktreePath);
    assert.equal(dirs.fsWorkingDir, info.worktreePath);
    assert.equal(dirs.memoryWorkspaceDir, repo);

    let stoppedBeforeRemove = false;
    await svc.removeWorktree({
      workspaceDir: repo, worktreePath: info.worktreePath, branch: info.branch,
      stopScopedProcesses: () => { stoppedBeforeRemove = existsSync(info.worktreePath); },
    });
    assert.equal(stoppedBeforeRemove, true);
    assert.equal(existsSync(info.worktreePath), false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-chat-worktree.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `apps/desktop/src/server/workspace/chat-worktree-service.ts`**
  - Keep `<= 190` LOC; reuse `GitProvenanceAdapter` for `detect`, `createIsolatedWorkspace`, and `mergeOrApplyWorkspace`.
  - For `migrateDirtyFiles`: run `git diff -- <files>` in `workspaceDir` and apply via `git apply` in `worktreePath` (and copy untracked listed files if they exist).

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-chat-worktree.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/workspace/chat-worktree-service.ts apps/desktop/tests/phase1-chat-worktree.test.ts && git commit -m "feat(phase1): add opt-in ChatWorktreeService with dirty migration, parent memory binding, and EBUSY cleanup"`

---

### Task 6: Bearer Auth Middleware, Daemon `/api/events` SSE & Explicit `workspaceId` Control-Plane Routing

**Files:**
- Create: `apps/desktop/src/server/http/daemon-auth.helper.ts`
- Create: `apps/desktop/src/server/http/sse-events-route.ts`
- Create: `apps/desktop/src/server/ipc/pool-worktree-handlers.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-bootstrap.ts:29-138`
- Modify: `apps/desktop/src/server/http/control-plane-server.ts:17-196`
- Modify: `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts:23-144`
- Test: `apps/desktop/tests/phase1-auth-and-pool-ipc.test.ts`

**Interfaces:**
- Produces (`daemon-auth.helper.ts`):
  - `export function generateSessionToken(): string` (`32` random bytes hex)
  - `export function verifyDaemonAuth(req: IncomingMessage, expectedToken: string): boolean` (checks `Authorization: Bearer <token>` OR `Cookie: matrix_session=<token>` using `crypto.timingSafeEqual`)
  - `export function buildSessionCookieHeader(token: string): string` (`matrix_session=<token>; HttpOnly; SameSite=Strict; Path=/`)
- Produces (`sse-events-route.ts`):
  - `export function handleDaemonEventsSse(req: IncomingMessage, res: ServerResponse, eventBus: DaemonEventBus, topics: string[] | '*'): void`
- Produces (`control-plane-server.ts`):
  - `ControlPlaneServerOptions` gains `authToken?: string` (auto-generates if omitted; tests can pass `authToken` or read `server.getAuthToken()`)
  - `ControlPlaneServer.getAuthToken(): string`
  - Unauthenticated requests (including `Origin: undefined`) to `/api/ipc`, `/api/turns/*`, `/api/nodes/*`, `/api/events`, `/api/attachments`, `/api/provenance/*` return HTTP `401`
  - `GET /api/health` returns `{ ok: true, pid: process.pid, workspaceDir, projectId }` (never `sessionToken`)
- Produces (`pool-worktree-handlers.ts`):
  - IPC channels: `workspace:openPooled`, `workspace:listOpen`, `workspace:getActivity`, `approvals:listPending`, `worktree:create`, `worktree:diff`, `worktree:merge`, `worktree:remove`
  - All existing workspace-scoped IPC channels accept optional `workspaceId?: string` in payload (resolving via `pool.get(workspaceId) ?? pool.getDefault()`, keeping existing single-workspace tests green!).

- [ ] **Step 1: Write failing tests in `apps/desktop/tests/phase1-auth-and-pool-ipc.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('ControlPlaneServer rejects unauthenticated Origin-less IPC calls with 401 and allows Bearer token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-auth-'));
  const dirA = join(root, 'a'), dirB = join(root, 'b');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, authToken: 'test-secret-123' });
  try {
    const addr = await srv.start();
    const health = await fetch(`${addr.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(JSON.stringify(await health.json()).includes('test-secret-123'), false);

    const noAuth = await fetch(`${addr.url}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'workspace:listOpen', payload: {} }) });
    assert.equal(noAuth.status, 401);

    const openB = await fetch(`${addr.url}/api/ipc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret-123' },
      body: JSON.stringify({ channel: 'workspace:openPooled', payload: { workspaceDir: dirB } }),
    });
    assert.equal(openB.status, 200);
    const listRes = await fetch(`${addr.url}/api/ipc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret-123' },
      body: JSON.stringify({ channel: 'workspace:listOpen', payload: {} }),
    });
    const listBody = await listRes.json() as { ok: boolean; result: { workspaces: Array<{ workspaceDir: string }> } };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.result.workspaces.length, 2);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-auth-and-pool-ipc.test.ts`
Expected: FAIL (HTTP 200/400 instead of 401, `workspace:openPooled` unsupported).

- [ ] **Step 3: Implement auth middleware, `/api/events` SSE, pool wiring in `workspace-bootstrap.ts`, and `pool-worktree-handlers.ts`**
  - Ensure existing E2E tests that spin up `ControlPlaneServer` work seamlessly: when `ControlPlaneServerOptions.requireAuth` is not explicitly `false`, require Bearer/cookie auth (update existing HTTP test helpers in `tests/e2e/` or expose `srv.getAuthToken()` and pass `Authorization: Bearer` in test helpers; verify `npm test` passes completely!).
  - Keep every modified and new file strictly `<= 200` LOC.

- [ ] **Step 4: Run new test + full existing test suite + modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-auth-and-pool-ipc.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/http/daemon-auth.helper.ts apps/desktop/src/server/http/sse-events-route.ts apps/desktop/src/server/ipc/pool-worktree-handlers.ts apps/desktop/src/server/workspace/workspace-bootstrap.ts apps/desktop/src/server/http/control-plane-server.ts apps/desktop/src/server/ipc/workbench-ipc-handlers.ts apps/desktop/tests/phase1-auth-and-pool-ipc.test.ts && git commit -m "feat(phase1): enforce Bearer sessionToken auth, add /api/events SSE, and wire WorkspaceRuntimePool IPC"`

---

### Task 7: Persistent Daemon Entrypoint & `matrix daemon` CLI Commands

**Files:**
- Create: `apps/desktop/src/server/daemon/matrix-daemon.ts`
- Create: `apps/cli/src/commands/daemon-lifecycle.cmd.ts`
- Modify: `apps/cli/src/cli-dispatch.helper.ts`
- Modify: `apps/cli/src/cli-runner.ts`
- Test: `apps/cli/tests/phase1-daemon-cli.test.ts`

**Interfaces:**
- Produces (`matrix-daemon.ts`):
  - `export interface DaemonHandle { lock: DaemonLockInfo; server: ControlPlaneServer; hasKeepAliveWork(): boolean; stop(): Promise<void>; }`
  - `export async function startMatrixDaemon(opts?: { port?: number; lockPath?: string; globalDbPath?: string; headless?: boolean }): Promise<DaemonHandle>`
  - `export async function probeDaemonHealth(lock: DaemonLockInfo, timeoutMs?: number): Promise<boolean>`
  - `export async function ensureDaemonRunning(opts?: { port?: number; lockPath?: string; spawnDetached?: boolean }): Promise<DaemonLockInfo>`
  - `export async function stopMatrixDaemon(lockPath?: string): Promise<{ stopped: boolean; pid?: number }>`
- Produces (`daemon-lifecycle.cmd.ts`):
  - `export async function runMatrixDaemonCommand(args: string[], opts?: { lockPath?: string; port?: number }): Promise<CliSubcommandResult>` supporting `start`, `stop`, `status`.

- [ ] **Step 1: Write failing tests in `apps/cli/tests/phase1-daemon-cli.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMatrixDaemon, probeDaemonHealth } from '../../desktop/src/server/daemon/matrix-daemon.ts';
import { runMatrixDaemonCommand } from '../src/commands/daemon-lifecycle.cmd.ts';

test('startMatrixDaemon writes daemon.json, passes health probe, and cleans up on stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-daemon-'));
  const lockPath = join(dir, 'daemon.json');
  const handle = await startMatrixDaemon({ port: 0, lockPath, globalDbPath: join(dir, 'global.db'), headless: true });
  try {
    assert.equal(existsSync(lockPath), true);
    assert.equal(await probeDaemonHealth(handle.lock), true);
    assert.equal(handle.hasKeepAliveWork(), true);
    const status = await runMatrixDaemonCommand(['status'], { lockPath });
    assert.equal(status.exitCode, 0);
    assert.match(status.stdout, /RUNNING/i);
  } finally {
    await handle.stop();
    assert.equal(existsSync(lockPath), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/cli/tests/phase1-daemon-cli.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `matrix-daemon.ts`, `daemon-lifecycle.cmd.ts`, and wire `daemon` into CLI**
  - `POST /api/daemon/shutdown` (authenticated with `sessionToken`) triggers graceful shutdown so `matrix daemon stop` works cleanly on Windows without relying on POSIX `SIGTERM`.
  - `hasKeepAliveWork()` returns `true` when `headless === true` OR any pooled workspace has active turns/subagents/background tasks.
  - Keep every file `<= 200` LOC.

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/cli/tests/phase1-daemon-cli.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/server/daemon/matrix-daemon.ts apps/cli/src/commands/daemon-lifecycle.cmd.ts apps/cli/src/cli-dispatch.helper.ts apps/cli/src/cli-runner.ts apps/cli/tests/phase1-daemon-cli.test.ts && git commit -m "feat(phase1): add persistent Matrix daemon entrypoint and matrix daemon CLI"`

---

### Task 8: Multi-Window Electron Shell, Preload Token Bridge & Tray Keep-Alive

**Files:**
- Create: `apps/desktop/src/main/window-manager.mjs`
- Modify: `apps/desktop/src/preload/electron-preload.cjs:1-20`
- Modify: `apps/desktop/src/main/electron-main.mjs:1-125`
- Test: `apps/desktop/tests/phase1-electron-window-manager.test.ts`

**Interfaces:**
- Produces (`electron-preload.cjs`):
  - `window.matrixDesktop.getSessionToken(): Promise<string>`
  - `window.matrixDesktop.openPopoutWindow(opts: { workspaceId?: string; view?: string; nodeId?: string }): Promise<{ windowId: number }>`
  - `window.matrixDesktop.quitDaemon(): Promise<boolean>`
- Produces (`window-manager.mjs`):
  - `export function buildWindowUrl(baseUrl: string, opts?: { workspaceId?: string; view?: string; nodeId?: string }): string` (strictly omits `sessionToken`!)
  - `export function shouldKeepDaemonAlive(status: { headless?: boolean; activeTurns: number; activeSubagents: number; activeBgTasks: number }): boolean`
  - `export function createWindowManager({ baseUrl, preloadPath, sessionToken, getDaemonStatus, stopDaemon })` managing `Set<BrowserWindow>`, `HttpOnly; SameSite=Strict` cookie injection via `session.defaultSession.cookies.set`, pop-out window creation, and OS `Tray` hide-on-close when `shouldKeepDaemonAlive` is true.

- [ ] **Step 1: Write failing unit tests in `apps/desktop/tests/phase1-electron-window-manager.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWindowUrl, shouldKeepDaemonAlive } from '../src/main/window-manager.mjs';

test('buildWindowUrl encodes workspaceId/view/nodeId and never leaks tokens', () => {
  const url = buildWindowUrl('http://127.0.0.1:4173', { workspaceId: 'ws-1', view: 'harness', nodeId: 'n-2' });
  assert.equal(url, 'http://127.0.0.1:4173/?workspaceId=ws-1&view=harness&nodeId=n-2');
  assert.equal(url.includes('token'), false);
});

test('shouldKeepDaemonAlive keeps daemon alive for active work or headless start', () => {
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 }), false);
  assert.equal(shouldKeepDaemonAlive({ headless: false, activeTurns: 1, activeSubagents: 0, activeBgTasks: 0 }), true);
  assert.equal(shouldKeepDaemonAlive({ headless: true, activeTurns: 0, activeSubagents: 0, activeBgTasks: 0 }), true);
});
```

- [ ] **Step 2: Run test to verify failure**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-electron-window-manager.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `window-manager.mjs`, update `electron-preload.cjs` and `electron-main.mjs`**
  - In `electron-main.mjs`: attach to live `daemon.json` via `readLiveDaemonLock` + `probeDaemonHealth` before spawning a new daemon child (`detached: true` when keep-alive is enabled); pass `sessionToken` via `ipcMain.handle('daemon:getSessionToken', () => sessionToken)` and `session.defaultSession.cookies.set`.
  - Keep all 3 files `<= 200` LOC.

- [ ] **Step 4: Run test & modularity check**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-electron-window-manager.test.ts && npm run check:modularity`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/main/window-manager.mjs apps/desktop/src/preload/electron-preload.cjs apps/desktop/src/main/electron-main.mjs apps/desktop/tests/phase1-electron-window-manager.test.ts && git commit -m "feat(phase1): add multi-window Electron manager, preload session token bridge, and tray keep-alive"`

---

### Task 9: Hybrid Multi-Project Switcher, Multi-Chat Tabs/Split Panes & Cross-Project Live Badges UI

**Files:**
- Create: `apps/desktop/src/ui/components/auth-client.js`
- Create: `apps/desktop/src/ui/components/project-bar.js`
- Create: `apps/desktop/src/ui/components/chat-tabs-manager.js`
- Create: `apps/desktop/src/ui/styles/multi-workspace.css`
- Modify: `apps/desktop/src/ui/index.html:1-163`
- Modify: `apps/desktop/src/ui/app-shell.js:1-178`
- Test: `apps/desktop/tests/phase1-hybrid-ui-e2e.test.ts`

**Interfaces:**
- Produces (`auth-client.js`):
  - `export async function initAuthClient(): Promise<string>`
  - `export async function authedInvokeIpc(channel: string, payload?: Record<string, unknown>, workspaceId?: string): Promise<unknown>`
  - `export function openDaemonEventStream(onEvent: (evt: Record<string, unknown>) => void): () => void`
- Produces (`project-bar.js`):
  - `export function mountProjectBar(el, { state, onSelectWorkspace, onOpenNew, onPopoutWorkspace, onShowApprovals })` rendering live open project pills (`●N` active runs, `⚠M` pending approvals) and cross-project approval jump button.
- Produces (`chat-tabs-manager.js`):
  - `export function createChatTabsManager(container, { ctx, mountHarness })` managing per-project open tabs, optional 2-pane side-by-side split view (independent `mountNodeHarnessView` instances with separate SSE streams), opt-in **Worktree** badge/toggle, and Queue/Steer prompt selector when submitting to a streaming chat.

- [ ] **Step 1: Write failing integration test in `apps/desktop/tests/phase1-hybrid-ui-e2e.test.ts`**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneServer } from '../src/server/http/control-plane-server.ts';

test('Multi-project parallel workflow: two projects open, concurrent conversations created, SSE events broadcast', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-e2e-p1-'));
  const dirA = join(root, 'alpha'), dirB = join(root, 'beta');
  mkdirSync(dirA); mkdirSync(dirB);
  const srv = new ControlPlaneServer({ workspaceDir: dirA, globalDbPath: join(root, 'global.db'), port: 0, authToken: 'e2e-token' });
  try {
    const addr = await srv.start();
    const ipc = async (channel: string, payload: Record<string, unknown>) => {
      const r = await fetch(`${addr.url}/api/ipc`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-token' }, body: JSON.stringify({ channel, payload }) });
      assert.equal(r.status, 200);
      return ((await r.json()) as { result: Record<string, unknown> }).result;
    };
    const openB = await ipc('workspace:openPooled', { workspaceDir: dirB });
    const list = await ipc('workspace:listOpen', {}) as { workspaces: Array<{ workspaceId: string; workspaceDir: string }> };
    const wsA = list.workspaces.find((w) => w.workspaceDir === dirA)!;
    const wsB = list.workspaces.find((w) => w.workspaceDir === dirB)!;
    assert.ok(wsA && wsB && openB.workspaceId === wsB.workspaceId);

    const nA = await ipc('conversation:createNode', { workspaceId: wsA.workspaceId, title: 'Chat A', phase: 'EXECUTE' });
    const nB = await ipc('conversation:createNode', { workspaceId: wsB.workspaceId, title: 'Chat B', phase: 'EXECUTE' });
    assert.ok((nA.node as { id: string }).id);
    assert.ok((nB.node as { id: string }).id);

    const gA = await ipc('dag:getWorkspaceGraph', { workspaceId: wsA.workspaceId }) as { nodes: Array<{ id: string }> };
    const gB = await ipc('dag:getWorkspaceGraph', { workspaceId: wsB.workspaceId }) as { nodes: Array<{ id: string }> };
    assert.equal(gA.nodes.some((n) => n.id === (nA.node as { id: string }).id), true);
    assert.equal(gA.nodes.some((n) => n.id === (nB.node as { id: string }).id), false);
    assert.equal(gB.nodes.some((n) => n.id === (nB.node as { id: string }).id), true);
  } finally { await srv.stop(); rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run test to verify failure (or verify new UI modules)**
Run: `node --experimental-strip-types --test apps/desktop/tests/phase1-hybrid-ui-e2e.test.ts`
Expected: Verify end-to-end multi-workspace IPC isolation and UI asset serving.

- [ ] **Step 3: Implement `auth-client.js`, `project-bar.js`, `chat-tabs-manager.js`, `multi-workspace.css`, and wire `index.html` + `app-shell.js`**
  - Keep every UI `.js`, `.css`, and `.html` file strictly `<= 200` LOC (split cleanly rather than growing `app-shell.js` or `index.html` past 200 lines!).
  - Parse initial `?workspaceId=...&view=...&nodeId=...` query params in `app-shell.js` for pop-out windows.
  - Keep `switchWorkspace` calling `workspace:openPooled` (switching active UI focus **without** closing or aborting the previous workspace in the daemon!).

- [ ] **Step 4: Run full verification suite (`npm run check:modularity` + `npm test`)**
Run: `npm run check:modularity && npm test`
Expected: 0 modularity violations (`<= 200` LOC across all files), 100% unit & E2E tests PASS.

- [ ] **Step 5: Commit**
`git add apps/desktop/src/ui/components/auth-client.js apps/desktop/src/ui/components/project-bar.js apps/desktop/src/ui/components/chat-tabs-manager.js apps/desktop/src/ui/styles/multi-workspace.css apps/desktop/src/ui/index.html apps/desktop/src/ui/app-shell.js apps/desktop/tests/phase1-hybrid-ui-e2e.test.ts && git commit -m "feat(phase1): add hybrid project bar, tabbed/split multi-chat UI, and live cross-project event badges"`
