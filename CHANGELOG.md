# Changelog

All notable changes to Matrix are documented in this file. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-28

### Added
- **14 Provider Adapters:** Anthropic, Google Gemini, OpenAI, OpenRouter, Groq, DeepSeek, xAI, Mistral, Together, Cerebras, Ollama, LM Studio, llama.cpp, and vLLM with non-chat/media-gen discovery filtering, OpenRouter `reasoning_details` replay, and Mistral message normalization.
- **OS Keychain Vault v2:** Cross-process key storage using Windows DPAPI, macOS Login Keychain (`security`), and Linux `libsecret` (with `0600` fallback warning) plus automatic zero-data-loss migration from legacy v1 keys (`global-pre-vault-v2.db` backup).
- **Bundled Desktop Packaging:** `esbuild` production pipeline (`dist/`), SHA-256 verified Node `24.13.1` runtime in `extraResources`, all 7 hardened Electron Fuses, and cross-platform installer configs (Windows NSIS, macOS DMG, Linux AppImage).
- **Hybrid Forged Warm-Gold Icons:** Candidate 2 unifying-ring master icon set across Windows, macOS, Linux, tray, favicon, and in-app branding.
- **Update Notifier & Release Overview:** Zero-dependency `ReleaseNotifierService` polling `releases.json` (with GitHub Releases fallback, 12h cache, no telemetry), statusbar update badge, and "What's New" modal.
- **Pre-Upgrade DB Backups & Staged Rollback:** Automatic `VACUUM INTO` snapshots of `global.db` on version changes (retains last 5) with SQLite integrity verification and restart-time restore.
- **DLP-Scrubbed Bug Reporting:** In-app diagnostic bundle generator and pre-filled GitHub Issue Forms (`config.yml`, `bug_report.yml`, `feature_request.yml`).
- **Automations & Swarm Hardening:** Hybrid cron (`CRON_TZ`) + manual + webhook automations with per-step `thinkingLevel`, `Continue in Chat` handoff, unattended fail-closed sandboxing, and redesigned Swarm Mission Control.
- **Cross-Impact API / SDK / CLI Sync:** Unified `MATRIX_VERSION` (`1.0.0`) and `MATRIX_APP_ID` (`matrix.agent.harness`), `/api/v1/plugins*` OpenAPI specs, expanded SDK automation/plugin methods, daemon proxy routing for `vendor/model`, and CLI `--version`.
- **Vault Rotation & Release Hardening:** Write-only **Replace Key** rotation and targeted UI tooltips in Vault/Settings views, macOS DMG mount + bundled daemon CI smoke test with symlink-safe entrypoint resolution, static AppImage toolset `1.0.3`, and full uninstall data cleanup documentation.

### Changed
- Removed all 49 legacy `DEV_COMPAT(MX-141)` `impromptu` compatibility aliases in favor of `quick_chat` / `--quick-chat`.
- Broadened `domain-guard` to block all `global-*.db` backup snapshots and `vault.key` files from agent access.
