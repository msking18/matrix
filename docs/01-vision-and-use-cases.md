# 01 — Vision, Market Positioning & Core Use Cases

## 1. Executive Vision

**Matrix** is a standalone, local-first desktop agentic coding platform and multi-LLM orchestrator. It serves as an overarching control plane managing all of a developer's cloud frontier models (**Google Gemini, OpenAI/Codex, Anthropic Claude, OpenRouter**) alongside local models (**Ollama**) without requiring redundant IDE plugins or locking workflows into vendor-specific applications.

By combining the execution strengths of **Antigravity** and **Codex** (hierarchical rules, confidence gates, lazy-loaded `SKILL.md` skills, MCP client hosting, and isolated sandboxed terminals) with a dual-integrated **`.ag-memory-mcp`** cognitive layer, Matrix ensures **zero cognitive drop-off** when switching or combining models across the lifecycle of a software project.

---

## 2. The Problem: "Agent Orchestration Fatigue"

Modern AI-assisted software engineering suffers from four severe structural fractures:

1. **Vendor Lock-In & Cognitive Amnesia on Model Switch:**
   When a developer switches from Claude Code to Codex, Antigravity, or a local Ollama model (due to rate limits, cost, or task suitability), the new model starts with a blank slate. Architectural invariants, partial progress, and previously failed debugging attempts (`dead_ends`) are trapped inside the previous tool's proprietary session history.
2. **The Linear Chat Trap:**
   Complex features involve branching explorations, sub-tasks, architectural decisions, and dead ends. Existing tools present history as flat scrolling transcripts, making it impossible to visualize which conversation branch built which feature module or fork a conversation node to pit two models against each other.
3. **Code-Blind FinOps & Mystery Token Burn:**
   API gateways (LiteLLM, OpenRouter dashboards) report total tokens and dollars spent per API key, but cannot answer: *"Which feature burned \$12.40 today, and how much of that spend went toward code that survived to production versus dead-end retry loops?"*
4. **Provenance Blindness & Hardware Overloads:**
   As multi-model coding scales, teams lose visibility into which sections of a codebase were authored by which LLM model. Simultaneously, developers running local Ollama models alongside parallel agents routinely suffer GPU VRAM and system RAM exhaustion because current tools lack hardware telemetry governors.

---

## 3. Competitive Landscape & Matrix's Unfair Moats

| Capability | Fleet Wrappers (`Orca`, `Codex App`, `Claude Squad`) | IDE Agents (`Antigravity`, `Cursor`, `Cline`) | FinOps Gateways (`LiteLLM`, `Portkey`) | Provenance CLIs (`git-ai`, `GitClear`) | **Matrix** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Multi-LLM + Local Ollama Native Runtime** | Wraps external CLIs only | Partial (Plugin-dependent) | Proxy only (No agent loop) | No | **Yes (Native SDKs + Local Proxy)** |
| **Mid-Session Model Hot-Swap with Zero Amnesia** | No | Loses reasoning state | No | No | **Yes (via Dual `.ag-memory-mcp`)** |
| **Antigravity & Codex Rules, Skills (`SKILL.md`) & MCP** | Partial | Yes | No | No | **Yes (100% First-Class Parity)** |
| **Feature-to-Conversation DAG Visualization** | Flat task list | Flat chat list | No | No | **Yes (Interactive `@xyflow/react` DAG)** |
| **Per-Key Token/Cost + Code Survival ROI** | No | Basic session counters | Cost only (Code-blind) | Rough commit estimates | **Yes (Exact Ledger + Survival ROI)** |
| **VCS-Agnostic Line/AST Code Provenance** | No | No | No | Git-only (`refs/notes/ai`) | **Yes (SQLite + Git, `jj`, `hg`, SVN, JSONL)** |
| **Live CPU / RAM / GPU VRAM Workload Governor** | No | No | No | No | **Yes (Pre-Flight Admission Control)** |

---

## 4. Core User Personas

1. **The Polyglot AI Staff Engineer:** Uses 3–5 API providers (Gemini 4 for deep architecture/context, Claude 4 for frontend/refactoring, OpenRouter for specialized open-weight models, and local Ollama Qwen/Llama on an RTX/Apple Silicon machine for fast offline boilerplate and test generation). Needs unified memory, rules, and quota failover.
2. **The Cost-Conscious Indie / Startup Lead:** Manages multiple API keys across personal and work tiers with strict monthly budgets. Needs hard/soft quota circuit breakers, per-feature cost breakdowns, and automatic overflow to free local Ollama models or low-cost flash models when budgets tighten.
3. **The Codebase Quality & Audit Lead:** Needs line- and AST-level provenance showing which LLM authored specific modules, which models have the highest code-survival rate versus high rework/dead-end rates, and full traceability from any line of code back to the exact prompt and ADR that created it.

---

## 5. End-to-End Use Cases

### UC-1: Mid-Feature Hot-Swap & Quota Failover with Zero Amnesia
* **Trigger:** A developer is implementing a complex payment webhook with Model A (e.g., Claude) when the API key hits a `429` rate limit or monthly quota threshold mid-plan.
* **Matrix Flow:**
  1. Matrix intercepts the quota error before corrupting the workspace state.
  2. The **Memory Bridge** compiles a deterministic **Cognitive Handoff Packet** from `.ag-memory-mcp` (active plan checklist, modified file invariants, and 2 recorded `dead_ends` from earlier in the session).
  3. The developer clicks **"Hot-Swap to Gemini 4"** (or Matrix auto-fails over per user policy).
  4. Gemini 4 resumes on the exact conversation node, reads the Handoff Packet, skips the 2 known dead ends, and finishes the implementation seamlessly.

### UC-2: Parallel Swarm Execution in Isolated VCS Workspaces
* **Trigger:** A feature epic ("Add OAuth2 + Role-Based Access Control + Audit UI") decomposes into 3 independent sub-tasks.
* **Matrix Flow:**
  1. The lead planner node breaks the feature into 3 child nodes on the **Feature DAG**.
  2. Matrix provisions 3 isolated workspaces via its VCS adapter (`git worktree`, `jj workspace`, or copy-on-write snapshot) and dispatches 3 concurrent agents (e.g., Gemini on Backend Auth, Claude on Audit UI, Local Ollama on Unit Tests).
  3. Each agent logs diffs, token spend, and file provenance independently.
  4. The developer inspects side-by-side diffs in the Matrix Review Workspace and merges approved branches.

### UC-3: Hardware-Guarded Local + Cloud Hybrid Execution
* **Trigger:** The user has a 16 GB VRAM GPU running a local 14B Ollama model (consuming 11 GB VRAM) and queues a second parallel agent task configured to use a local 32B model.
* **Matrix Flow:**
  1. Before dispatching the turn, `packages/hardware-guard` checks live GPU VRAM (`11.2 / 16.0 GB = 70%`) and estimates the requested 32B model footprint (`~19 GB`).
  2. Recognizing an imminent VRAM OOM/swap thrash, Matrix blocks the unsafe load and prompts (or auto-executes per rule): *(a)* Queue until current job finishes and unload 14B model, *(b)* Downshift to an already-loaded local model, or *(c)* Overflow this single turn to a low-cost cloud API (e.g., Gemini Flash / OpenRouter).

### UC-4: Feature-Anchored Conversation DAG & "Arena Forking"
* **Trigger:** A developer is unsure whether Model X or Model Y will produce a cleaner state-machine refactor.
* **Matrix Flow:**
  1. On the **Conversation Graph**, the developer right-clicks the current node and selects **"Fork Arena (2 Models)"**.
  2. Matrix creates two sibling worktree branches from that exact point in time, runs both models in parallel, and displays their token cost, execution time, test pass rate, and diff side-by-side.
  3. The developer promotes the winning branch and archives the losing branch as an architectural reference.

### UC-5: FinOps Ledger & Code Survival ROI Audit
* **Trigger:** At the end of the month, the user opens the **Logistics & Metering Dashboard** to audit \$85 in API spend across 6 API keys.
* **Matrix Flow:**
  1. The dashboard breaks spend down by API key, provider, model, day/month, and project feature.
  2. Crucially, it computes **Code Survival ROI**: showing that while Model A cost \$0.04/1K tokens, 91% of its generated AST blocks survived into `main`, whereas a cheaper model burned 4x more retries in `dead_end` loops with only 42% code survival.

### UC-6: Line/AST-Level Code Provenance & VCS-Agnostic Blame
* **Trigger:** A developer inspects `src/auth/tokenValidator.ts` three weeks after it was written and asks: *"Which LLM wrote this regex, why, and what conversation produced it?"*
* **Matrix Flow:**
  1. Opening the file in Matrix's Provenance Viewer renders a color-coded **Model Attribution Gutter** (e.g., Emerald = Gemini, Violet = Claude, Amber = Local Ollama, Slate = Human).
  2. Clicking lines 42–68 opens a popover showing the exact Model ID, Timestamp, Token Cost (`$0.012`), linked `.ag-memory-mcp` ADR node, and a one-click jump to the exact node in the **Conversation Graph**.

### UC-7: First-Class Antigravity & Codex Parity (Skills, Rules, MCP)
* **Trigger:** A user has an existing collection of `SKILL.md` skills, global rules (including the Step 0 Confidence Gate and 3-Strike Rule), and MCP servers (`.ag-memory-mcp`, `github-mcp-server`, `supabase_mcp`).
* **Matrix Flow:**
  1. Matrix natively loads the user's global and workspace rules, `SKILL.md` catalogs, and MCP server configs.
  2. Even when using local Ollama or an OpenRouter model without native MCP client support, Matrix's **Universal Tool & Rule Middleware** enforces the Confidence Gate before step 1 and translates MCP schemas into the target model's native tool-calling or structured JSON format.

### UC-8: External CLI Passthrough via Local Gateway
* **Trigger:** A developer runs an external CLI agent (`codex`, `claude`, or a custom Python script) inside Matrix's integrated terminal.
* **Matrix Flow:**
  1. Matrix injects `OPENAI_BASE_URL=http://127.0.0.1:11435/v1` and `ANTHROPIC_BASE_URL=http://127.0.0.1:11435` into the terminal environment.
  2. Requests flow through Matrix's Local Gateway, applying quota guards, logging token/cost metrics per API key, and attributing file system changes made during that command to the active session node.

---

## 6. Explicit Non-Goals (Ruthless YAGNI Boundaries)

To prevent scope creep and bloated maintenance:
1. **Not a Full IDE Replacement:** Matrix does not build custom compiler toolchains, heavy language server debuggers, or a general-purpose IDE extension marketplace. It uses Monaco strictly for fast code inspection, side-by-side diff review, provenance heatmaps, and surgical edits, while working harmoniously alongside any external editor.
2. **No Cloud SaaS Lock-In or Telemetry Exfiltration:** Matrix has zero mandatory cloud backend. All conversation graphs, API keys, `.ag-memory-mcp` databases, and token ledgers live 100% locally on the user's machine.
3. **No Proprietary Prompt Lock-In:** All rules (`AGENTS.md` / rules markdown), skills (`SKILL.md`), memory nodes (`.ag-memory-mcp` SQLite), and provenance logs (`refs/notes/matrix` & `.matrix/provenance.jsonl`) use open, documented, portable formats.
