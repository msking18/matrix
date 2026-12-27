# Matrix

Local-first control plane for multi-model agentic coding. One governed runtime for planning, delegating, executing, remembering, and auditing agent work across 14 provider adapters.

## Highlights (`v1.0.0`)

- **14 Provider Adapters:** Anthropic, Google Gemini, OpenAI, OpenRouter, Groq, DeepSeek, xAI, Mistral, Together, Cerebras, Ollama, LM Studio, llama.cpp, and vLLM — with non-chat/media-gen discovery filtering, OpenRouter `reasoning_details` replay, and Mistral message normalization.
- **OS Keychain Vault v2:** Cross-process encrypted key storage backed by Windows DPAPI, macOS Login Keychain (`security`), or Linux `libsecret` (with restricted `0600` keyfile fallback warning on headless systems).
- **Conversation DAG & Swarms:** Branch, rewind, compare approaches, delegate scoped sub-agents, and coordinate parallel workers in Swarm Mission Control.
- **Automations Studio:** Manual, scheduled (`CRON_TZ`), and inbound webhook workflows with per-step `thinkingLevel` overrides, `Continue in Chat` handoff, and unattended fail-closed sandboxing.
- **Tiered Sandboxing & DLP:** Tier 1 kernel / workspace-write and Tier 2 container isolation, approval gates, bidirectional DLP firewall, and `domain-guard` protection for vault databases and backups.
- **Git-Native Provenance & FinOps:** Per-line attribution stored in `refs/notes/matrix`, live cost metering, and budget caps enforced before dispatch.
- **Updates, Rollback & Diagnostics:** Zero-dependency update notifier (`releases.json` + GitHub Releases fallback), bulleted "What's New" modal, automatic pre-upgrade `global.db` backups (keeps last 5) with staged offline rollback, and DLP-scrubbed bug report bundles.

## Quick Start

### Desktop App (Recommended)

Download the self-contained installer for your platform from [GitHub Releases](https://github.com/msking18/matrix/releases):

- **Windows (x64):** `Matrix-1.0.0-win-x64.exe`
- **macOS (Apple Silicon):** `Matrix-1.0.0-arm64.dmg`
- **macOS (Intel):** `Matrix-1.0.0.dmg`
- **Linux (x64):** `Matrix-1.0.0.AppImage`

Every desktop installer bundles a SHA-256 verified Node `24.13.1` runtime — no native build tools required.

### Uninstalling & Data Cleanup

Uninstalling Matrix removes only the application binaries and shortcuts. It intentionally preserves `~/.matrix/` and the OS Keychain / DPAPI vault master key so manual version upgrades and reinstalls do not wipe your API keys, conversations, or settings.

To perform a complete wipe:

- **Windows:** Uninstall via Windows **Installed Apps**, then delete `%USERPROFILE%\.matrix` (removes both `global.db` and `vault.key.dpapi`).
- **macOS:** Delete `/Applications/Matrix.app`, delete `~/.matrix`, and run `security delete-generic-password -s matrix.agent.harness -a vault-master-key-v2`.
- **Linux:** Delete the `.AppImage`, delete `~/.matrix`, and run `secret-tool clear service matrix.agent.harness account vault-master-key-v2`.

### Development & Source Build

Requires **Node.js >= 24.0.0** and **Git**.

```bash
npm ci --ignore-scripts
npm run check:modularity
npm run check:design-tokens
npm run build:dist
npm test
```

Run the control plane or desktop app locally:

```bash
npm run dev:web       # loopback control plane at http://127.0.0.1:4173
npm run dev:desktop   # Electron workbench
npm run cli -- --help # headless CLI
```

## Monorepo Layout

```text
apps/
  desktop/    Electron workbench, loopback control plane, REST/MCP API, UI
  cli/        @matrix/cli headless runner and management commands
packages/
  llm-gateway/      14 provider adapters, discovery filtering, quirk normalization
  metering/         token accounting, cost ledger, budget enforcement
  sandbox/          Tier 1 / Tier 2 containment & checkpoints
  security-vault/   OS Keychain Vault v2, DLP firewall, domain-guard
  storage/          SQLite WAL repositories & DAG persistence
  vcs-provenance/   git notes attribution & blame engine
  sdk/              @matrix/sdk typed TypeScript client
  shared-types/     shared API types, version constants, permission scopes
```

## Security & Bug Reporting

- Report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/msking18/matrix/security/advisories/new). See [SECURITY.md](SECURITY.md).
- Report bugs using **Settings → Updates & Diagnostics → Generate & Copy Diagnostics** (DLP-scrubbed) and [GitHub Issue Forms](https://github.com/msking18/matrix/issues/new/choose).

## License

Copyright (C) 2026 Manveer Singh Kahlon

Matrix is released under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See [LICENSE](LICENSE).
