---
name: matrix-rules-authoring
description: Author and upgrade Matrix Markdown rules (.matrix/rules/*.md, ~/.matrix/rules/*.md, AGENTS.md) using optional YAML frontmatter for glob, mode, and on-demand scoping.
---

# Matrix Rules Authoring & Upgrade Guide

Use this skill when creating new rules or upgrading legacy flat `.md` rules to scoped rules in Matrix.

## 1. Rule Discovery & Priority
Matrix loads rules in deterministic priority order:
1. `USER_GLOBAL` (`~/.gemini/GEMINI.md`, `~/.matrix/rules/*.md`)
2. `PLUGIN` (active Tier-1 plugin rules)
3. `WORKSPACE` (`<ws>/AGENTS.md`, `<ws>/PROJECT_TRACKER.md`, `<ws>/.matrix/rules/*.md`)

Plain `.md` files without frontmatter remain 100% compatible with any agent and default to `alwaysApply: true`.

## 2. Optional YAML Frontmatter Schema
Add a leading `---` block to control when Matrix injects a rule into the system prompt:
```markdown
---
alwaysApply: false
globs: ["apps/desktop/src/ui/**", "*.css"]
modes: [project]
description: UI component styling and accessibility conventions
---
# UI Conventions
...
```
- `alwaysApply` (`true` | `false`): If omitted, defaults to `true` when no `globs`/`description` are set, or `false` when `globs` or `description` are present.
- `globs`: Activates automatically whenever mentioned `@file` or `@folder/` paths match any glob.
- `modes`: Restricts rule to specific modes (`project`, `quick_chat`, `swarm`, `planner`). Omit for all modes.
- `description`: When `alwaysApply: false` and no glob matches, Matrix lists `- [scope:sourceName] (path): description` under `On-Demand Rules` so the agent can `read_file` it only when relevant.

## 3. Upgrading Legacy Rules
When asked to upgrade existing rules:
1. Inspect existing rules via `list_files` in `.matrix/rules/` and `~/.matrix/rules/`.
2. Split monolithic rules into focused topic files (`api-dto.md`, `ui-tokens.md`, `testing.md`).
3. Add `globs`, `modes`, and `description` frontmatter so only relevant rules consume context window.
4. Keep the Markdown body clear and portable so external agents still read it cleanly.
