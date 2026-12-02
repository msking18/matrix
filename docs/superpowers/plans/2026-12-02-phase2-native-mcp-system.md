# Matrix v2 Phase 2: Matrix-Native MCP System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Decouple Matrix's MCP system from Antigravity host scanning and stub servers into a Matrix-native MCP control plane with an explicit multi-host Import Wizard, Vault-backed `${vault:KEY_NAME}` secret interpolation with workspace trust & per-workspace Vault key allowlists, scope-aware daemon/workspace session pooling with persistent Streamable HTTP `Mcp-Session-Id` & diagnostics, OAuth 2.1 + PKCE loopback authentication, protocol-complete `get_mcp_prompt` + session-locked `eager` tools + `<turn_context>` instructions + `/mcp:<server>:<prompt>` slash commands, annotation-aware approval policies (`ask-all` | `auto-read-only` | `allow-all`), and full Vault & MCP UI + CLI parity.

**Architecture:** Matrix owns `~/.matrix/mcp.json` (global) and `<ws>/.matrix/mcp.json` (workspace) directly with zero passive Antigravity scanning and zero `CORE_MCP_SERVERS` stubs (`docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md`, §6.2 & §7). Global MCP servers without `perWorkspace: true` share a daemon-level `McpSessionPool` in `WorkspaceRuntimePool` / `bootstrapWorkspaceControlPlane`, while workspace-scoped servers and `perWorkspace: true` servers pool per `workspaceId` and dispose cleanly on workspace eviction/close. Named Vault secrets, workspace trust flags, per-workspace Vault key allowlists, and encrypted OAuth 2.1 tokens live in `~/.matrix/global.db` encrypted via `VaultEnclave` and scrubbed by `DlpSecretFirewall`. LLM prompt prefix caching is preserved by locking sorted `eager` MCP tools at session scope and placing dynamic server `instructions` strictly inside `<turn_context>` on `user` turns (never mutating `messages[0]`).

**Tech Stack:** Node.js `>= 24.0.0` native ESM TypeScript (`--experimental-strip-types`), built-in `node:sqlite`, `node:crypto`, `node:http`, `fetch`, `VaultEnclave`, `DlpSecretFirewall`, Electron 45 Vanilla ES-module JS/CSS UI (`apps/desktop/src/ui/`), and `node:test`. **Zero new external npm dependencies.**

---

## Global Constraints

1. **Strict `<= 200` LOC Modularity Gate:** `npm run check:modularity` audits EVERY `.ts`, `.js`, `.css`, `.html` file in `packages/`, `apps/`, `scripts/`, and `tests/`. Every file MUST remain `<= 200` lines. Current MCP files are already near/at 200 LOC (`mcp-registry-service.ts` 200, `mcp-registry-panel.js` 200, `mcp-skill-modals.js` 195, `mcp-registry.helper.ts` 185, `mcp-client-http.helper.ts` 183, `mcp-execution.helper.ts` 173) — split new logic into focused `.helper.ts` / modal `.js` modules proactively.
2. **Forbidden SDK Check:** NEVER import `@google/generative-ai`; always use `@google/genai`.
3. **Zero New External Packages (Supply-Chain Guard `STRICT`):** Implement all PKCE (`node:crypto`), HTTP/OAuth loopback (`node:http`, `fetch`), and SQLite persistence (`node:sqlite`) with Node 24 built-ins only.
4. **Secret & Trust Isolation:** Never store plaintext secrets in `mcp.json`; never return raw `VaultEnclave` secrets over IPC/HTTP; scrub all MCP tool outputs, resource contents, prompt outputs, stderr, and diagnostic logs through `DlpSecretFirewall`; block `<ws>/.matrix/mcp.json` execution and `${vault:...}` resolution unless the workspace is trusted AND each referenced key is in that workspace's `workspace_vault_allowlist` (default: empty).
5. **Prefix-Cache Stability:** Never mutate `messages[0]` (`system` prompt) with per-turn or dynamic MCP `instructions`. Lock `eager` MCP tools deterministically (sorted by `serverId`, `toolName`) per conversation/node session, and inject compact active MCP `instructions` strictly into `<turn_context>` in `buildAgentMessages`.
6. **Windows PowerShell & Sandbox:** Use `;` (never `&&`) in PowerShell 5.1 commands. Run `node --test` and `npm run check:modularity` inside the sandbox; do not retry failed sandbox `git commit` calls — the controller commits cleanly outside the sandbox (`BypassSandbox: true`).

## Review Focus (Critical Failure Modes)

1. **Vault Secret Exfiltration via Untrusted Workspace `mcp.json`:** A cloned repo's `.matrix/mcp.json` referencing `${vault:PROD_KEY}` MUST fail closed unless BOTH workspace trust is granted AND `PROD_KEY` is explicitly present in `workspace_vault_allowlist` in `global.db`.
2. **Global vs Workspace Pool Lifecycle Leak:** Closing or evicting a workspace MUST dispose its workspace-scoped and `perWorkspace: true` MCP sessions (stdio child processes + HTTP `Mcp-Session-Id` sessions) without terminating daemon-shared global MCP servers.
3. **OAuth 2.1 Loopback Callback Security:** `GET /api/mcp/oauth/callback` must be reachable without Bearer headers (browser IdP redirect), so it MUST validate a single-use cryptographic `state` nonce with a 10-minute TTL, reject missing/expired/replayed state with HTTP `400`, and render strict-CSP HTML with zero token leakage.
4. **Prefix-Cache Busting & Anti-Rug-Pull:** `eager` MCP tools must be deterministically sorted and locked per session; dynamic `instructions` belong only in `<turn_context>`; ADR D12 SHA-256 `pinTools` hash drift MUST always force interactive re-approval even when `approvalPolicy === 'allow-all'`.
5. **Modularity Gate & Legacy Test Regression:** Every touched or added file must stay `<= 200` LOC and pass `npm run check:modularity` and `npm test`.

---

## File Map

| File | Responsibility | Action | Target LOC |
| --- | --- | --- | --- |
| `apps/desktop/src/server/customizations/mcp-registry.helper.ts` | Clean `global`/`workspace` types, `perWorkspace`, `approvalPolicy`, `oauth` metadata, `pinTools` (no `CORE_MCP_SERVERS`) | Modify | <= 170 |
| `apps/desktop/src/server/customizations/mcp-host-discovery.helper.ts` | Multi-host config path discovery (`claude-desktop`, `cursor`, `vscode`, `codex`, `antigravity`) | Modify | <= 175 |
| `apps/desktop/src/server/customizations/mcp-import-wizard.helper.ts` | Parse `mcpServers`/VS Code `servers`/JSON paste, preview & import into Matrix `mcp.json` | Add | <= 170 |
| `apps/desktop/src/server/customizations/mcp-registry-service.ts` | Matrix-native MCP catalog CRUD, scope-aware pool routing, trust/vault/OAuth wiring (no passive host scan) | Modify | <= 195 |
| `apps/desktop/src/server/registry/global-vault-secrets.ts` | `vault_secrets`, `workspace_trust`, `workspace_vault_allowlist` tables in `global.db` via `VaultEnclave` | Add | <= 185 |
| `apps/desktop/src/server/registry/global-vault-store.ts` | Expose `secrets` store on `GlobalVaultStore` | Modify | <= 180 |
| `apps/desktop/src/server/customizations/mcp-vault-secrets.helper.ts` | `${vault:KEY_NAME}` detection, plaintext secret guard, daemon-only resolution, plaintext migration | Add | <= 180 |
| `apps/desktop/src/server/customizations/mcp-http-pool.helper.ts` | Persistent Streamable HTTP `Mcp-Session-Id` session pool + `DELETE` teardown | Add | <= 165 |
| `apps/desktop/src/server/customizations/mcp-diagnostics.helper.ts` | Health state (`connected`/`auth_required`/`error`/`stopped`), DLP-scrubbed 200-line log ring buffer, `mcp.status` events | Add | <= 165 |
| `apps/desktop/src/server/customizations/mcp-client-http.helper.ts` | Streamable HTTP / SSE client using `mcp-http-pool.helper.ts` & OAuth Bearer injection | Modify | <= 185 |
| `apps/desktop/src/server/customizations/mcp-session-pool.helper.ts` | Stdio session pool with diagnostics log capture & `restartServer` | Modify | <= 145 |
| `apps/desktop/src/server/customizations/mcp-stdio-session.helper.ts` | Stdio transport stderr capture into diagnostics ring buffer | Modify | <= 180 |
| `apps/desktop/src/server/customizations/mcp-execution.helper.ts` | Scope-aware pool selection, Vault ref resolution, OAuth token lookup, diagnostics wiring | Modify | <= 195 |
| `apps/desktop/src/server/customizations/mcp-oauth-store.ts` | Encrypted `mcp_oauth_tokens` table in `global.db` via `VaultEnclave` | Add | <= 140 |
| `apps/desktop/src/server/customizations/mcp-oauth-service.ts` | OAuth 2.1 discovery, S256 PKCE, single-use `state` nonces, token exchange & refresh | Add | <= 195 |
| `apps/desktop/src/server/http/mcp-oauth-route.ts` | Loopback `GET /api/mcp/oauth/callback` handler returning strict-CSP HTML | Add | <= 95 |
| `apps/desktop/src/server/http/control-plane-server.ts` | Mount `/api/mcp/oauth/callback` before `isProtectedApiPath` check | Modify | <= 198 |
| `apps/desktop/src/server/workspace/workspace-runtime.ts` | Pass shared daemon `globalMcpPool`, `mcpDiagnostics`, `mcpOAuth`, `globalVault`, `workspaceId` | Modify | <= 185 |
| `apps/desktop/src/server/workspace/workspace-bootstrap.ts` | Construct & dispose daemon-level `globalMcpPool`, `mcpDiagnostics`, `mcpOAuth` | Modify | <= 190 |
| `apps/desktop/src/server/ipc/mcp-ipc-handlers.ts` | Import Wizard, diagnostics, logs, and restart IPC handlers | Modify | <= 170 |
| `apps/desktop/src/server/ipc/mcp-vault-ipc-handlers.ts` | Vault secrets, workspace trust/allowlist, plaintext migration, OAuth IPC handlers | Add | <= 170 |
| `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts` | Register `mcp-vault-ipc-handlers.ts` routes | Modify | <= 185 |
| `apps/desktop/src/ipc/harness-contracts.ts` | Extended `McpServerUpsertInput` (`perWorkspace`, `approvalPolicy`, `oauth`) & catalog status fields | Modify | <= 198 |
| `apps/desktop/src/ipc/workbench-contracts.ts` | New Phase 2 MCP/Vault/Trust/OAuth IPC channel types | Modify | <= 185 |
| `apps/desktop/src/preload/preload-bridge.ts` | Allowlist Phase 2 IPC channels in `ALLOWED_DESKTOP_IPC_CHANNELS` | Modify | <= 145 |
| `apps/desktop/src/server/turns/mcp-eager-tools.helper.ts` | Deterministic sorted session `eager` MCP tools (`mcp__<server>__<tool>`) + `<turn_context>` instructions formatter | Add | <= 165 |
| `apps/desktop/src/server/turns/mcp-approval-policy.helper.ts` | Annotation-aware `ask-all` / `auto-read-only` / `allow-all` + `pinTools` drift gate | Add | <= 130 |
| `apps/desktop/src/server/turns/agent-tools-schemas.helper.ts` | Add `get_mcp_prompt` tool schema | Modify | <= 180 |
| `apps/desktop/src/server/turns/agent-tools-defs.ts` | Include `get_mcp_prompt` in `PROJECT_TOOLS` and `IMPROMPTU_TOOLS` | Modify | <= 110 |
| `apps/desktop/src/server/turns/agent-tools-mcp.helper.ts` | Add `runGetMcpPrompt` and eager tool execution helper | Modify | <= 175 |
| `apps/desktop/src/server/turns/agent-tools-executor.ts` | Execute `get_mcp_prompt` & `mcp__*` eager tools with annotation-aware approval policy | Modify | <= 195 |
| `apps/desktop/src/server/turns/agent-turn-runner.ts` | Session-locked `eager` MCP tools per `scopeKey` | Modify | <= 198 |
| `apps/desktop/src/server/turns/agent-turn-fallback.ts` | Inject compact active MCP `instructions` strictly into `<turn_context>` | Modify | <= 198 |
| `apps/desktop/src/ui/components/composer-palette-items.js` | Surface `/mcp:<serverId>:<promptName>` slash commands in composer palette | Modify | <= 160 |
| `apps/desktop/src/ui/components/harness-composer.js` | Handle `/mcp:<server>:<prompt>` expansion via `mcp:getPrompt` | Modify | <= 198 |
| `apps/desktop/src/ui/components/mcp-import-wizard-modal.js` | Multi-host scan + raw JSON paste Import Wizard modal | Add | <= 185 |
| `apps/desktop/src/ui/components/mcp-vault-secrets-modal.js` | Named Vault secrets CRUD + workspace trust & key allowlist modal | Add | <= 185 |
| `apps/desktop/src/ui/components/mcp-diagnostics-modal.js` | Health status, Restart, DLP-scrubbed logs viewer & OAuth Sign-In/Disconnect modal | Add | <= 185 |
| `apps/desktop/src/ui/components/mcp-registry-panel.js` | Health badges, Import Wizard / Vault Secrets buttons, Restart/Logs/OAuth & trust banners | Modify | <= 198 |
| `apps/desktop/src/ui/components/mcp-skill-modals.js` | `approvalPolicy`, `perWorkspace`, OAuth config, `${vault:KEY}` hint in server modal | Modify | <= 198 |
| `apps/cli/src/commands/mcp-import-wizard.helper.ts` | CLI `matrix mcp import/status/logs/restart` handlers | Add | <= 155 |
| `apps/cli/src/commands/mcp-import.cmd.ts` | Dispatch new `matrix mcp` subcommands | Modify | <= 175 |

---

## Task 1: Remove Stubs & Passive Host Scanning; Build Multi-Host Import Wizard

**Files:**
- Modify: `apps/desktop/src/server/customizations/mcp-registry.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-host-discovery.helper.ts`
- Add: `apps/desktop/src/server/customizations/mcp-import-wizard.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-registry-service.ts`
- Modify: `apps/desktop/src/server/ipc/mcp-ipc-handlers.ts`
- Modify: `apps/desktop/src/ipc/harness-contracts.ts`
- Modify: `apps/desktop/src/ipc/workbench-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts`
- Modify: `apps/desktop/tests/phase4-mcp-registry.test.ts`
- Modify: `apps/desktop/tests/agenda-caps-mcp-impromptu.test.ts`
- Test: `apps/desktop/tests/phase2-mcp-import-wizard.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-import-wizard.test.ts`)**
  - Test 1: Fresh `McpRegistryService(ws, { homeDir, mcpGlobalPath })` with an empty `~/.matrix/mcp.json` and populated `~/.gemini/antigravity/mcp_config.json` + `~/.claude.json` returns `[]` from `listCatalog()` (no `CORE_MCP_SERVERS` stubs, no passive host scanning).
  - Test 2: Explicit `scanImportSources({ homeDir, workspaceDir })` discovers candidates from mocked `claude-desktop`, `cursor`, `vscode`, `codex` (`.codex/config.toml` / `.json`), and `antigravity` configs with secret-env detection flags.
  - Test 3: `parseRawMcpJson(raw)` accepts `{ "mcpServers": { ... } }` and VS Code `{ "servers": { ... } }`, returning normalized `McpServerUpsertInput[]` candidates.
  - Test 4: `importSelectedMcpServers(registry, candidates, { scope: 'global' })` writes only selected servers into `~/.matrix/mcp.json` cleanly.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-import-wizard.test.ts`
  - Expected: FAIL (`scanImportSources` / `parseRawMcpJson` / `importSelectedMcpServers` not yet exported, and `listCatalog()` still contains legacy stubs/host servers).

- [ ] **Step 3: Implement Task 1 modules & update legacy tests**
  - In `mcp-registry.helper.ts`:
    - Delete `CORE_MCP_SERVERS` completely.
    - Restrict `McpRegistryScope` to `'global' | 'workspace'` and `McpApprovalPolicy` to `'ask-all' | 'auto-read-only' | 'allow-all'`.
    - Add `perWorkspace?: boolean`, `approvalPolicy?: McpApprovalPolicy`, `oauth?: McpOAuthConfig` to `McpStoredServerConfig` / `McpServerCatalogItem` / `McpServerUpsertInput`.
  - In `mcp-host-discovery.helper.ts`:
    - Remove passive `discoverHostMcpServers` auto-merge helpers if unused, and implement multi-host candidate discovery `discoverImportHostConfigs({ homeDir, workspaceDir, platform })` reading (when present):
      - `antigravity`: `~/.gemini/antigravity/mcp_config.json`
      - `claude-desktop`: `%APPDATA%/Claude/claude_desktop_config.json` (win32), `~/Library/Application Support/Claude/claude_desktop_config.json` (darwin), `~/.config/Claude/claude_desktop_config.json` (linux), plus `~/.claude.json`
      - `cursor`: `~/.cursor/mcp.json` and `<ws>/.cursor/mcp.json`
      - `vscode`: `<ws>/.vscode/mcp.json` (`servers` object)
      - `codex`: `~/.codex/config.json` / `~/.codex/config.toml` (`[mcp_servers.<id>]` basic parser)
  - In `mcp-import-wizard.helper.ts`:
    - Export `scanImportSources`, `parseRawMcpJson`, and `importSelectedMcpServers` returning candidate previews (`source`, `serverId`, `transport`, `command`, `args`, `url`, `envKeys`, `hasInlineSecrets`, `alreadyConfigured`).
  - In `mcp-registry-service.ts`:
    - Remove `CORE_MCP_SERVERS` and passive `discoverHostMcpServers()` calls from `loadMerged()`.
  - Add IPC channels `mcp:scanImportSources`, `mcp:parseImportJson`, `mcp:importServers` across `harness-contracts.ts`, `workbench-contracts.ts`, `preload-bridge.ts`, and `mcp-ipc-handlers.ts`.
  - Update `apps/desktop/tests/phase4-mcp-registry.test.ts` and `apps/desktop/tests/agenda-caps-mcp-impromptu.test.ts` to seed explicit servers in `mcp.json` / mock fixtures instead of asserting `builtin` or passive `antigravity` auto-discovery.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-import-wizard.test.ts apps/desktop/tests/phase4-mcp-registry.test.ts apps/desktop/tests/agenda-caps-mcp-impromptu.test.ts; npm run check:modularity`
  - Expected: All 3 suites PASS, `0` modularity violations.

- [ ] **Step 5: Verify clean status for controller commit**
  - Ensure all modified/added files are saved cleanly and ready for controller `git add -A; git commit`.

---

## Task 2: Vault-Backed `${vault:KEY_NAME}` Secrets, Workspace Trust & Per-Workspace Vault Allowlist

**Files:**
- Add: `apps/desktop/src/server/registry/global-vault-secrets.ts`
- Modify: `apps/desktop/src/server/registry/global-vault-store.ts`
- Add: `apps/desktop/src/server/customizations/mcp-vault-secrets.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-registry-service.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-execution.helper.ts`
- Add: `apps/desktop/src/server/ipc/mcp-vault-ipc-handlers.ts`
- Modify: `apps/desktop/src/server/ipc/workbench-ipc-handlers.ts`
- Modify: `apps/desktop/src/ipc/workbench-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts`
- Test: `apps/desktop/tests/phase2-mcp-vault-trust.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-vault-trust.test.ts`)**
  - Test 1: `GlobalVaultSecretsStore` seals named secrets (`GITHUB_TOKEN`) via `VaultEnclave` in `global.db`, lists metadata (`keyName`, `hint`, `updatedAt`) without plaintext, and registers plaintext into `DlpSecretFirewall`.
  - Test 2: `McpRegistryService.upsertServer` rejects plaintext secrets in `env` or `headers` (e.g., `ghp_...`, `sk-...`, `Bearer ...` literal) unless written as `${vault:KEY_NAME}`, while `migratePlaintextSecretsToVault` moves existing plaintext entries into `GlobalVaultSecretsStore` and rewrites `mcp.json` with `${vault:...}`.
  - Test 3: `resolveVaultRefsForServer` succeeds for `scope: 'global'` servers without workspace allowlist; for `scope: 'workspace'` servers it FAILS CLOSED if workspace is untrusted OR if referenced key is not in `workspace_vault_allowlist` (default empty), and SUCCEEDS once both workspace trust and key allowlist entry are granted.
  - Test 4: Resolved secret never persists to disk and any echoed secret in MCP tool output is redacted by `DlpSecretFirewall`.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-vault-trust.test.ts`
  - Expected: FAIL (`GlobalVaultSecretsStore` / `mcp-vault-secrets.helper.ts` not found).

- [ ] **Step 3: Implement Vault secrets, trust gate, and allowlist**
  - In `global-vault-secrets.ts`:
    - Create tables `vault_secrets (key_name TEXT PRIMARY KEY, encrypted_value BLOB NOT NULL, hint TEXT NOT NULL, updated_at TEXT NOT NULL)`, `workspace_trust (workspace_dir TEXT PRIMARY KEY, trusted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`, and `workspace_vault_allowlist (workspace_dir TEXT NOT NULL, key_name TEXT NOT NULL, granted_at TEXT NOT NULL, PRIMARY KEY (workspace_dir, key_name))`.
    - Hydrate active `vault_secrets` into `DlpSecretFirewall` on boot and upon `setSecret`, `deleteSecret` safely updates/clears.
  - In `global-vault-store.ts`: instantiate `secrets: GlobalVaultSecretsStore` on `GlobalVaultStore`.
  - In `mcp-vault-secrets.helper.ts`:
    - Export `VAULT_REF_RE = /\$\{vault:([A-Za-z0-9_.-]{1,64})\}/g`.
    - Export `detectPlaintextSecretsInConfig(cfg)` to block literal tokens in `env` / `headers` on save (allowing `${vault:...}` and non-secret literals or `envKeys`).
    - Export `resolveVaultRefsForServer({ server, scope, workspaceDir, vaultSecrets, dlpFirewall })` checking `vaultSecrets.isWorkspaceTrusted(workspaceDir)` and `vaultSecrets.isKeyAllowedForWorkspace(workspaceDir, keyName)` when `scope === 'workspace'`.
    - Export `migratePlaintextSecretsToVault({ registry, vaultSecrets, dlpFirewall })` for existing `mcp.json` files.
  - Wire into `mcp-registry-service.ts`, `mcp-execution.helper.ts`, `mcp-vault-ipc-handlers.ts`, `workbench-ipc-handlers.ts`, `workbench-contracts.ts`, `preload-bridge.ts`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-vault-trust.test.ts apps/desktop/tests/phase4-mcp-registry.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 3: Scope-Aware Daemon Pooling, Persistent Streamable HTTP Sessions & Diagnostics

**Files:**
- Add: `apps/desktop/src/server/customizations/mcp-http-pool.helper.ts`
- Add: `apps/desktop/src/server/customizations/mcp-diagnostics.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-stdio-session.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-session-pool.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-client-http.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-execution.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-registry-service.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-runtime.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-bootstrap.ts`
- Modify: `apps/desktop/src/server/ipc/mcp-ipc-handlers.ts`
- Modify: `apps/desktop/src/ipc/workbench-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts`
- Modify: `apps/desktop/tests/phase4-mcp-pool.test.ts`
- Test: `apps/desktop/tests/phase2-mcp-pooling-diagnostics.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-pooling-diagnostics.test.ts`)**
  - Test 1: Two workspaces open in `WorkspaceRuntimePool` sharing a daemon-level `globalPool`: a `scope: 'global'` stdio MCP server spawns **once** and stays `connected` when Workspace A closes (`pool.closeWorkspace(wsA)`), whereas a `scope: 'workspace'` server or `scope: 'global', perWorkspace: true` server uses a workspace-scoped pool and is disposed when Workspace A closes.
  - Test 2: Mock Streamable HTTP MCP server returning `Mcp-Session-Id: sess-123` on `initialize`: consecutive `callTool` / `inspectServer` calls reuse `sess-123` without re-initializing, handle `404` session expiry by re-initializing cleanly, and send `DELETE` on `dispose()` / `restartServer()`.
  - Test 3: Stdio `stderr` output containing a registered Vault secret is scrubbed by `DlpSecretFirewall` before entering the 200-line diagnostics ring buffer; `mcp:getDiagnostics`, `mcp:getLogs`, and `mcp:restartServer` work end-to-end; health state transitions (`connected`, `error`, `stopped`) emit `mcp.status` on `DaemonEventBus`.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-pooling-diagnostics.test.ts`
  - Expected: FAIL (`mcp-http-pool.helper.ts` / `mcp-diagnostics.helper.ts` not found).

- [ ] **Step 3: Implement scope-aware pooling, HTTP session pool & diagnostics**
  - `mcp-diagnostics.helper.ts`: track per-`(poolKey, serverId)` status (`connected | auth_required | error | stopped`), `lastError`, `lastCheckedAt`, `pid`/`sessionId`, and a bounded 200-entry ring buffer of DLP-scrubbed stderr/protocol log entries; emit `mcp.status` on `DaemonEventBus`.
  - `mcp-http-pool.helper.ts`: cache `Mcp-Session-Id` + `serverInfo`/`capabilities`/`instructions` keyed by `${poolKey}::${serverId}`, deduplicate concurrent `initialize` calls, handle `404` (session expired -> clear & re-init once), and send HTTP `DELETE` on dispose/restart.
  - Update `mcp-stdio-session.helper.ts` & `mcp-session-pool.helper.ts`: attach `child.stderr` line listener -> `diagnostics.appendLog(...)`, support `restartServer(serverId)` closing both stdio & HTTP sessions cleanly.
  - Update `mcp-execution.helper.ts`, `mcp-registry-service.ts`, `workspace-runtime.ts`, `workspace-bootstrap.ts`: construct daemon-level `globalMcpPool` + `globalMcpHttpPool` + `mcpDiagnostics` once in `bootstrapWorkspaceControlPlane`; pass them into every `WorkspaceRuntime` (plus `workspaceId` & `globalVault`). Route `scope === 'global' && !server.perWorkspace` to the shared global pool and everything else to the workspace's own pool. `WorkspaceRuntime.close()` disposes ONLY the workspace's pool; daemon shutdown disposes `globalMcpPool`.
  - Expose `mcp:getDiagnostics`, `mcp:getLogs`, `mcp:restartServer` in `mcp-ipc-handlers.ts`, `workbench-contracts.ts`, `preload-bridge.ts`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-pooling-diagnostics.test.ts apps/desktop/tests/phase4-mcp-pool.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 4: OAuth 2.1 + PKCE Loopback Flow for Remote HTTP/SSE MCPs

**Files:**
- Add: `apps/desktop/src/server/customizations/mcp-oauth-store.ts`
- Add: `apps/desktop/src/server/customizations/mcp-oauth-service.ts`
- Add: `apps/desktop/src/server/http/mcp-oauth-route.ts`
- Modify: `apps/desktop/src/server/http/control-plane-server.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-client-http.helper.ts`
- Modify: `apps/desktop/src/server/customizations/mcp-execution.helper.ts`
- Modify: `apps/desktop/src/server/workspace/workspace-bootstrap.ts`
- Modify: `apps/desktop/src/server/ipc/mcp-vault-ipc-handlers.ts`
- Modify: `apps/desktop/src/ipc/workbench-contracts.ts`
- Modify: `apps/desktop/src/preload/preload-bridge.ts`
- Test: `apps/desktop/tests/phase2-mcp-oauth.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-oauth.test.ts`)**
  - Spin up a local mock OAuth 2.1 Authorization Server (`.well-known/oauth-authorization-server`, `/authorize`, `/token` validating S256 PKCE `code_verifier`) and a mock Streamable HTTP MCP server requiring `Bearer` tokens (returning `401` with `WWW-Authenticate` when unauthenticated/expired).
  - Test 1: `startOAuth(serverId)` returns an `authorizationUrl` with `code_challenge`, `code_challenge_method=S256`, `state`, and `redirect_uri=http://127.0.0.1:<port>/api/mcp/oauth/callback`.
  - Test 2: Hitting `GET /api/mcp/oauth/callback?code=...&state=...` without a Matrix daemon Bearer token succeeds (validating single-use `state`), exchanges `code` + `code_verifier`, seals `access_token` + `refresh_token` in `global.db` via `VaultEnclave`, and returns strict-CSP HTML without leaking tokens.
  - Test 3: Replaying the same `state` or sending an unknown `state` returns HTTP `400`.
  - Test 4: Near-expiry token automatically refreshes via `refresh_token`; `401` with invalid refresh marks diagnostics `auth_required`; `disconnectOAuth` wipes encrypted tokens and closes HTTP session.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-oauth.test.ts`
  - Expected: FAIL (`mcp-oauth-service.ts` / `/api/mcp/oauth/callback` not found).

- [ ] **Step 3: Implement OAuth 2.1 + PKCE & loopback route**
  - `mcp-oauth-store.ts`: `mcp_oauth_tokens (token_key TEXT PRIMARY KEY, server_id TEXT NOT NULL, workspace_id TEXT, encrypted_tokens BLOB NOT NULL, expires_at TEXT, scope TEXT, updated_at TEXT NOT NULL)` in `global.db` using `VaultEnclave` + `DlpSecretFirewall`.
  - `mcp-oauth-service.ts`:
    - Discover OAuth metadata (`/.well-known/oauth-protected-resource` -> `/.well-known/oauth-authorization-server`) or use explicit `oauth` endpoints from server config.
    - Generate PKCE `code_verifier` (32 random bytes base64url) + `code_challenge` (SHA-256 base64url) and cryptographic 24-byte `state` stored in an in-memory `Map<string, PendingOAuthFlow>` with 10-minute TTL.
    - `handleCallback(url)`: delete `state` atomically on read (single-use), verify not expired, exchange code for tokens, seal into `McpOAuthStore`, emit `mcp.status` (`connected`), return HTML confirmation.
    - `getValidAccessToken(...)` (refreshing if within 60s of `expiresAt`), `disconnect(...)`.
  - `mcp-oauth-route.ts` + `control-plane-server.ts`: mount `GET /api/mcp/oauth/callback` BEFORE `isProtectedApiPath` check, with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'` and no token output.
  - Wire Bearer injection & `401 -> auth_required` handling into `mcp-client-http.helper.ts`, `mcp-execution.helper.ts`, `mcp-vault-ipc-handlers.ts` (`mcp:startOAuth`, `mcp:getOAuthStatus`, `mcp:disconnectOAuth`), and `workspace-bootstrap.ts`.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-oauth.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 5: Protocol Completeness (`get_mcp_prompt`, Session-Locked `eager` Tools, `<turn_context>` Instructions & `/mcp:` Slash Commands)

**Files:**
- Add: `apps/desktop/src/server/turns/mcp-eager-tools.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-schemas.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-defs.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-mcp.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-executor.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-runner.ts`
- Modify: `apps/desktop/src/server/turns/agent-turn-fallback.ts`
- Modify: `apps/desktop/src/ui/components/composer-palette-items.js`
- Modify: `apps/desktop/src/ui/components/harness-composer.js`
- Test: `apps/desktop/tests/phase2-mcp-protocol-agent.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-protocol-agent.test.ts`)**
  - Test 1: `getModeToolDefinitions('project')` and `getModeToolDefinitions('impromptu')` include `get_mcp_prompt`, and `executeAgentTool` runs `get_mcp_prompt` returning DLP-scrubbed prompt messages.
  - Test 2: `buildSessionEagerMcpTools` returns sorted `mcp__<sanitizedServer>__<sanitizedTool>` definitions only for enabled `mode: 'eager'` servers/tools, and `AgentTurnRunner` locks that tool array per `scopeKey` across consecutive turns in the same session (even if registry refreshes mid-session) so LLM tool schema prefix stays deterministic.
  - Test 3: `buildAgentMessages` keeps `messages[0].content` byte-identical regardless of active MCP server `instructions`, and places compact active MCP `instructions` inside `<turn_context>` on the `user` message.
  - Test 4: `buildSlashItems` surfaces `/mcp:<serverId>:<promptName>` entries from cached `mcpServers` prompts, and `harness-composer.js` submits expanded prompt text via `mcp:getPrompt` (or attaches resolved prompt cleanly).

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-protocol-agent.test.ts`
  - Expected: FAIL (`mcp-eager-tools.helper.ts` missing, `get_mcp_prompt` missing).

- [ ] **Step 3: Implement protocol completeness & prefix-cache-safe agent wiring**
  - Add `get_mcp_prompt` schema (`serverId`, `name`, `arguments?`) in `agent-tools-schemas.helper.ts` + `agent-tools-defs.ts`, and `runGetMcpPrompt` in `agent-tools-mcp.helper.ts`.
  - In `mcp-eager-tools.helper.ts`:
    - Build sorted `NormalizedToolDefinition[]` for enabled `mode === 'eager'` servers (`mcp__<serverSlug>__<toolSlug>` with collision-safe mapping table `Map<string, { serverId: string; toolName: string }>`).
    - Build `formatActiveMcpInstructions(mcpRegistry, wsSettings, mentionedServerIds)` capped at `<= 2000` chars.
  - In `agent-turn-runner.ts`: cache locked eager tool definitions + name map in `sessionEagerToolsByScope: Map<string, ...>` per `scopeKey`, pass `[...baseTools, ...eagerTools]` to `chatStream`, and pass the eager name map into `ToolExecContext`.
  - In `agent-tools-executor.ts`: dispatch `get_mcp_prompt` and any `mcp__*` eager tool call (mapping back to `serverId` + `toolName` -> `runCallMcpTool`).
  - In `agent-turn-fallback.ts`: append `MCP Server Instructions:\n...` into `turnContext` (`<turn_context>`) only — NEVER into `sys` (`messages[0]`).
  - In `composer-palette-items.js` & `harness-composer.js`: append `/mcp:<serverId>:<prompt.name>` items in `buildSlashItems` and handle `/mcp:...` in `triggerSubmit` by calling `mcp:getPrompt` and inserting/submitting the rendered prompt text.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-protocol-agent.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 6: Annotation-Aware Approval Policies & Anti-Rug-Pull Integration

**Files:**
- Add: `apps/desktop/src/server/turns/mcp-approval-policy.helper.ts`
- Modify: `apps/desktop/src/server/turns/turn-runner-helpers.ts`
- Modify: `apps/desktop/src/server/turns/folder-permission.helper.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-executor.ts`
- Modify: `apps/desktop/src/server/turns/agent-tools-mcp.helper.ts`
- Test: `apps/desktop/tests/phase2-mcp-approval-policy.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-approval-policy.test.ts`)**
  - Test 1: Workspace `codeExec: 'deny'` ALWAYS blocks MCP tool calls regardless of per-server `approvalPolicy`.
  - Test 2: `approvalPolicy: 'ask-all'` (default) requires interactive approval even for `readOnlyHint: true` tools when `codeExec !== 'allow'`; `auto-read-only` auto-approves ONLY when `pinnedTool.annotations?.readOnlyHint === true` and `destructiveHint !== true`, prompting when `destructiveHint === true` or annotations are absent; `allow-all` auto-approves non-drifted tools when `codeExec !== 'deny'`.
  - Test 3: ADR D12 SHA-256 `pinTools` hash drift ALWAYS fails/requires explicit re-approval (`reapprove: true`) even when `approvalPolicy === 'allow-all'` or `codeExec === 'allow'`.
  - Test 4: Works identically for both `call_mcp_tool` and eager `mcp__*` calls, surfacing `[read-only]` / `[destructive]` annotation hint in `targetPreview`.

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-approval-policy.test.ts`
  - Expected: FAIL (`mcp-approval-policy.helper.ts` not found).

- [ ] **Step 3: Implement annotation-aware approval evaluation**
  - In `mcp-approval-policy.helper.ts`: implement `resolveMcpToolApprovalDecision({ server, pinnedTool, wsSettings })` returning `{ mode: 'deny' | 'allow' | 'ask', reason?: string, riskHint?: string }`.
  - Thread server + pinnedTool lookup (for `call_mcp_tool` and `mcp__*`) into `agent-tools-executor.ts` and `folder-permission.helper.ts` / `turn-runner-helpers.ts` so `auto-read-only` / `allow-all` / `ask-all` govern `ToolApprovalBroker` prompting while `codeExec: 'deny'` and ADR D12 `pinTools` hash-drift checks remain fail-closed.

- [ ] **Step 4: Run tests and modularity check**
  - Run: `node --test apps/desktop/tests/phase2-mcp-approval-policy.test.ts apps/desktop/tests/phase4-mcp-registry.test.ts; npm run check:modularity`
  - Expected: PASS, `0` modularity violations.

---

## Task 7: Matrix-Native MCP Manager UI & CLI Parity

**Files:**
- Add: `apps/desktop/src/ui/components/mcp-import-wizard-modal.js`
- Add: `apps/desktop/src/ui/components/mcp-vault-secrets-modal.js`
- Add: `apps/desktop/src/ui/components/mcp-diagnostics-modal.js`
- Modify: `apps/desktop/src/ui/components/mcp-registry-panel.js`
- Modify: `apps/desktop/src/ui/components/mcp-skill-modals.js`
- Add: `apps/cli/src/commands/mcp-import-wizard.helper.ts`
- Modify: `apps/cli/src/commands/mcp-import.cmd.ts`
- Test: `apps/desktop/tests/phase2-mcp-ui-cli.test.ts`

- [ ] **Step 1: Write the failing test (`apps/desktop/tests/phase2-mcp-ui-cli.test.ts`)**
  - Test 1: `renderMcpRegistryPanel` renders live health badges (`connected` / `auth_required` / `error`), Import Wizard button, Vault Secrets button, Restart / Logs / OAuth actions, and plaintext-migration / workspace-trust banners when flagged.
  - Test 2: CLI `runMatrixMcpCommand` supports `matrix mcp import <source|json>`, `matrix mcp status`, `matrix mcp logs <serverId>`, and `matrix mcp restart <serverId>` (`--json` and formatted table output).

- [ ] **Step 2: Run the failing test to confirm TDD red state**
  - Run: `node --test apps/desktop/tests/phase2-mcp-ui-cli.test.ts`
  - Expected: FAIL (`mcp import` / `status` / `logs` / `restart` and new UI controls missing).

- [ ] **Step 3: Implement UI modals, panel upgrades & CLI parity**
  - `mcp-import-wizard-modal.js`: scan hosts (`mcp:scanImportSources`) + raw JSON paste (`mcp:parseImportJson`), checkbox selection, target scope (`global` / `workspace`), secret-migration toggle (`mcp:importServers`).
  - `mcp-vault-secrets-modal.js`: create/update/delete named Vault secrets (`vault:setSecret`, `vault:listSecrets`, `vault:deleteSecret`) + workspace trust toggle (`workspace:setTrust`) + per-workspace Vault key allowlist checkboxes (`workspace:setVaultAllowlist`).
  - `mcp-diagnostics-modal.js`: show health badge, transport/pool scope, Restart button (`mcp:restartServer`), DLP-scrubbed stderr/protocol log viewer (`mcp:getLogs`), and OAuth Sign-In / Reconnect / Disconnect controls (`mcp:startOAuth`, `mcp:getOAuthStatus`, `mcp:disconnectOAuth`).
  - Update `mcp-registry-panel.js` and `mcp-skill-modals.js` (keep both `<= 200` LOC!): add `approvalPolicy`, `perWorkspace`, `${vault:KEY_NAME}` reference helper, health badges, and banner actions.
  - Update `apps/cli/src/commands/mcp-import.cmd.ts` + `apps/cli/src/commands/mcp-import-wizard.helper.ts` for `import`, `status`, `logs`, `restart`.

- [ ] **Step 4: Run full Phase 2 & monorepo verification**
  - Run: `npm run check:modularity`
  - Run: `npm test`
  - Expected: `npm run check:modularity` exits `0` (`0` files over 200 LOC, `0` forbidden SDK imports) and ALL test suites in `npm test` pass (`0` failed, `0` skipped).
