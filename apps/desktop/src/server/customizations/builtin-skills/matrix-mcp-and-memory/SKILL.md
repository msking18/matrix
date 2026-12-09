---
name: matrix-mcp-and-memory
description: Configure MCP servers (stdio/SSE/Streamable-HTTP, lazy/eager, approval policies, Vault secrets) and pluggable memory backends (builtin | mcp | none) in Matrix.
---

# Matrix MCP & Pluggable Memory Configuration

Use this skill when adding MCP servers, tuning MCP approval policies, or configuring a custom memory MCP server.

## 1. MCP Config Files
- **Global MCPs:** `~/.matrix/mcp.json`
- **Workspace MCPs:** `<workspaceDir>/.matrix/mcp.json` (requires workspace trust)
```json
{
  "version": 1,
  "mcpServers": {
    "my-server": {
      "transport": "stdio",
      "mode": "lazy",
      "approvalPolicy": "auto-read-only",
      "command": "node",
      "args": ["server.js"]
    }
  }
}
```
- `mode`: `"lazy"` (4 static meta-tools: `inspect_mcp_tool`, `call_mcp_tool`, `read_mcp_resource`, `get_mcp_prompt`) or `"eager"` (session-locked `mcp__<serverId>__<toolName>`).
- `approvalPolicy`: `"ask-all"` (default, safest), `"auto-read-only"` (auto-approves `readOnlyHint: true && destructiveHint !== true`), or `"allow-all"`.
- Matrix pins tool schemas via SHA-256 (`pinTools`); schema drift forces re-approval.

## 2. Pluggable Memory Backend (`memoryBackend`)
In **Settings -> Preferences -> Memory Backend** (or `memoryBackend` in Global Settings):
- `builtin` (default): Uses `.ag-memory-mcp` SQLite storage, exposes `search_memory`, `save_project_memory`, `get_file_memories`, `check_dead_ends`, `record_dead_end`, and respects `agMemoryAutoHydrate`.
- `mcp`: Disables `.ag-memory-mcp` disk initialization, built-in memory tools, and `.ag-memory-mcp` prompt directives so your own memory MCP server in `mcp.json` runs with zero split-brain competition.
- `none`: Disables built-in memory initialization and tools completely.
