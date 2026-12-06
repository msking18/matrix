# Phase 5 (`#3`): Matrix API & Event Bus Implementation Plan

**Goal:** Build Matrix's local-first (`127.0.0.1`), zero-trust Platform API & Event Bus on top of Phase 1–4 primitives: user-managed SHA-256 Scoped API Tokens, versioned `/api/v1/*` REST API + OpenAPI 3.1, scope-filtered SSE + zero-dependency RFC 6455 WebSocket `/api/v1/events`, Matrix-as-an-MCP-Server (`/api/v1/mcp` + `matrix mcp-serve`), HMAC-signed Inbound/Outbound Webhooks, Daemon-Hosted Metered LLM Proxy (`/proxy/...`), typed `@matrix/sdk`, daemon-attached CLI (`--standalone` fallback), and Settings UI for managing tokens, webhooks, and proxy settings.

**Spec Reference:** `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (§3, §6.5, §7).

## Global Invariants & Pitfalls
- **Branching:** Feature branch `feat/phase5-api-event-bus` from `master`.
- **Zero new external npm dependencies:** Node.js `>= 24.0.0` built-ins (`node:crypto`, `node:http`, `node:net`, `node:sqlite`, global `fetch`, global `WebSocket`).
- **Strict `<= 200` LOC per file:** Run `npm run check:modularity` after EVERY task.
- **Zero-trust security invariants:**
  - Raw `VaultEnclave` secrets/API keys must NEVER be readable through any `/api/v1/*`, `/api/v1/mcp`, webhook, or proxy route.
  - `/api/ipc`, `/api/daemon/shutdown`, `/api/v1/tokens*`, and `/api/v1/webhooks*` management routes MUST require the internal daemon session principal (`principal.kind === 'session'`), never external scoped API tokens.
  - External scoped tokens use SHA-256 hashing (`api_tokens` table in `~/.matrix/global.db`); raw `mtx_tok_*` token is returned ONLY once at creation.
  - Webhook secrets are encrypted via `globalRegistry.vault.enclave.sealSecret(...)` and verified with constant-time `timingSafeEqual`.
  - Inbound webhook endpoint `POST /api/v1/webhooks/:hookId` authenticates via HMAC-SHA256 (`X-Matrix-Signature-256: sha256=<hex>`).
  - All proxy/MCP/API outputs pass through `DlpSecretFirewall`.

## Tasks
1. **Task 1:** Unified `PermissionScope` Types, Scoped API Token Store & Zero-Trust Auth Resolver
2. **Task 2:** Versioned REST API (`/api/v1/*`) & OpenAPI 3.1 Spec (`/api/v1/openapi.json`)
3. **Task 3:** Scope-Filtered External Event Bus (`/api/v1/events` SSE & Zero-Dependency RFC 6455 WebSocket)
4. **Task 4:** Matrix-as-an-MCP-Server (`POST /api/v1/mcp` Streamable HTTP)
5. **Task 5:** Webhooks Store, HMAC Inbound Triggers & Outbound Event Dispatcher
6. **Task 6:** Daemon-Hosted Metered LLM Proxy (`/proxy/...`)
7. **Task 7:** Typed `@matrix/sdk` Package (`packages/sdk/`)
8. **Task 8:** Daemon-Attached CLI Parity (`matrix mcp-serve`, `matrix tokens`, `matrix webhooks`, `--standalone`)
9. **Task 9:** Desktop Settings UI ("API, Tokens & Webhooks") & Full Verification
