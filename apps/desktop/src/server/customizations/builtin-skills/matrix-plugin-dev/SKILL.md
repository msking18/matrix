---
name: matrix-plugin-dev
description: Develop, package, validate, and manage custom Tier-1 (rules/skills/automations/themes/panels) and Tier-2 (isolated Node worker + JSON-RPC + scoped API tokens) plugins in Matrix.
---

# Matrix Plugin Development

Use this skill when creating, testing, or managing custom Matrix plugins.

## 1. Plugin Tiers & Locations
- **Discovery roots:** `~/.matrix/plugins/<pluginId>/` (global) and `<workspaceDir>/.matrix/plugins/<pluginId>/` (workspace).
- **Tier 1 (Declarative):** Contributes Markdown rules, `SKILL.md` skills, YAML automations/macros, CSS themes, and HTML UI panels.
- **Tier 2 (Isolated Worker):** Runs an isolated Node child process (`plugin-process-host.ts`) with a clean environment (`createCleanProcessEnv`), scoped `#3` API token (`ApiTokensStore`), and JSON-RPC communication over stdio.

## 2. `matrix-plugin.json` Manifest Schema
Place `matrix-plugin.json` in the plugin root:
```json
{
  "id": "my-plugin",
  "name": "My Matrix Plugin",
  "version": "1.0.0",
  "tier": 1,
  "description": "Concise description",
  "contributes": {
    "rules": ["rules/my-rule.md"],
    "skills": ["skills/my-skill/SKILL.md"],
    "automations": ["automations/my-flow.yaml"],
    "hooks": ["beforeToolCall", "afterToolCall"]
  }
}
```
For Tier 2 plugins, set `"tier": 2`, `"entry": "dist/worker.js"`, and `"permissions"` using valid scopes:
`workspaces:read`, `turns:read`, `turns:write`, `tasks:read`, `tasks:write`, `swarms:read`, `swarms:write`, `mcp:invoke`, `provenance:read`, `finops:read`, `automations:trigger`, `approvals:resolve`, `proxy:invoke`, `hooks:policy`, `hooks:observe`, `tools:register`, `providers:register`, `ui:panel`.

- Valid hooks: `beforeToolCall`, `afterToolCall`, `beforeTurn`, `afterTurn`, `onTaskUpdate`, `onSwarmMessage`, `onWorkspaceOpen`.
- Paths in `entry` and `contributes` must stay contained inside the plugin directory (no leading `/` or `..` escapes).
- Active plugins undergo SHA-256 manifest digest verification (`loadPluginManifestWithDigest`).

## 3. CLI & Verification Workflow
1. Install locally: `matrix plugin install <path-or-dir>`
2. Inspect & enable: `matrix plugin inspect <id>` then `matrix plugin enable <id>`
3. Verify catalog: `matrix plugin list` (check `status: ACTIVE`)
4. Disable / uninstall: `matrix plugin disable <id>` / `matrix plugin uninstall <id>`
