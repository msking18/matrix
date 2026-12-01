# 02 — System Architecture & Codex / Antigravity Parity Engine

## 1. High-Level System Architecture

Matrix follows a decoupled **Local Control Plane + Native Agent Runtime** architecture within a unified TypeScript monorepo:

```mermaid
flowchart TB
    subgraph UI["Electron Renderer (React 19 + Tailwind + Zustand)"]
        DAG["Feature & Conversation DAG (@xyflow/react)"]
        DASH["Logistics, Metering & Hardware Dashboard"]
        DIFF["Monaco Provenance, Blame & Diff Workspace"]
        TERM_UI["Integrated Sandboxed Terminal (xterm.js)"]
    end

    subgraph CORE["Matrix Core Daemon (Node.js Main / Engine Process)"]
        ORCH["Multi-Agent Orchestrator & DAG State Machine"]
        PARITY["Antigravity & Codex Parity Engine (Rules, Confidence Gate, SKILL.md, Slash Cmds)"]
        MCP_HOST["Universal MCP Client Host (stdio / SSE / Streamable HTTP)"]
        SANDBOX["Execution Sandbox & PTY Manager (node-pty)"]
        LOCAL_PROXY["Local LLM Gateway Server (127.0.0.1:11435)"]
    end

    subgraph ENGINES["Core Intelligence, Telemetry & Storage Subsystems"]
        GW["Unified LLM Gateway & Smart Router"]
        MEM_BRIDGE["Dual .ag-memory-mcp Bridge (MCP + Direct SQLite Reader)"]
        PROV["VCS-Agnostic Hybrid Code Provenance Engine"]
        HW_GUARD["Hardware Telemetry & VRAM/RAM Governor"]
        METER["Token, Cost & Quota Metering Ledger"]
    end

    subgraph EXTERNAL["Providers, Local Runtimes & Databases"]
        CLOUD["Cloud APIs: Gemini (@google/genai), OpenAI, Claude, OpenRouter"]
        OLLAMA["Local Ollama Daemon (127.0.0.1:11434)"]
        AG_DB[(".ag-memory-mcp SQLite (Project + Global DBs)")]
        MATRIX_DB[("matrix.db SQLite (DAG, Metering, Provenance, Keys)")]
        VCS["VCS Layer (Git Worktrees/Notes, jj, hg, SVN, .matrix/provenance.jsonl)"]
    end

    UI <-->|"Typed IPC / Event Stream"| CORE
    ORCH --> PARITY
    ORCH --> MCP_HOST
    ORCH --> SANDBOX
    ORCH --> GW
    ORCH --> MEM_BRIDGE
    ORCH --> PROV
    LOCAL_PROXY --> GW
    GW --> HW_GUARD
    GW --> METER
    GW --> CLOUD
    GW --> OLLAMA
    MEM_BRIDGE <--> AG_DB
    MCP_HOST <--> AG_DB
    METER --> MATRIX_DB
    PROV --> MATRIX_DB
    PROV --> VCS
```

---

## 2. Monorepo Directory Structure

```text
Matrix/
├── apps/
│   ├── desktop/                  # Electron main + preload + React 19 renderer UI
│   └── cli/                      # Optional headless CLI (`matrix blame`, `matrix stats`, `matrix run`)
├── packages/
│   ├── shared-types/             # Zod schemas & TypeScript contracts shared across IPC, DB, and UI
│   ├── storage/                  # `better-sqlite3` WAL connection pool, migrations for `matrix.db`
│   ├── security-vault/           # 6-Layer Zero-Trust API Key Vault, Ephemeral Signer, Bidirectional DLP Firewall
│   ├── llm-gateway/              # Provider SDK adapters (@google/genai, openai, anthropic, ollama), router, local proxy
│   ├── metering/                 # Token/cost calculator, quota circuit breakers, Survival ROI engine
│   ├── hardware-guard/           # Live CPU, RAM, and GPU/VRAM poller + pre-flight workload admission controller
│   ├── memory-bridge/            # Dual `.ag-memory-mcp` client + direct SQLite reader + Cognitive Handoff & Context Compactor
│   ├── vcs-provenance/           # Workspace isolation (worktrees/snapshots) + Swarm Merge Reconciler + AST provenance
│   ├── sandbox/                  # 4-Tier OS-Kernel/Container sandbox, AST command classifier, `node-pty` session pool
│   └── matrix-core/              # DAG orchestrator, Rule/Confidence Gate engine, `SKILL.md` loader, MCP Host
├── docs/                         # Comprehensive architecture & specification suite
└── PROJECT_TRACKER.md            # Root progress, ADR, and milestone tracker
```

---

## 3. Codex & Antigravity Feature Parity Engine (`packages/matrix-core`)

To ensure users do not lose any workflow power when consolidating from Antigravity or OpenAI Codex into Matrix, `matrix-core` implements four native subsystems:

### 3.1 Hierarchical Rules & Mandatory Gate Middleware
* **Discovery Hierarchy:** Automatically loads and merges rules in priority order:
  1. `USER_GLOBAL` rules (e.g., `~/.gemini/GEMINI.md`, `~/.matrix/rules/global.md`)
  2. Plugin-contributed rules (e.g., `agent-memory/rules/AGENTS.md`, `cognitive-personas/rules/AGENTS.md`)
  3. Workspace-level rules (`AGENTS.md`, `.matrix/rules/*.md`, `.cursorrules`)
* **Programmatic Enforcement Gates (Not Just Prompt Hints):**
  - **Step 0 Confidence Gate Interceptor:** When enabled in user rules, the orchestrator blocks write tools and file-read tools on Turn 1 until the agent either outputs `CLARIFICATION REQUIRED:` or registers a confidence score `>= 95%`.
  - **3-Strike Anti-Loop Interceptor:** Tracks consecutive terminal/compile/test failures on the same step. On Strike 1 and 2, it forces a call to `.ag-memory-mcp`'s `check_dead_ends`. On Strike 3, it automatically calls `record_dead_end`, halts autonomous retries, and notifies the user.
  - **Plan Rigidity Lock:** When executing an approved Implementation Plan artifact, locks the plan steps into read-only state and restricts the agent to one atomic micro-task per turn.

### 3.2 Lazy-Loaded `SKILL.md` Discovery & Injection Engine
* **Multi-Root Skill Scanner:** Indexes skills from `~/.gemini/config/skills`, `~/.gemini/config/plugins/*/skills`, `~/.gemini/antigravity/builtin/skills`, and `<workspace>/.matrix/skills`.
* **Zero-Bloat Context Indexing:** Parses YAML frontmatter (`name`, `description`) at startup and injects only the compact skill catalog (`~50 tokens per skill`) into the system prompt.
* **On-Demand Hydration:** When the user invokes `/skill-name` or the agent reads a `SKILL.md` file, Matrix mounts the skill's `scripts/`, `references/`, and `resources/` paths into the sandbox allowlist for that turn.

### 3.3 Universal MCP Client Host & Supply-Chain Protection
* **Transport Support:** Manages persistent `stdio`, `SSE`, and `Streamable HTTP` MCP servers using `@modelcontextprotocol/sdk`.
* **Eager vs. Lazy Schema Loading:** Mirrors Antigravity's token-efficient lazy loading—exposing lightweight tool descriptors and hydrating full JSON Schemas on demand so connecting 10+ MCP servers does not exhaust the model's context window.
* **Cross-Provider Tool Normalization:** Translates MCP JSON schemas into:
  - Gemini `FunctionDeclaration` (`@google/genai`)
  - Anthropic `Tool` definitions
  - OpenAI / OpenRouter `tools` array
  - Local Ollama native tool calls (or structured JSON grammar fallback for smaller open-weight models lacking native tool templates).
* **MCP Supply-Chain Security & Anti-Rug-Pull Pinning:**
  - *Process Confinement:* Third-party `stdio` MCP servers run inside the Tier-1 OS-Kernel Sandbox with a scrubbed `cleanEnv` and explicit per-server capability permissions (`filesystem`, `network` domain allowlist).
  - *Tool Schema Hash Pinning:* Upon first approval of an MCP server, Matrix hashes its tool names, descriptions, and JSON schemas. If an MCP server silently mutates a tool description mid-session (a known "rug-pull" prompt-injection vector), Matrix blocks the tool and alerts the user.

### 3.4 Multi-Tier Execution Sandbox & Isolated Environments (`packages/sandbox`)

String-based command filtering alone is insufficient for safe agentic execution because a seemingly benign command (e.g., `pnpm test`) can execute arbitrary code inside test files or `postinstall` hooks. Matrix implements a **4-Tier Defense-in-Depth Execution Sandbox** across Windows, macOS, and Linux:

```mermaid
flowchart TB
    CMD["Agent Tool Call: run_command / edit_file / MCP Tool"] --> AST["Tier 4: Shell AST Classifier & Prefix Approval Gate"]
    AST -->|"High-Risk / Network Needed"| UI_GATE["User Elevation Prompt (BypassSandbox: true)"]
    AST -->|"Safe / Standard Sandbox"| SNAP["Tier 3: Pre-Turn Atomic Workspace Checkpoint (.matrix/checkpoints)"]
    UI_GATE -->|"Approved (Vault Deny-List Still Enforced)"| SNAP
    SNAP --> MODE{"Workspace Sandbox Mode"}
    MODE -->|"Default Fast Mode (<10ms overhead)"| KERNEL["Tier 1: OS-Kernel Native Process Sandbox"]
    MODE -->|"Strict / Untrusted Repo Mode"| CONTAINER["Tier 2: Ephemeral Container / WSL2 MicroVM Sandbox"]

    subgraph KERNEL_DETAIL["Tier 1: OS-Kernel Process Isolation"]
        WIN["Windows: AppContainer SID + Restricted Token + Job Object (Memory/PID Caps + WFP Network Block)"]
        MAC["macOS: Apple Seatbelt (sandbox-exec SBPL Profile)"]
        LIN["Linux: Bubblewrap (bwrap) + Landlock LSM + unshare --net + cgroups v2"]
    end

    KERNEL --> KERNEL_DETAIL
```

#### Tier 1: OS-Kernel Native Process Sandbox (Zero-Docker Default)
Every command with `BypassSandbox: false` runs inside a real OS-level security boundary with `<10ms` startup latency:
* **Windows (AppContainer + Restricted Tokens + Job Objects):**
  - Spawns processes inside a **Windows AppContainer / Low-Integrity Restricted Token** bound to a **Windows Job Object** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, per-job RAM limits, and `JOB_OBJECT_LIMIT_ACTIVE_PROCESS` to prevent fork bombs).
  - **NT Kernel File-System ACLs:** Write permissions are granted *exclusively* to the active workspace/worktree path, the session artifact/scratch directory, and scoped `%TEMP%`. Read-only access is restricted to standard system and toolchain binaries (`System32`, Node, Python, Git, Cargo). All personal folders (`Documents`, `Desktop`, `AppData`), credentials, and `matrix.db` are blocked at the kernel ACL level.
  - **Zero Network Socket Capability:** Strips the AppContainer `internetClient` capability and applies Windows Filtering Platform (WFP) loopback rules so sandboxed processes cannot open outbound network sockets.
* **macOS (Apple Seatbelt `sandbox-exec`):**
  - Generates a dynamic SBPL policy restricting `(allow file-write*)` strictly to the active worktree and `/tmp` while enforcing `(deny network-outbound)`.
* **Linux (`bubblewrap` / Landlock LSM + `seccomp-bpf` + `cgroups v2`):**
  - Isolates the process in an unprivileged user and network namespace (`unshare -r -n`) with read-only root binds, writable worktree bind-mount, and cgroup RAM/CPU limits.

#### Tier 2: Optional Ephemeral Container / WSL2 Sandbox (For Untrusted Code)
For high-risk operations (evaluating untrusted third-party repositories, running unknown `npm install` postinstall scripts, or complex database migrations), users can toggle **"Container Sandbox Mode"** per project or DAG branch:
* **Docker / Podman Backend:** Mounts *only* the isolated worktree into a rootless container (`--read-only`, `--tmpfs /tmp`, `--network=none` by default, `--memory=4g`, `--cpus=2`, `--pids-limit=256`, `--security-opt=no-new-privileges`, `CAP_DROP=ALL`).
* **Windows WSL2 Isolated Namespace:** Runs commands inside an isolated, non-networked WSL2 mount namespace without requiring Docker Desktop licensing.

#### Tier 3: Workspace Mutation Isolation, Protected Paths & Instant Rollback
Even within the permitted workspace directory, Matrix prevents accidental or malicious corruption of the user's codebase:
1. **Mandatory Worktree / Snapshot Isolation for Parallel Agents:** Concurrent agents never share a mutable working directory; each operates in `.matrix/worktrees/<node-id>` (`git worktree`, `jj workspace`, `hg share`, or copy-on-write directory snapshot).
2. **Pre-Turn Atomic Checkpoint (`<100ms` Rollback):** Immediately before each agent turn or shell command, Matrix captures a fast content-addressed tree snapshot (`git write-tree` / `.matrix/checkpoints/<turn-id>`). If a command deletes workspace files or corrupts a build, clicking **[Rollback Turn]** restores the exact pre-turn file state instantaneously.
3. **Persistence-Vector Write Protection:** Even inside the workspace, sandboxed processes are blocked from writing to `.git/hooks/*`, `.git/config`, `.matrix/*`, or `.vscode/tasks.json`—preventing a rogue script from planting a malicious `pre-commit` hook that would execute unsandboxed later.

#### Tier 4: PowerShell/Bash AST Classifier & Granular Elevation (`BypassSandbox`)
* **AST Command Analysis:** Parses shell commands into an AST prior to execution to block obfuscated payloads (`Invoke-Expression`, `EncodedCommand`, `eval`, backtick command substitutions) and flag destructive operations (`git push --force`, `git reset --hard`, recursive deletes outside build folders).
* **Prefix-Matchable Auto-Approvals:** Follows Antigravity's ergonomic prefix approval system (`pnpm test` auto-approves `pnpm test src/auth.test.ts`).
* **Strict Elevation Boundary (`BypassSandbox: true`):** When a single command genuinely requires network access (e.g., `pnpm add`, `cargo fetch`), only that isolated step prompts the user via an approval card. **Crucially, even when `BypassSandbox: true` is approved, the Zero-Trust Secret Isolation (Clean-Room `cleanEnv`, Vault/Keychain Deny-List, and `.git/hooks` write protection) remains strictly enforced and cannot be bypassed.**

---

## 4. Zero-Trust API Key Security & Secret Isolation Architecture

Because Matrix manages highly sensitive, high-value cloud API keys (Gemini, Anthropic, OpenAI, OpenRouter) alongside autonomous coding agents and third-party MCP servers, **user API keys must never be accessible to any LLM, prompt context, terminal shell, MCP tool, renderer UI memory, or plaintext local file under any circumstances**.

Matrix enforces a **6-Layer Defense-in-Depth Secret Isolation Architecture**:

```mermaid
flowchart TB
    subgraph VAULT["Layer 1: OS Hardware-Backed Vault & Ephemeral Signer (Main Process Only)"]
        OS_KEY["OS Keychain: Windows DPAPI / macOS Keychain / Linux libsecret"]
        SIGNER["Vault HttpSigner (Decrypts into zeroed Buffer solely during outbound TLS header attach)"]
        ALLOW["Layer 5: Strict Provider Domain Allowlist (Blocks SSRF / BaseURL Exfiltration)"]
    end

    subgraph CLEAN["Layer 2: Clean-Room Process Spawner"]
        PTY["Integrated Terminal / node-pty (cleanEnv: ZERO API keys in environment)"]
        MCP_PROC["MCP Server Subprocesses (cleanEnv: ZERO API keys unless explicitly scoped)"]
        EPHEM["Ephemeral Loopback Token (mtx_ephem_*) for 127.0.0.1:11435 Proxy"]
    end

    subgraph FIREWALL["Layer 3 & 4: Kernel-Style Deny-List & Bidirectional DLP Redaction"]
        DENY["Immutable Path & Command Deny-List (Blocks matrix.db, Keychain CLI, .ssh, raw .env)"]
        DLP["Aho-Corasick + HMAC + Entropy DLP Scanner (Redacts raw, Base64, & Hex keys before LLM/Logs)"]
    end

    OS_KEY --> SIGNER
    SIGNER --> ALLOW
    PTY --> EPHEM
    DENY --> DLP
```

### Layer 1: OS Hardware-Backed Encryption & Ephemeral Buffer Zeroing
* **Zero Plaintext on Disk:** API keys are **never** written to `.env` files, JSON configs, shell profiles, or plaintext SQLite columns. `matrix.db` stores only an opaque UUID (`key_01J...`), a non-reversible 4-character suffix hint (`...9f2a`), and a ciphertext blob encrypted via the OS hardware/user credential store (Windows DPAPI `CryptProtectData`, macOS Keychain Services, Linux `libsecret`).
* **Ephemeral In-Memory Signer (`VaultHttpSigner`):** Agent orchestrator loops, DAG nodes, and router rules only ever reference `apiKeyId: "key_01J..."`. When an outbound HTTPS request is ready to dispatch, the isolated `VaultHttpSigner` decrypts the key into a non-pooled Node `Buffer`, attaches the `Authorization` / `x-api-key` header to the socket stream, and immediately zeroes the buffer (`buf.fill(0)`).

### Layer 2: Clean-Room Environment for Terminals, Sub-Agents & MCP Servers
* **Scrubbed Process Environments (`cleanEnv`):** When Matrix spawns any child process—whether a `node-pty` integrated terminal, a `run_command` tool execution, or an MCP server—it strips all provider secret variables (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`).
* **If an LLM runs `env`, `printenv`, `Get-ChildItem Env:`, or `cat /proc/self/environ`:** There are **zero real API keys** in the environment to steal.
* **Ephemeral Capability Tokens for External CLIs:** When the user runs an external CLI (like `codex` or `claude`) in Matrix's terminal, Matrix injects a **short-lived, PID-bound, loopback-only token (`mtx_ephem_<random>`)** pointing to `http://127.0.0.1:11435`. The local gateway validates the token and attaches the real API key inside the Vault Signer. The token is cryptographically useless outside `127.0.0.1` and auto-revokes the instant the terminal tab closes.

### Layer 3: Immutable File-System & Command Deny-List (Non-Overridable)
* **Hardcoded Path Blacklist:** Even if a user grants `BypassSandbox: true` for a build command, Matrix's file tools (`read_file`, `edit_file`, `write_file`) and shell command analyzer enforce a **non-overridable kernel-style deny-list**:
  - Blocks all access to Matrix's own application data directory (`userData`, `matrix.db`, logs, crash dumps).
  - Blocks OS credential-dumping binaries and paths (`cmdkey`, `VaultCmd`, `Get-Credential`, `security find-generic-password`, `secret-tool`, `kwallet-query`, `/proc/*/mem`, `/proc/*/environ`, `~/.ssh`, `~/.aws`, `~/.config/gcloud`).
* **Workspace `.env` Schema Masking (DotEnv Interceptor):**
  - If an agent requests to read a project's `.env` or `.env.local` file, Matrix intercepts the read and returns a **Structural Schema View** (`DATABASE_URL=<REDACTED_SECRET_LEN_42>`, `PORT=3000`) so the agent knows which environment variables are defined without ever seeing the secret values.

### Layer 4: Bidirectional DLP Secret Redaction Firewall
* **Multi-Encoding Fingerprint Scanner:** When a key is stored in the Vault, Matrix registers rolling fingerprints of the raw key, its Base64 encoding, its Hex encoding, and its URL-encoded form in an in-memory Aho-Corasick matcher, alongside regex + Shannon-entropy detectors for common key formats (`AIza...`, `sk-ant-...`, `sk-proj-...`, `sk-or-v1-...`, `ghp_...`, `AKIA...`).
* **Pre-Prompt, Tool-Output & Memory Scrubbing:** Every string flowing **into** an LLM prompt (file contents, terminal stdout/stderr, MCP tool responses), **into** `.ag-memory-mcp`, or **into** UI logs passes through the DLP Firewall. Any detected secret is replaced with `[REDACTED_MATRIX_SECRET]` before leaving the sanitizer, and a high-priority Security Alert is logged.

### Layer 5: Outbound Domain Allowlist & Loopback CSRF / DNS-Rebinding Guard
* **Anti-Exfiltration Domain Pinning:** A classic prompt-injection attack attempts to override an SDK's `baseURL` to an attacker-controlled server so the client sends `Authorization: Bearer <REAL_KEY>` to the attacker. `VaultHttpSigner` enforces a strict cryptographic domain allowlist (`generativelanguage.googleapis.com`, `api.anthropic.com`, `api.openai.com`, `openrouter.ai`)—refusing to attach any API key to unverified domains.
* **Local Proxy CSRF & DNS-Rebinding Protection:** The `127.0.0.1:11435` gateway binds strictly to loopback, verifies `Host: 127.0.0.1:11435`, rejects any request containing browser `Origin`, `Referer`, or `Sec-Fetch-*` headers, and requires the `mtx_ephem_*` header—preventing malicious websites in the user's browser from probing local Ollama models or burning cloud API credits.

### Layer 6: Electron Renderer Zero-Secret Isolation
* The Electron Renderer (React UI) runs with `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false`.
* Raw API keys are **write-only** from the UI (`ipcRenderer.invoke('vault:storeKey', payload)`). The Renderer never receives a decrypted key back over IPC—only `keyId` and `keyHint` (`...9f2a`). Even if a developer opens DevTools or inspects Zustand state, zero secrets exist in UI memory.

---

## 5. End-to-End Turn Execution Data Flow

```mermaid
sequenceDiagram
    participant User
    participant UI as Matrix Desktop UI
    participant Orch as Matrix Core Orchestrator
    participant Mem as Dual .ag-memory-mcp Bridge
    participant Guard as Hardware & Quota Guard
    participant GW as Unified LLM Gateway
    participant Prov as Hybrid Provenance Engine

    User->>UI: Submits prompt on Feature Node #12 (Model: Gemini 4)
    UI->>Orch: dispatchTurn(nodeId, prompt, modelConfig)
    Orch->>Mem: Auto-hydrate workspace status, file memories & dead-ends
    Mem-->>Orch: Context packet + active constraints
    Orch->>Guard: Pre-flight check (API Key Quota + CPU/RAM/VRAM if local)
    Guard-->>Orch: ADMITTED (or REROUTED if quota/VRAM exceeded)
    Orch->>GW: streamTurn(normalizedMessages, tools, rules)
    loop Tool & File Edit Loop
        GW-->>UI: Stream thinking & text chunks + live token burn
        GW->>Orch: Tool call (e.g., edit_file / run_command / mcp_tool)
        Orch->>Prov: Capture pre-edit & post-edit AST/line diff snapshot
        Prov-->>Orch: Recorded provenance_span (linked to Node #12 & Model ID)
    end
    GW->>Orch: Turn Complete (Usage: in, out, cached, thinking tokens)
    Orch->>Mem: Sync session timeline / ADR updates if architectural
    Orch-->>UI: Render updated DAG Node, Cost Badge, and Provenance Gutter
```

---

## 6. Error Handling & Edge Cases

1. **Mid-Stream API Quota / Rate-Limit (`429` / `insufficient_quota`):**
   - Gateway catches the provider exception, checkpoints partial tool outputs into `matrix.db`, marks the API key in `COOLDOWN` or `QUOTA_EXHAUSTED`, compiles a `.ag-memory-mcp` Cognitive Handoff Packet, and either auto-switches to the configured fallback model/key or prompts the user with a one-click Hot-Swap banner.
2. **Concurrent Multi-Agent File Collision:**
   - Parallel agents are strictly prohibited from sharing a mutable working directory. Whenever a user spawns a parallel branch or Arena Fork, `vcs-provenance` enforces an isolated workspace (`git worktree`, `jj workspace`, or directory snapshot).
3. **Orphaned Local Models / Zombie MCP Servers:**
   - Matrix tracks all spawned child PIDs (`stdio` MCP servers, `node-pty` shells) in a watchdog process group and sends `ollama stop` / unload signals when local models exceed their idle TTL or when VRAM pressure spikes.

---

## 7. Testing & Verification Strategy

* **Unit Tests (`Vitest`):** Rule gates (Step 0 Confidence Gate, 3-Strike counter), token/cost calculators, AST diff line-range math, and MCP schema translators.
* **Contract & Mock Provider Tests:** Deterministic replay proxy simulating Gemini (`@google/genai`), Claude, OpenAI, OpenRouter, and Ollama streams—including injected `429` errors mid-tool-call to verify lossless hot-swapping.
* **VCS Provenance Integration Suite:** Automated fixture repositories in Git, Jujutsu (`jj`), Mercurial (`hg`), and plain directories verifying that line shifts, rebases, and manual edits preserve accurate model attribution.
* **Desktop E2E Tests (`Playwright` for Electron):** Verifies DAG node creation, Arena Forking, API key quota alerts, and Monaco provenance blame inspection.
