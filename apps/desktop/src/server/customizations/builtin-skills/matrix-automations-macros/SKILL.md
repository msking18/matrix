---
name: matrix-automations-macros
description: Author and run YAML automations and macros in Matrix (.matrix/automations/*.yaml and .matrix/macros/*.yaml) with shell, agent, subagent, and mcp steps.
---

# Matrix Automations & Macros

Use this skill when building repeatable workflows, scheduled automations, or one-click macros in Matrix.

## 1. Storage Locations
- **Workspace automations:** `<workspaceDir>/.matrix/automations/<id>.yaml`
- **Workspace macros:** `<workspaceDir>/.matrix/macros/<id>.yaml`
- **Global automations/macros:** `~/.matrix/automations/` and `~/.matrix/macros/`

## 2. YAML Workflow Schema
```yaml
id: lint-and-summarize
name: "Lint & Summarize Diff"
kind: automation # or macro
scope: workspace # or global
description: "Runs project checks and summarizes git status."
isolation: shared # shared | read-only | worktree
maxBudgetUsd: 0.5
maxSteps: 5
steps:
  - id: step-1
    kind: shell
    when: always
    command: "git status"
  - id: step-2
    kind: subagent
    when: always
    role: reviewer
    provider: gemini
    modelId: gemini-2.5-flash
    prompt: "Summarize the current git status and any risks concisely."
```

## 3. Step Kinds & Execution Modes
- `shell`: Classified by `@matrix/sandbox` AST gate (`DEFAULT_APPROVED_SHELL_PREFIXES` auto-approves safe read/test commands).
- `agent` / `subagent`: Dispatches via `AgentTurnRunner` with `role` (`planner` | `coder` | `reviewer`) and optional `provider`/`modelId`.
- `mcp`: Invokes a configured MCP server tool (`serverId`, `toolName`, `arguments`).
- **Global automations without an open workspace:** Controlled by `globalAutomationNoWorkspaceMode` (`quick_chat` | `require_workspace`).

## 4. Invoking & Testing
- **In chat:** Type `/auto:<id>` or `/macro:<id>` in the Node Harness composer.
- **Via CLI:**
  - `matrix automation list` / `matrix macro list`
  - `matrix automation run <id>` / `matrix macro run <id>`
