---
name: matrix-automations-macros
description: Author, schedule, and run YAML automations and macros in Matrix (.matrix/automations/*.yaml and .matrix/macros/*.yaml) with shell, agent, subagent, and mcp steps, IANA timezone cron schedules, fail-closed unattended execution, and Runs Inbox handoff.
---

# Matrix Automations & Macros

Use this skill when building repeatable workflows, scheduled prompts, cron automations, or one-click macros in Matrix.

## 1. Storage Locations
- **Workspace automations:** `<workspaceDir>/.matrix/automations/<id>.yaml`
- **Workspace macros:** `<workspaceDir>/.matrix/macros/<id>.yaml`
- **Global automations/macros:** `~/.matrix/automations/` and `~/.matrix/macros/`

## 2. YAML Workflow Schema
```yaml
id: lint-and-summarize
name: "Lint & Summarize Diff"
kind: automation # automation | macro
scope: workspace # workspace | global
description: "Runs checks, inspects issues via MCP, and summarizes findings."
isolation: read-only # read-only | worktree | shared
maxBudgetUsd: 0.5
maxSteps: 5
inputPrompt: "Optional focus area" # shown as placeholder for {{input}}
steps:
  - id: step-1
    kind: shell
    when: always # always | on_success | on_non_empty | on_fail
    command: "git status --short"
    # background: true # optional (blocked in unattended cron mode)
  - id: step-2
    kind: mcp
    when: on_success
    serverId: github
    toolName: list_issues
    args: { state: "open" }
  - id: step-3
    kind: agent # or subagent
    when: on_non_empty
    role: reviewer # planner | coder | reviewer
    provider: gemini
    modelId: gemini-2.5-flash
    thinkingLevel: low # auto | off | low | medium | high | max
    createReviewTasks: true # optional: turns bullet items into workspace tasks
    prompt: "Summarize {{input}} from:\n{{steps.step-1.output}}\n{{steps.step-2.output}}"
```

### Template Variables
- `{{input}}` — optional runtime input string
- `{{steps.<id>.output}}` — DLP-scrubbed output from an earlier step
- `{{branch}}`, `{{git_diff}}`, `{{selected_files}}` — workspace context variables

## 3. Step Kinds & Execution Rules
- `shell`: Classified by `@matrix/sandbox` AST gate (`DEFAULT_APPROVED_SHELL_PREFIXES` auto-approves safe read/test commands). `REQUIRE_ELEVATION`, `ASK`, and `BLOCK` decisions halt as `BLOCKED`. **Do not chain or redirect commands (`&&`, `||`, `;`, `|`, `>`, `<`)** in a single `shell` step — chaining disables prefix auto-approval and triggers `BLOCKED`; split them into sequential `shell` steps (`when: on_success`) or call a single `npm run <script>`.
- `agent` / `subagent`: Always dispatched through the agent runner (no legacy shell fallback) with `role`, optional `provider`/`modelId`, optional `thinkingLevel` (`auto` | `off` | `low` | `medium` | `high` | `max`), and `maxBudgetUsd` enforcement.
- `mcp`: Invokes a configured MCP server tool using `serverId`, `toolName`, and `args` (JSON object — **not** `arguments`).
- **Global automations without an open workspace:** Controlled by `globalAutomationNoWorkspaceMode` (`quick_chat` | `require_workspace`).

## 4. Scheduled Prompts, Timezones & Unattended Security
- **Quick-create Scheduled Prompt:** In **Automation Studio**, click **Scheduled prompt** to pick a cadence (**Hourly**, **Daily**, **Weekdays**, **Weekly**, or **Custom cron**), local time, and IANA `timezone` (e.g., `Asia/Kolkata`, `America/New_York`; defaults to host OS timezone).
- **Missed-run policy:** `catch_up_once` (runs once on startup if missed) or `skip` (skips runs older than 2 minutes).
- **Fail-closed unattended cron:** Scheduled runs execute with `isUnattended: true`, enforcing `failClosed: true` and `allowDegradedHost: false` on workspace shell steps and blocking `background: true` shell steps.

## 5. Invoking, Inspecting & Continue in Chat
- **In chat:** Type `/auto:<id>` or `/macro:<id>` in the Node Harness composer.
- **Runs Inbox -> Continue in Chat:** Open **Automations -> Runs inbox** (or view a Studio Test Run card) and click **Continue in Chat** (`automations:promoteRunToChat`) to open the scrubbed run output in a writable Project DAG node or Quick Chat.
- **Via CLI:**
  - `matrix automation list` / `matrix macro list`
  - `matrix automation run <id>` / `matrix macro run <id>`
