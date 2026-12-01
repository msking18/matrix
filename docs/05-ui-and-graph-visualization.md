# 05 — User Interface, Interactive Conversation DAG & Metering Dashboard

## 1. Desktop UI Philosophy: Control Plane, Not Bloated IDE

Matrix's Electron + React 19 desktop interface is purpose-built around **Multi-Agent Supervision, Cognitive Graph Navigation, Code Provenance Inspection, and FinOps/Hardware Telemetry**.

It provides four primary workspace perspectives switchable via hotkeys (`Ctrl+1` through `Ctrl+4`):
1. **Orchestration Canvas (Feature & Conversation DAG + Active Chat Split)**
2. **Code Provenance, Diff & Blame Workspace (Monaco + Integrated Terminal)**
3. **Logistics, FinOps Metering & Hardware Governor Dashboard**
4. **Memory, Rules, Skills & MCP Registry Manager**

```text
+---------------------------------------------------------------------------------------------------+
| [Matrix]  Project: Matrix-Core  |  Feature: OAuth2-RBAC  |  CPU: 34%  RAM: 11.2/32GB  VRAM: 9/16GB |
+--------+----------------------------------------------------+-------------------------------------+
| Nav    |  INTERACTIVE FEATURE & CONVERSATION DAG            |  ACTIVE NODE INSPECTOR & CHAT       |
|        |  (@xyflow/react Canvas)                            |  Node #14: Implement JWT Middleware  |
| [1]DAG |                                                    |  Model: [Gemini 4 Pro v] [Hot-Swap] |
| [2]Diff|      +------------------------------+              |-------------------------------------|
| [3]Fin |      | Feature: OAuth2 + RBAC (#01) |              | > Hydrated 2 ADRs & 1 Dead-End      |
| [4]MCP |      +--------------+---------------+              |                                     |
|        |                     |                              | Agent edited `src/auth/jwt.ts`      |
|        |         +-----------+-----------+                  | (+48 lines | Cost: $0.0084)         |
|        |         v                       v                  |                                     |
|        |  +--------------+       +---------------+          | [View AST Blame] [Fork Arena (2x)]  |
|        |  | Node #12     |       | Node #13      |          |-------------------------------------|
|        |  | Auth API     |       | RBAC Tests    |          | [Prompt Input / /skills / @files  ] |
|        |  | [Claude 4]   |       | [Ollama 14B]  |          +-------------------------------------+
|        |  +------+-------+       +---------------+          |  SANDBOXED TERMINAL (xterm.js)      |
|        |         | (429 Hot-Swap -> Cognitive Handoff)      |  $ pnpm test src/auth/jwt.test.ts   |
|        |         v                                          |  PASS  4/4 tests in 310ms           |
|        |  +--------------+       +---------------+          +-------------------------------------+
|        |  | Node #14     |------>| ADR: JWT EdDSA|          |  KEY & QUOTA TICKER                 |
|        |  | [Gemini 4]   |       | (.ag-memory)  |          |  Anthropic-Work: $14.20/$25 (56%)   |
|        |  +--------------+       +---------------+          |  Gemini-Pro-Key: $4.10/$50  (8%)    |
+--------+----------------------------------------------------+-------------------------------------+
```

---

## 2. Smart Visualization: Feature & Conversation Graph (`@xyflow/react`)

Instead of flat chat threads, Matrix models every project as a hierarchical **Directed Acyclic Graph (DAG)** linking features, branching conversations, parallel worktrees, `.ag-memory-mcp` nodes, and code commits.

### 2.1 Graph Node Taxonomy

| Node Type | Visual Badge / Color | Information Displayed on Card | Click / Context-Menu Actions |
| :--- | :--- | :--- | :--- |
| **`FeatureEpicNode`** | Indigo Header Card | Feature title, status (`IN_PROGRESS`, `MERGED`), total cumulative token spend (`$1.42`), % code contribution by model bar. | Spawn Sub-Task Branch, Filter DAG to Feature, View Feature Rollup Diff. |
| **`ConversationBranchNode`** | Provider-Colored Border (Emerald=Gemini, Violet=Claude, Cyan=OpenAI, Amber=Ollama) | Active Model badge, Role (`Planner`, `Coder`, `Reviewer`), turn count, live streaming spinner, token burn, workspace/worktree badge. | Open Chat Thread, **Hot-Swap Model**, **Fork Arena (2–3 Models)**, Checkpoint / Rollback. |
| **`WorktreeArenaNode`** | Split Dual-Card Container | Side-by-side comparison of 2+ models running the same prompt in isolated worktrees (latency, cost, test status, diff line delta). | Promote Winner to Main Branch, Archive Loser as Dead-End. |
| **`MemoryADRNode`** | Gold Hexagon / Shield | Linked `.ag-memory-mcp` node (`slug`, `category: architecture | decision`), anchored file count. | Inspect Full Markdown Memory, Edit In-Place, Promote to Global Knowledge. |
| **`DeadEndNode`** | Crimson Warning Node | Recorded `.ag-memory-mcp` dead-end (`error_pattern`, failed solution, tokens wasted before halt). | Inspect Root Cause, Reopen Dead-End (if dependencies changed). |
| **`CommitProvenanceNode`** | Slate Git/VCS Tag | VCS Revision SHA / Change ID, committed files count, model attribution breakdown pie. | Open Commit Blame & Diff, Checkout Revision. |

### 2.2 Graph Edge Taxonomy
* **Solid Directed Edge (`──►`):** Sequential conversation turn or parent-to-subtask delegation.
* **Animated Dashed Handoff Edge (`- - ►` with ⚡ icon):** Cross-model hot-swap edge; hovering displays the exact **Cognitive Handoff Packet** passed from Model A to Model B.
* **Dotted Memory Anchor (`···►`):** Connects a conversation turn to the `.ag-memory-mcp` ADR or Dead-End node it created or consulted.

### 2.3 Interactive Graph Capabilities
1. **DAG Time-Travel & Non-Destructive Branching:** Click any historical turn node to inspect the exact state of files at that moment and branch a new approach without overwriting subsequent nodes.
2. **Semantic Zoom & Filtering:**
   - *Macro Zoom:* Shows only **Features → Major Milestones → Merged Commits** with aggregate dollar spend per feature.
   - *Micro Zoom:* Expands individual **Agent Turns → Tool Calls → Memory Anchors → Dead-Ends**.
3. **Search & Highlight:** Search `"JWT refresh"` or filter by `Model == ollama/qwen2.5-coder:14b` to immediately highlight every conversation node and file diff touched by that model across the tree.

---

## 3. Logistics, Metering & Hardware Governor Dashboard

### 3.1 API Key & Quota Command Center
* **Multi-Key Cards per Provider:** Manage unlimited API keys (e.g., `OpenRouter-Personal`, `Anthropic-ClientA`, `Gemini-Free-Tier`, `Gemini-Paid-Tier`).
* **Quota Progress Gauges:** Visual daily and monthly burn bars with configurable **80% Soft Warning** and **100% Hard Circuit-Breaker** rules (auto-switching to a designated backup key or local Ollama).
* **Burn-Rate Forecast:** Calculates 7-day and 30-day rolling averages and projects exact quota exhaustion dates.

### 3.2 Token & Cost Analytics Views
* **Multi-Dimensional Breakdown Charts (Recharts):**
  - *Tokens & Spend by Time:* Hourly, Daily, Weekly, Monthly stacked bar charts segmented by Input, Output, Cached Read, and Reasoning/Thinking tokens.
  - *Spend by Project Feature:* Ranks which features in the repository consumed the most tokens and dollars.
  - *Model Efficiency Scatter Plot:* Plots **Cost per Turn (X-axis)** vs. **Code Survival Rate % (Y-axis)** so the user can empirically see which models deliver the best value on their specific codebase.
  - *Dead-End Waste Audit:* Highlights total dollars spent inside aborted retry loops vs. productive feature commits.

### 3.3 Codebase Model Provenance Explorer & Monaco Blame View
* **Repository Provenance Treemap:** Interactive treemap of the project directory structure (`src/api`, `src/ui`, `src/db`) where rectangle area equals line count and color represents the authoring LLM model (or human).
* **Line-by-Line Monaco Provenance Gutter:**
  - Color-coded vertical pill in the editor margin showing which model authored each line/function block.
  - Hovering or clicking any block opens the **Provenance Inspector Card**:
    - Model ID & Provider (`gemini-2.5-pro` via `@google/genai`)
    - API Key Label & Exact Token Cost (`1,420 tokens / $0.0041`)
    - Linked Feature & Conversation Node (`[Jump to Node #14 in Graph]`)
    - Linked `.ag-memory-mcp` ADR (`[ADR: Unified TypeScript Monorepo]`)

### 3.4 Live Hardware Telemetry & Governor Panel
* **Persistent Top-Bar Pill + Expanded Telemetry Drawer:**
  - Real-time gauges for **CPU Load %**, **System RAM (Used / Total + Swap)**, and **GPU Utilization % + VRAM Allocation Bar**.
  - **Active Local Models Table (`/api/ps`):** Shows currently loaded Ollama models, their exact VRAM vs. CPU spill ratio, generation speed (`tok/s`), and countdown timer until auto-unload (`keep_alive`) with a one-click **[Unload from VRAM]** button.
  - **Governor Rules Editor:** Configure max VRAM threshold (`default: 85%`), max parallel worktree test runners (`default: 3`), and automatic overflow behavior (`Queue` vs. `Unload Idle Model` vs. `Overflow to Cloud Flash Model`).
