# Phase 7 (`#7`): Automation & Macros Overhaul Implementation Plan

**Spec Reference:** `docs/superpowers/specs/2026-12-01-matrix-v2-platform-architecture-design.md` (§3, §5, §6.7, §7).
**Goal:** Replace the stubbed `AutomationsService` and hardcoded `0.0018 / 420` metrics with a YAML-backed, 3-primitive (`shell`, `mcp`, `agent`/`subagent`) step-chain engine for Developer Macros and Scheduled/On-Demand Automations, a daemon Cron scheduler with `catch_up_once` / `skip` missed-run policy, a persistent Automation Runs Inbox in `global.db` linked to `#4` review tasks, starter templates, CLI parity, and upgraded UI.

## Tasks
1. **Task 1:** Zero-Dependency YAML Helper, Shared Types, Legacy Migration & Starter Templates
2. **Task 2:** 3-Primitive Step-Chain Execution Engine (`shell`, `mcp`, `agent`/`subagent`)
3. **Task 3:** Cron Parser, Global Schedules & Runs Inbox Store (`global.db`), and `DaemonCronScheduler`
4. **Task 4:** Upgrade `AutomationsService`, Remove Hardcoded `0.0018 / 420`, and Wire into `BootstrappedControlPlane`
5. **Task 5:** CLI Parity (`matrix macro`, `matrix automation`), Desktop UI (Templates, Schedules & Runs Inbox), and Full Verification
