# 04 — Dual `.ag-memory-mcp` Integration & VCS-Agnostic Code Provenance

## 1. Dual `.ag-memory-mcp` Integration Architecture (`packages/memory-bridge`)

The defining weakness of multi-model orchestrators is **context fragmentation**: switching from Model A to Model B forces Model B to re-read raw chat logs or guess architectural constraints. Matrix eliminates this by embedding **`.ag-memory-mcp` (v3.1)** via two synchronized access paths:

```mermaid
flowchart LR
    subgraph MATRIX["Matrix Core & Desktop UI"]
        LOOP["Agent Execution Loop (Any Provider / Local Ollama)"]
        HANDOFF["Cognitive Handoff Compiler"]
        DAG_UI["Feature & Conversation Graph UI"]
    end

    subgraph AG_LAYER[".ag-memory-mcp v3.1 Layer"]
        MCP_SRV[".ag-memory-mcp Server (stdio / JSON-RPC)"]
        PROJ_DB[("Project SQLite + FTS5 DB")]
        GLOB_DB[("~/.ag-memory-mcp/global.db")]
    end

    LOOP -->|"Path A: MCP Tool Calls (save/search/record_dead_end)"| MCP_SRV
    MCP_SRV <--> PROJ_DB
    MCP_SRV <--> GLOB_DB
    HANDOFF -->|"Path B: Direct Read-Only WAL Query (<1ms)"| PROJ_DB
    DAG_UI -->|"Path B: Direct Read-Only WAL Query (<1ms)"| PROJ_DB
    DAG_UI -->|"Path B: Global Pattern Lookup"| GLOB_DB
```

### 1.1 Path A: First-Class MCP Tool Injection
Every agent turn—regardless of whether the underlying model is Gemini 4, Claude 4, GPT-5 Codex, an OpenRouter model, or a local 7B/14B Ollama model—is automatically wired to `.ag-memory-mcp`:
* **Zero-Turn Auto-Hydration:** At the start of a feature or branch, Matrix injects `[AGENT-MEMORY AUTO-HYDRATED]` (foundational `tech-stack`, `project-structure`, `build-run` nodes, active dead-end count, and top 5 recent session timeline entries) directly into the system context.
* **File-Anchored Pre-Edit Hook:** Whenever an agent proposes modifying a core file (`edit_file` / `write_file`), Matrix automatically executes `get_file_memories` for that file path and injects any anchored invariants or past dead-ends *before* the edit commits.
* **Anti-Loop Dead-End Enforcement:** Whenever a build/test fails, Matrix queries `check_dead_ends` by error pattern and records failed approaches via `record_dead_end` (`kind: "error_loop"` or `"architectural"`).

### 1.2 Path B: Direct SQLite WAL Reader for UI & Graph Correlation
In addition to hosting the MCP server, `packages/memory-bridge` opens a read-only `better-sqlite3` connection (in WAL mode) to `.ag-memory-mcp`'s SQLite database:
* Enables sub-millisecond UI queries to render **Memory Nodes (ADRs)** and **Dead-End Warnings** directly inside the **Feature & Conversation DAG** without spawning MCP tool roundtrips.
* Anchors every `.ag-memory-mcp` node ID to the exact Matrix `conversation_node_id` and `provenance_span_id` that created or referenced it.

### 1.3 Cross-Model Cognitive Handoff Protocol
When a user switches models mid-conversation (e.g., from `claude-sonnet-4` to `gemini-2.5-pro` or `ollama/qwen2.5-coder:14b`), raw provider message histories cannot simply be replayed verbatim (due to incompatible proprietary thinking block signatures, cache tokens, or small local context windows).

Instead, `memory-bridge` compiles a deterministic **Cognitive Handoff Packet (`<MATRIX_COGNITIVE_HANDOFF>`)**:

```markdown
<MATRIX_COGNITIVE_HANDOFF>
- **Active Feature & Goal:** [Feature Title & Current Plan Step]
- **Previous Model & Handoff Reason:** [e.g., claude-sonnet-4 -> gemini-2.5-pro | Reason: API Quota 429 Failover]
- **Hydrated Project Architecture (.ag-memory-mcp):** [Compact summaries of tech-stack & relevant ADRs]
- **Files Modified in Current Branch:** [List of dirty files + diff summary + anchored file memories]
- **Forbidden Dead-Ends (DO NOT REPEAT):**
  1. [dead_end #4] Error: `ECONNREFUSED 127.0.0.1:5432` | Failed Fix: Mocked pg pool globally | Constraint: Must use testcontainer fixture.
- **Immediate Next Micro-Task:** [Exact atomic step to resume from]
</MATRIX_COGNITIVE_HANDOFF>
```
This guarantees a 14B local Ollama model or a different cloud frontier model picks up mid-feature with **high precision and minimal token overhead**.

---

## 2. VCS-Agnostic Hybrid Code Provenance Engine (`packages/vcs-provenance`)

To fulfill the requirement of smart tracking *"within projects what parts were built using which LLM model"* across **Git and non-Git version control software**, Matrix implements a two-tier **Live SQLite + Pluggable VCS Provenance Engine**.

### 2.1 Tier 1: Live Dirty-Buffer & AST Attribution (`matrix.db`)
Before a developer even runs `git commit` (or `jj`, `hg`, `svn commit`), agents may edit a file 10 times across 3 different models. Matrix tracks every mutation in real time:

```sql
CREATE TABLE provenance_spans (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    feature_id TEXT,
    conversation_node_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    file_path TEXT NOT NULL,                 -- Workspace-relative normalized path
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    ast_symbol_path TEXT,                    -- e.g., 'AuthService.validateToken' (via Tree-sitter)
    line_content_hashes TEXT NOT NULL,       -- JSON array of rolling SHA-256 hashes per trimmed line
    author_type TEXT NOT NULL,               -- 'LLM' | 'HUMAN' | 'MIXED_REFACTOR'
    provider TEXT,                           -- 'gemini' | 'anthropic' | 'openai' | 'openrouter' | 'ollama'
    requested_model_id TEXT,                 -- Model requested (e.g., 'openrouter/auto' or primary model)
    model_id TEXT,                           -- Actual resolved model ID that authored the code (e.g., 'gemini-2.5-pro')
    upstream_provider TEXT,                  -- Actual compute host if routed (e.g., 'Google Vertex', 'AWS Bedrock')
    api_key_id TEXT,
    memory_node_ids TEXT,                    -- JSON array of linked .ag-memory-mcp ADR IDs
    cost_usd REAL DEFAULT 0,                 -- Attributed token cost for generating this span
    status TEXT DEFAULT 'DIRTY',             -- 'DIRTY' | 'COMMITTED' | 'OVERWRITTEN' | 'REVERTED'
    vcs_revision_id TEXT,                    -- Populated upon commit (Git SHA, jj change ID, hg node, SVN rev)
    created_at TEXT NOT NULL
);

CREATE INDEX idx_prov_file ON provenance_spans(project_id, file_path, status);
CREATE INDEX idx_prov_feature ON provenance_spans(project_id, feature_id);
CREATE INDEX idx_prov_model ON provenance_spans(project_id, model_id);
```

### 2.2 Tree-Sitter AST & Content-Hash Line Reconciliation
What happens when an LLM writes lines 20–50 of `auth.ts`, and the human developer inserts 5 lines of imports at the top of the file?
* Naive line-number tracking breaks immediately because lines 20–50 shift to 25–55.
* Matrix uses **Tree-sitter AST symbol anchoring** (`ast_symbol_path: "AuthService.validateToken"`) combined with **normalized per-line content hashes** (`Myers diff` reconciliation on file save).
* If lines shift upward or downward without content modification, Matrix updates `start_line` and `end_line` in place—preserving 100% attribution to the original LLM model.
* If a human modifies 2 lines inside a 30-line LLM function, those 2 lines transition to `author_type: 'HUMAN'` while the remaining 28 lines retain their exact LLM provenance.

### 2.3 Tier 2: Pluggable VCS Provenance & Isolation Adapters
To work seamlessly across **Git, Jujutsu (`jj`), Mercurial (`hg`), Subversion (`svn`), Perforce**, or even non-VCS directories, `packages/vcs-provenance` defines a unified `VCSAdapter` interface:

```typescript
export interface VCSAdapter {
  readonly kind: 'git' | 'jj' | 'hg' | 'svn' | 'directory-fallback';
  detect(workspacePath: string): Promise<boolean>;
  createIsolatedWorkspace(branchOrTaskName: string): Promise<IsolatedWorkspaceHandle>;
  mergeOrApplyWorkspace(handle: IsolatedWorkspaceHandle): Promise<MergeResult>;
  persistCommitProvenance(revisionId: string, manifest: ProvenanceCommitManifest): Promise<void>;
  readCommitProvenance(revisionId: string): Promise<ProvenanceCommitManifest | null>;
}
```

| VCS System | Workspace Isolation Mechanism (For Parallel Swarms) | Durable Provenance Storage Mechanism |
| :--- | :--- | :--- |
| **Git** | `git worktree add .matrix/worktrees/<task-id> -b matrix/<task-id>` | **Git Notes** under `refs/notes/matrix` (JSON manifest per commit SHA, survives rebase/amend) + optional `Co-Authored-By-Model:` trailer. Also compatible with exporting to `refs/notes/ai` (`git-ai` standard). |
| **Jujutsu (`jj`)** | `jj workspace add .matrix/workspaces/<task-id>` | Recorded keyed by immutable **Jujutsu Change ID** in `.matrix/provenance/jj-changes.jsonl` + commit description metadata trailer. |
| **Mercurial (`hg`)** | `hg share` (fast shared `.hg` store working copy) | Stored in Mercurial commit `extra` dictionary (`matrix_provenance_ref`) + `.matrix/provenance.jsonl` ledger. |
| **Subversion (`svn`) / Perforce** | Copy-on-write directory snapshot (`.matrix/snapshots/<task-id>`) with patch application | Stored via SVN revision properties (`svn propset matrix:provenance --revprop -r REV`) and mirrored in `.matrix/provenance.jsonl`. |
| **Universal Fallback (Any VCS)** | Copy-on-write local workspace snapshot | Content-addressed `.matrix/provenance.jsonl` file committed alongside the repository, mapping `(file_path, ast_symbol, line_hash) -> (model_id, feature_id, node_id, cost_usd)`. |

---

## 3. Project-Wide Model Attribution Analytics

By joining `provenance_spans` with `usage_ledger`, Matrix computes live repository intelligence:
1. **Codebase Composition by Model (%):** e.g., *"38% Gemini 4 Pro, 34% Claude 4 Sonnet, 14% Local Ollama Qwen-14B, 14% Human"*.
2. **Module/Directory Ownership Map:** Visualizes which sub-packages or features were primarily built by which model family.
3. **Model Survival & Stability Score:** Tracks what percentage of lines written by each model survive across subsequent commits without being rewritten or reverted due to bugs.

---

## 4. Parallel Swarm Contract Lock & Automated Merge Reconciler

When multiple agents execute concurrently in isolated workspaces (`git worktree`, `jj workspace`, or directory snapshots), independent modifications to shared types or barrel exports can cause merge conflicts or broken builds upon reintegration. Matrix prevents this via a two-phase **Swarm Merge Reconciler**:

1. **Pre-Fork Shared Contract Lock:**
   - Before spawning parallel worktree children from a `FeatureEpicNode`, the Planner agent defines shared interface contracts (e.g., `packages/shared-types` or API schemas) on the base feature branch and anchors those contract invariants in `.ag-memory-mcp`.
2. **Automated Trial-Merge & Integration Verification Sandbox:**
   - When parallel worktree nodes complete, Matrix performs a non-destructive 3-way trial merge inside a temporary integration worktree (`.matrix/worktrees/merge-verify-<feature-id>`) and runs the project's typecheck/test command.
   - If a conflict or post-merge test failure is detected, Matrix automatically spawns a **`MergeResolutionNode`** on the DAG hydrated with both branches' diffs and `.ag-memory-mcp` ADRs before presenting the clean merge to the user.

---

## 5. SQLite DAG Schema (`features`, `conversation_nodes`, `conversation_edges`) & Storage Footprint

### 5.1 Feature & Conversation Graph Schema (`matrix.db`)

```sql
CREATE TABLE features (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'IN_PROGRESS',       -- 'PLANNED' | 'IN_PROGRESS' | 'MERGED' | 'ARCHIVED'
    base_vcs_revision TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE conversation_nodes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    feature_id TEXT REFERENCES features(id),
    parent_node_id TEXT REFERENCES conversation_nodes(id),
    node_type TEXT NOT NULL,                 -- 'FEATURE_ROOT' | 'AGENT_BRANCH' | 'ARENA_FORK' | 'MERGE_RESOLUTION' | 'DEAD_END'
    title TEXT NOT NULL,
    role TEXT NOT NULL,                      -- 'planner' | 'coder' | 'reviewer'
    active_provider TEXT NOT NULL,
    active_model_id TEXT NOT NULL,
    active_api_key_id TEXT,
    isolated_workspace_path TEXT,            -- Path to git worktree / jj workspace / snapshot
    vcs_branch_or_change_id TEXT,
    checkpoint_tree_hash TEXT,               -- Pre-turn snapshot hash for <100ms rollback
    cognitive_handoff_md TEXT,               -- Stored <MATRIX_COGNITIVE_HANDOFF> packet if hot-swapped
    memory_node_ids_json TEXT DEFAULT '[]',  -- Linked .ag-memory-mcp ADR and dead-end IDs
    status TEXT DEFAULT 'IDLE',              -- 'IDLE' | 'RUNNING' | 'PAUSED_QUOTA' | 'PAUSED_GATE' | 'COMPLETED' | 'DEAD_END'
    created_at TEXT NOT NULL
);

CREATE TABLE conversation_edges (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source_node_id TEXT NOT NULL REFERENCES conversation_nodes(id),
    target_node_id TEXT NOT NULL REFERENCES conversation_nodes(id),
    edge_type TEXT NOT NULL,                 -- 'SEQUENTIAL' | 'HOT_SWAP_HANDOFF' | 'ARENA_FORK' | 'SWARM_MERGE' | 'MEMORY_ANCHOR'
    metadata_json TEXT,                      -- Stores swap reason (e.g., '429_QUOTA_FAILOVER'), cost delta, etc.
    created_at TEXT NOT NULL
);
```

### 5.2 Git-Clean Storage Footprint & Portability Contract
* **Global Vault & Cross-Project Ledger (`<OS AppData>/Matrix/matrix-global.db`):** Stores encrypted API key records, global quota rollups, and user preferences outside any code repository.
* **Local Workspace State (`<workspace>/.matrix/`):** Stores project DAG state, pre-turn rollback checkpoints, and temporary worktrees. Matrix automatically registers `.matrix/` in `.git/info/exclude` (or equivalent local VCS ignore) so it never pollutes a team's tracked `.gitignore`.
* **Portable VCS Artifacts:** Only `refs/notes/matrix` (or opt-in `.matrix/provenance.jsonl`) and shared workspace rules/skills (`.matrix/rules/`, `.matrix/skills/`) are designed to be shared across team repositories.
