# Phase 6 (`#2`): Matrix Plugin System Implementation Plan

**Goal:** Deliver Matrix's two-tier Plugin System — **6a** Tier 1 Declarative Bundles (manifest, SHA-256 integrity & permission gate, local/git/archive/registry install, skills/rules/MCP/roles/commands/themes, legacy Antigravity importer) and **6b** Tier 2 Sandboxed Executable Host (isolated Node child process with scoped `#3` API token, sequential fail-closed `beforeToolCall` policy hook, parallel fail-open observability hooks, custom tools/providers, and sandboxed `<iframe sandbox="allow-scripts">` UI slots).

**Spec Reference:** `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (§3, §6.6, §7).

## Tasks
1. **Task 1 (6a):** Unified `matrix-plugin.json` manifest types, SHA-256 digest helper, and `PluginsStore` (`global.db`)
2. **Task 2 (6a):** `PluginManagerService`, installer (local/git/archive/registry), workspace trust gate, and legacy Antigravity importer
3. **Task 3 (6a):** Wire Tier 1 contributions into `CustomizationsScanner` & `BootstrappedControlPlane`
4. **Task 4 (6b):** Tier 2 isolated Node child-process `PluginProcessHost` + JSON-RPC worker runner with scoped `#3` token
5. **Task 5 (6b):** Fail-closed policy hook (`beforeToolCall`), fail-open observability hooks, custom tools & providers
6. **Task 6 (6b):** `/api/v1/plugins*` REST API and sandboxed UI panel serving route
7. **Task 7:** CLI parity (`matrix plugin <list|install|enable|disable|uninstall|inspect|import-legacy>`)
8. **Task 8:** Desktop Plugins UI tab (Permission & Integrity Review + sandboxed iframe panel host) & full verification
