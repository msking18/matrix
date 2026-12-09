# Matrix Desktop UI — Architecture, Design System & Component Reference

> **Purpose:** Comprehensive, code-accurate reference for a UI/UX & Design System overhaul of Matrix (`apps/desktop/src/ui`).  
> **Codebase Snapshot:** `D:\Media\Projects\Gemini\Matrix` (`apps/desktop/src/ui/`)  
> **Visual Reference:** All 21 `1440×900` screenshots are in [`./screenshots/`](./screenshots/).

---

## 1. Architecture Overview & Hard Engineering Constraints

Matrix's desktop UI is **not** a React/Vite/Tailwind bundle despite early design docs mentioning React 19. The implemented UI is a **zero-bundler, zero-framework, strict-CSP vanilla ES Module (ESM) + CSS** application served directly by a loopback-bound Node.js HTTP/SSE/IPC server (`ControlPlaneServer` on `127.0.0.1:4173` or ephemeral port) and hosted in a frameless Electron `BrowserWindow` (or any modern Chromium browser during `npm run dev:web`).

### 1.1 Non-Negotiable Architectural & Security Invariants

1. **Modularity Gate (`<= 200` lines/file):**
   - `npm run check:modularity` (`scripts/check-modularity.ts`) enforces a hard **200-line maximum** across all `.ts`, `.js`, `.css`, and `.html` files in `packages/`, `apps/`, `scripts/`, and `tests/`.
   - Any overhaul **must** keep every CSS, JS, and HTML file `<= 200` lines (split large stylesheets or components into focused modules/helpers).
2. **Strict Content Security Policy (`apps/desktop/src/main/security-options.ts`):**
   - `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:11435 http://127.0.0.1:11434; object-src 'none'; base-uri 'self';`
   - **No** `eval()`, **no** `unsafe-inline` scripts, **no** CDN stylesheets/fonts/scripts, **no** `innerHTML` with untrusted content (all Markdown and UI rendering uses pure DOM `createElement` / `textContent` builders).
3. **Electron Renderer Hardening (`buildHardenedBrowserWindowOptions`):**
   - `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`, `allowRunningInsecureContent: false`.
   - Renderer communicates with the backend exclusively via `POST /api/ipc` (Bearer token + `HttpOnly` session cookie) and SSE streams (`/api/events`, `/api/turns/:runId/stream`, `/api/nodes/:nodeId/events`), plus minimal window-control IPC in `electron-preload.cjs`.
4. **Zero-Trust Secret Isolation (ADR D10):**
   - Raw API keys and Vault secrets **never** cross into the renderer. The UI only sees key metadata (`id`, `provider`, `label`, `keyHint`, `status`, `isFreeTier`, budgets) and submits plaintext keys write-only (immediately wiped from DOM inputs on submit).
5. **No External Build Step Required:**
   - Static files in `apps/desktop/src/ui/` are served directly by `serveStaticUiAsset`. Any new CSS/JS files must be valid native browser ESM and CSS.

---

## 2. Application Shell & Layout Geometry

Entry HTML: [`apps/desktop/src/ui/index.html`](../../apps/desktop/src/ui/index.html) (173 lines)  
Shell Controller: [`apps/desktop/src/ui/app-shell.js`](../../apps/desktop/src/ui/app-shell.js) (198 lines)

```text
+---------------------------------------------------------------------------------------------------+
| .os-chrome (30px height, drag region)                                                             |
|  [matrix-desktop]     Matrix Control Plane — Autonomous Orchestrator     LATENCY | ENGINE | Win32 |
+---------------------------------------------------------------------------------------------------+
| #project-bar.project-bar (Multi-workspace tab strip + "+ Project" + Pending Approvals pill)       |
+-------------------+-------------------------------------------------------------------------------+
| #sidebar-rail     | .stage-column                                                                 |
| .rail (224px;     | +---------------------------------------------------------------------------+ |
|  60px collapsed)  | | .topbar (48px height)                                                     | |
|                   | |  [Workspace / Node Crumb] [Phase Badge] | [LLM Switcher + Thinking] | HUD | |
| - Brand + ⌘K      | +---------------------------------------------------------------------------+ |
| - Workspace Sw +⚙ | | #main-view.main-stage (flex: 1, overflow: auto, dot-grid background)        | |
| - Perspectives    | |                                                                           | |
|   (^0 .. ^5)      | |   Active Perspective / View mounts here                                   | |
| - Conversations   | |   (Launchpad, DAG, Harness, Provenance, FinOps, Vault, Swarms,            | |
| - Quick Chats     | |    Automations Studio, Settings, Workspace Settings)                      | |
| - Background Tasks| |                                                                           | |
| - Footer: Runtime | +---------------------------------------------------------------------------+ |
|   Settings, Autos |                                                                               |
+-------------------+-------------------------------------------------------------------------------+
Portals at body root: #toast-root.toast-stack (bottom-right) | #modal-root (centered backdrop)
```

### 2.1 Responsive Breakpoints (`theme.css`)
- **`<= 1120px`:** `.rail` auto-collapses to `60px` (`.rail-hide-collapsed` hidden, `.rail-btn` icon-only); `#hardware-pill` truncates at `max-width: 180px`.
- **`<= 720px`:** `.os-chrome-mid` and `#hardware-pill` hidden; `.app-body` stacks vertically (`flex-direction: column`); `.rail` becomes a horizontal nav strip without conversations/footer.

---

## 3. Current Design System ("Warm Obsidian Glass") & CSS Architecture

### 3.1 Design Tokens (`apps/desktop/src/ui/styles/theme.css`)

| Token | Value | Usage |
| :--- | :--- | :--- |
| `--bg-canvas` | `#0B0A09` | Root app background + radial ambient glows |
| `--bg-surface-lowest` | `#0F0E0D` | Deep inset wells, code/treemap leaves |
| `--bg-surface-low` | `#171412` | Secondary card surfaces |
| `--bg-surface` | `#141312` | Primary surface cards |
| `--bg-glass` | `rgba(24, 21, 18, 0.76)` | Translucent glass panels |
| `--bg-glass-elevated` | `rgba(33, 30, 27, 0.86)` | Popovers, menus, elevated cards |
| `--bg-elevated` | `#211F1E` | Solid elevated controls |
| `--bg-hover` | `rgba(48, 42, 36, 0.88)` | Interactive hover state |
| `--border-hairline` | `rgba(247, 244, 239, 0.08)` | Default subtle borders |
| `--border-specular` | `rgba(255, 248, 235, 0.14)` | Highlighted glass edges |
| `--border-focus` | `rgba(245, 158, 11, 0.48)` | Focus-visible outlines (amber) |
| `--blur-glass` | `blur(18px) saturate(140%)` | Backdrop filter for `.rail`, `.topbar`, modals |
| `--shadow-glass` | `0 10px 30px rgba(0,0,0,0.52), inset 0 1px 0 rgba(255,248,235,0.08)` | Glass elevation |
| `--shadow-amber` | Multi-stop amber glow + drop shadow | Active glow cards / selected nodes |
| `--text-primary` | `#F7F4EF` | Primary warm off-white text |
| `--text-secondary` | `#B5ADA2` | Secondary labels & metadata |
| `--text-muted` | `#787067` | Captions, placeholders, timestamps |
| `--accent-primary` | `#F59E0B` | Primary brand amber/gold |
| `--accent-primary-bright` | `#FFC174` | Bright amber highlight text |
| `--accent-gemini` | `#38BDF8` | Gemini provider badge/accent |
| `--accent-anthropic` | `#FB923C` | Anthropic Claude badge/accent |
| `--accent-openai` | `#34D399` | OpenAI / healthy / active status |
| `--accent-openrouter` | `#C084FC` | OpenRouter / reasoning accent |
| `--accent-local` | `#FACC15` | Local runtimes (Ollama/LM Studio/vLLM) |
| `--accent-danger` | `#FB7185` | Errors, hard stops, destructive actions |
| `--font-sans` | `'Geist', 'Inter', ui-sans-serif, system-ui, ...` | UI typography (`13px` base) |
| `--font-mono` | `'JetBrains Mono', 'Cascadia Code', ui-monospace, ...` | Telemetry, IDs, paths, badges, code |
| `--radius-sm / md / lg` | `6px` / `10px` / `14px` | Corner radii |

### 3.2 Live Appearance Overrides (`applyAppearanceSettings` in `settings.view.js`)
- `root.style.fontSize = "${settings.fontSizePx}px"` (default `13`)
- `root.dataset.density = settings.uiDensity || 'cozy'` (`compact` | `cozy` | `comfortable`)
- `root.dataset.glass = settings.glassIntensity || 'high'` (`low` | `medium` | `high`)

### 3.3 Stylesheet Inventory (14 files in `apps/desktop/src/ui/styles/`)

| File | Lines | Scope & Responsibilities |
| :--- | :---: | :--- |
| `theme.css` | 140 | `:root` tokens, scrollbars, `.app-frame`, `.os-chrome`, `.win-controls`, `.rail`, `.topbar`, `.main-stage`, breakpoints |
| `components.css` | 161 | `.card`, `.card-glow`, `.btn` variants, `.badge` / provider badges, `.pill`, `.field-label`, `.input`, `.data-table`, `.meter`, `.toast` |
| `workbench.css` | 94 | `.rail-*` brand/nav/footer styles, `.llm-switcher-*`, `.modal-backdrop`, `.modal-dialog`, `.dag-node-card` |
| `views.css` | 135 | Launchpad hero & bento grid, FinOps KPI/velocity/token bars, Provenance treemap & blame gutter, Vault enclave shield |
| `harness.css` | 197 | Full-viewport `.harness-shell`, `.harness-trail`, Markdown/thought/diff blocks, `.harness-composer`, DAG ports, Quick Chats |
| `harness-panes.css` | 60 | Resizable Inspector Handoff card (`.handoff-card`) & embedded headless Browser Preview pane |
| `harness-nav.css` | 165 | Chat trail jump-to-bottom/top nav, inline approval cards, Vault filter pills, Workspace Settings layout |
| `harness-tasks.css` | 179 | Pinned collapsible `.harness-task-bar` checklist & inline transcript task milestone rows |
| `swarm-inspector.css` | 69 | Live Swarm Inspector panel cards & lossless Artifact viewer modal |
| `swarm-control.css` | 97 | 3-pane Swarm Mission Control (`.swarm-mc-shell`, `.swarm-mc-grid`, Roster, Board, Worker Inspector) |
| `settings-palette.css` | 97 | Full-View Settings `.settings-layout` (`.settings-nav` + `.settings-pane`), FinOps responsive charts, `@`/`/` autocomplete palette |
| `switcher.css` | 37 | Top-bar provider-grouped LLM submenu flyout & Thinking Level pill *(Note: linked as `./styles/switcher.css` in `index.html`)* |
| `multi-workspace.css` | 122 | Top `#project-bar` multi-project switcher tabs, per-project chat tab strip, 2-pane split view, queue/steer controls |
| `automations-studio.css` | 188 | Full-page `.auto-studio` 3-pane builder (left workflow rail, center node-chain canvas, right inspector) |

---

## 4. Routing, State, IPC & Real-Time Data Flow

### 4.1 Perspective Router (`VIEW_MOUNTERS` in `app-shell.js`)
- `launchpad` (`^0`), `dag` (`^1`), `provenance` (`^2`), `finops` (`^3`), `vault` (`^4`), `swarms` (`^5`)
- Secondary / triggered views: `harness` (opened from DAG node, sidebar conversation, or Quick Chat), `automations` (footer `⚡ Autos`), `settings` (`Ctrl+,` or footer `⚙ Settings`), `workspace-settings` (sidebar gear `⚙`).

### 4.2 Shared `ctx` & `state`
- `state` holds `activeView`, `workspaceId`, `workspaceDir`, `workspaceName`, `vcsKind`, `conversations`, `impromptuConversations`, `openWorkspaces`, `pendingApprovals`, `settings`, `hardware`, `finops`, `activeProvider`, `activeModelId`, `thinkingLevel`, `selectedNodeId`, `harnessTarget`, and cleanup hooks (`activeViewCleanup`, `activeHarnessCleanup`).
- `ctx` exposes `invokeIpc(channel, payload)` (auto-scoped to `state.workspaceId` unless in `GLOBAL_IPC_NO_WS`), `authedFetch`, `switchView`, `switchWorkspace`, `openNodeHarness`, `openImpromptuHarness`, `createNewConversation`, `createQuickChat`, `openAutomationsModal`, `showToast`, and `refreshWorkspaceHealth`.

### 4.3 Real-Time SSE Streams
- **Daemon Bus (`GET /api/events`):** Subscribes to `workspace.*`, `turn.*`, `approval.*`, `file_lease.*`, `task.updated`, `swarm.*`, `automation.*`; dispatches `matrix:task-updated`, `matrix:swarm-event`, and `matrix:automation-event` custom window events.
- **Turn Stream (`GET /api/turns/:runId/stream`):** Live token/thought/tool/diff chunks for active agent runs; aborted via `POST /api/turns/:runId/abort`.
- **Node Continuation (`GET /api/nodes/:nodeId/events`):** Live attachment to running background/automation/sub-agent turns on a node.

### 4.4 Keyboard Shortcuts
| Shortcut | Action |
| :--- | :--- |
| `Ctrl/Cmd + K` | Open Command Palette (`openCommandPalette`) |
| `Ctrl/Cmd + ,` | Open Matrix Settings (`settings`) |
| `Ctrl + 0` | Switch to Projects & Launchpad |
| `Ctrl + 1` .. `Ctrl + 5` | Switch to `dag`, `provenance`, `finops`, `vault`, `swarms` |
| `Ctrl/Cmd + Enter` | Send composer prompt (configurable in Appearance settings) |
| `Ctrl + V` | Paste images/files directly into Harness composer |

---

## 5. Screen-by-Screen Specification (All 10 Perspectives + Overlays)

### 5.1 Projects & Launchpad (`launchpad` — `Ctrl+0`)
- **View:** [`views/launchpad.view.js`](../../apps/desktop/src/ui/views/launchpad.view.js) | **Screenshot:** [`01-launchpad.png`](./screenshots/01-launchpad.png)
- **Layout:** Hero banner (active workspace badge, VCS kind, indexed file count, 4 KPI stat boxes, `Resume Conversation Graph →` CTA) → 3-column Bento grid (`Initialize New Project`, `Open Local Workspace` with detected stack pills, `Clone Remote Repo` HTTPS/SSH/gh) → Bottom section (`Impromptu Conversations` active/archived toggle + `Registered Workspaces` list).
- **IPC:** `project:openOrCreate`, `impromptu:list`, `impromptu:create`, `workspace:listRegistry`.

### 5.2 Conversation Graph / DAG (`dag` — `Ctrl+1`)
- **View:** [`views/dag-canvas.view.js`](../../apps/desktop/src/ui/views/dag-canvas.view.js) | **Screenshot:** [`02-conversation-graph-dag.png`](./screenshots/02-conversation-graph-dag.png)
- **Layout:** Top dual-row toolbar (Pan/Select toggle, `Zoom: MICRO/MACRO`, `Hide Completed`, Group/Provider filters, `Sort / Layout` dropdown, live search, `+ Conversation`, `+ Temp Node`, `Import`, `Link`, `Automations ⚡`, node/edge count) → Infinite dot-grid pan/zoom canvas with dashed Group Holster frames, provider-colored `.dag-node-card` nodes with input/output drag ports, animated dashed handoff edges, bottom-left zoom controls (`-`, `%`, `+`, `Fit`), and bottom-right `MINI-MAP` viewport preview.
- **IPC:** `dag:getWorkspaceGraph`, `conversation:createNode`, `conversation:linkNodes`, `dag:updateLayout`, `dag:manageGroup`.

### 5.3 Node Harness & Chat (`harness`)
- **View:** [`views/node-harness.view.js`](../../apps/desktop/src/ui/views/node-harness.view.js) | **Screenshot:** [`03-node-harness-chat.png`](./screenshots/03-node-harness-chat.png)
- **Layout:** Per-project Chat Tab Strip (`Open Chat ▾`, `+ New Chat ▾`, `Split`, `Worktree`) → Harness Header (`← Back to Graph`, inline title, `PROJECT NODE` / `IMPROMPTU` badge, model pill, cost/tokens, `Browser` pane toggle, phase/group selectors, `Temp` toggle, `Automations`, `Inspector` toggle, `Archive`, `Delete`) → Pinned collapsible `Tasks` checklist bar → Main split body (`harness-trail` Markdown/thought/diff/approval/milestone stream + collapsible right `INSPECTOR` drawer with `Files`, `Tasks`, `Swarm`, `Agents`, `Tools` tabs + optional `Browser` pane) → Auto-growing Composer (`Attach`, `@ Mention`, `/ Actions`, `Thinking`, `Orchestrate`, `Gate 95%`, `Confidence`, `Queue`/`Send`).
- **IPC:** `orchestrator:getNodeTranscript`, `impromptu:getTranscript`, `orchestrator:runTurn`, `orchestrator:abortTurn`, `orchestrator:revertTurn`, `orchestrator:resolveToolApproval`, `sandbox:rollbackCheckpoint`.

### 5.4 Code Provenance (`provenance` — `Ctrl+2`)
- **View:** [`views/provenance-blame.view.js`](../../apps/desktop/src/ui/views/provenance-blame.view.js) | **Screenshot:** [`04-code-provenance.png`](./screenshots/04-code-provenance.png)
- **Layout:** Top `Repository Provenance Treemap` card (Human vs. LLM line counts, cost, active/missing-on-disk badges, `Reconcile Disk ↻` button, proportional directory/file blocks) → Blame toolbar (`Blame File` selector, `Line Blame` / `AST Span Summary` toggle, file stats) → Split view: scrollable line-by-line blame gutter (`blame-line-row` with provider color bar, model pill, status, cost) + right `PROVENANCE INSPECTOR` card.
- **Routes:** `GET /api/provenance/treemap`, `GET /api/provenance/blame`.

### 5.5 FinOps & Hardware (`finops` — `Ctrl+3`)
- **View:** [`views/finops-hardware.view.js`](../../apps/desktop/src/ui/views/finops-hardware.view.js) | **Screenshot:** [`05-finops-hardware.png`](./screenshots/05-finops-hardware.png)
- **Layout:** Header + timeframe/scope bar (`This Workspace` / `All Projects`, `24h Live` / `Today` / `7D` / `30D` / `All-Time`, `Export CSV`, `Governor Rules`, `Refresh Telemetry`) → 4-card KPI grid (`Spend Today/Window` + sparkline, `Dead-End Waste & Survival` segmented bar, `Active Vault Keys & Cache`, `Token Distribution` stacked bar) → `Spend & Token Velocity Telemetry` SVG chart → 2-column Hardware Grid (`Live Host Hardware Governor` CPU/RAM/GPU meters with 80%/95% ticks + `Active Local Models in VRAM` with `Unload VRAM`) → Per-key Quota Cards & Provider/Model/Project/Impromptu breakdown tables.

### 5.6 Vault & MCP (`vault` — `Ctrl+4`)
- **View:** [`views/vault-mcp.view.js`](../../apps/desktop/src/ui/views/vault-mcp.view.js) | **Sub-tabs:** 5
- **Header:** Title + `AES-256-GCM Enclave` shield badge + 5 sub-tab buttons:
  1. **Zero-Trust Key Vault** ([`06a-vault-keys.png`](./screenshots/06a-vault-keys.png)): Sealed key table (`Edit Caps`, `Pause`, `Set Free`, `Models`, `Discover`, `Revoke`), `Register Sealed API Key` write-only form, `Runtime & Sandbox Posture` summary, and `VaultModelCatalog`.
  2. **MCP Server Registry** ([`06b-vault-mcp-registry.png`](./screenshots/06b-vault-mcp-registry.png)): `+ Add MCP Server`, `Import Wizard`, `Vault Secrets`, `Rescan Customizations`, untrusted-workspace security banner, live server health cards with Tools/Resources/Prompts panes & Test Tool Runner.
  3. **Skills (SKILL.md) & Rules** ([`06c-vault-skills-rules.png`](./screenshots/06c-vault-skills-rules.png)): Search + Scope (`All`/`Global`/`Workspace`) + State (`All`/`Enabled`/`Disabled`) filters, `+ New Skill` / `+ New Rule`, enable/disable & View/Edit modals.
  4. **Plugins** ([`06d-vault-plugins.png`](./screenshots/06d-vault-plugins.png)): Install from local path / Git URL / archive / registry + `Import from Harnesses...` + permission/integrity review.
  5. **Project Memory (`.ag-memory-mcp`)** ([`06e-vault-memory.png`](./screenshots/06e-vault-memory.png)): Dual-Scope Explorer (Workspace SQLite groups + Global `~/.ag-memory-mcp/global.db`), category/search filters, and Dead-Ends manager.

### 5.7 Swarm Mission Control (`swarms` — `Ctrl+5`)
- **View:** [`views/swarm-control.view.js`](../../apps/desktop/src/ui/views/swarm-control.view.js) + [`components/swarm-mission-control.js`](../../apps/desktop/src/ui/components/swarm-mission-control.js) | **Screenshot:** [`07-swarm-mission-control.png`](./screenshots/07-swarm-mission-control.png)
- **Layout:** Top session header (Swarm title, isolation badge, status badge, budget/token meter, `Cancel swarm`) + conditional conflict strip → 3-pane `.swarm-mc-grid`: Left `Workers` roster → Center `IPC Message Board` (`All` / `Selected worker` / `Blockers` filters + message composer) → Right `Worker Inspector` (status, worktree, artifacts, output).

### 5.8 Automation Studio (`automations`)
- **View:** [`views/automations-studio.view.js`](../../apps/desktop/src/ui/views/automations-studio.view.js) | **Screenshots:** [`08a-automations-studio-builder.png`](./screenshots/08a-automations-studio-builder.png), [`08b-automations-studio-inbox.png`](./screenshots/08b-automations-studio-inbox.png)
- **Layout:** Studio top bar (`Node Builder` / `Templates & Inbox` mode toggle, `Optional {{input}}...`, `YAML`, `Save Workflow`, `▶ Test Run`, `Delete`) → 3-pane `.auto-studio-grid`: Left workflows rail (`+ New Workflow` + saved list) → Center visual node-chain canvas (Trigger card + sequential Shell/Agent/MCP step cards + `+ Shell Step` / `+ Agent Step` / `+ MCP Tool Step`) → Right `Trigger & Workflow Settings` / Step Inspector. `Templates & Inbox` mode swaps the grid for starter templates, cron schedules, and runs inbox.

### 5.9 Matrix Settings (`settings` — `Ctrl+,`)
- **View:** [`views/settings.view.js`](../../apps/desktop/src/ui/views/settings.view.js) | **Screenshots:** [`09a-settings-models.png`](./screenshots/09a-settings-models.png), [`09b-settings-harness.png`](./screenshots/09b-settings-harness.png), [`09c-settings-appearance.png`](./screenshots/09c-settings-appearance.png), [`09d-settings-api.png`](./screenshots/09d-settings-api.png)
- **Layout:** Header with `Global Defaults` / `Project Override` scope switcher + `Save Changes` → `.settings-layout` (left 8-section `.settings-nav` + right `.settings-pane`): `Providers & Models`, `Agent Harness & Safety`, `Hardware & FinOps`, `Workspace & Appearance`, `Workspace Permissions & Scope` (embeds `mountWorkspaceSettingsView`), `API, Tokens & Webhooks`, `Keyboard Shortcuts`, `Data & Archive`.

### 5.10 Workspace Settings (`workspace-settings`)
- **View:** [`views/workspace-settings.view.js`](../../apps/desktop/src/ui/views/workspace-settings.view.js) | **Screenshot:** [`10-workspace-settings.png`](./screenshots/10-workspace-settings.png)
- **Layout:** Header (`Workspace Settings · <name>`, `.matrix/workspace-settings.json` path, `Reset Defaults`, `Save Workspace Settings`) → 4-section left nav (`Permissions & Presets` with Read-Only / Supervised / Autonomous cards + per-capability ALLOW/ASK/DENY toggles, `Project Folders`, `Rules, Skills & MCP`, `Confidence & Gates`).

---

## 6. Complete Component Catalog (99 Files in `apps/desktop/src/ui/components/`)

| Domain | File | Lines | Key Exports | Responsibility |
| :--- | :--- | :---: | :--- | :--- |
| **Shell & Auth** | `auth-client.js` | 100 | `initAuthClient`, `authedFetch`, `authedInvokeIpc`, `openDaemonEventStream` | Bearer/cookie auth + `/api/events` SSE client |
| | `shell-bootstrap.js` | 121 | `parseInitialUrlParams`, `syncPooledActivity`, `openPopoutWindowForWorkspace`, `showCrossProjectApprovalsModal`, `refreshShellTelemetry` | Pop-out URL parsing, pooled telemetry, approvals modal |
| | `shell-workspace-nav.js` | 144 | `createWorkspaceNavController` | Per-project view memory, pooled switching, close confirm |
| | `window-controls.js` | 42 | `mountWindowControls` | Frameless Electron min/max/close & titlebar dblclick |
| | `project-bar.js` | 143 | `mountProjectBar` | Top multi-project switcher strip & approvals badge |
| | `sidebar-background-tasks.js` | 167 | `renderSidebarConversations`, `renderSidebarQuickChats`, `mountSidebarBackgroundTasks` | Left rail lists for Conversations, Quick Chats, Tasks |
| | `llm-switcher.js` | 199 | `mountLlmSwitcher`, `openCommandPalette` | Top-bar LLM Switcher host + `Ctrl+K` Command Palette |
| | `llm-switcher-menu.js` | 194 | `PROVIDER_ORDER`, `PROVIDER_LABELS`, `PROVIDER_COLORS`, `createSwitcherMenu` | Provider-grouped submenu flyout (`Model Routing Hub`) |
| | `model-picker-select.js` | 76 | `buildUnifiedModelPicker` | Reusable provider-grouped `<select>` with custom ID |
| | `error-formatter.js` | 94 | `formatApiError` | Formats verbose provider HTTP/JSON errors for UI |
| **Workspaces** | `add-project-modal.js` | 101 | `openAddProjectModal` | 3-tab Add / Create / Clone Project modal |
| | `folder-picker-modal.js` | 174 | `openInAppDirectoryBrowser`, `attachBrowseButton` | Dual OS & In-App directory browser modal |
| | `workspace-modals.js` | 63 | `field`, `mkIn`, `modalActions`, `runSubmit`, `mountModal`, `openSettingsDrawer` | Modal mounting primitives & legacy drawer shim |
| | `workspace-switcher-modal.js` | 105 | `openWorkspaceSwitcherModal` | Searchable Workspace Quick Switcher modal |
| | `workspace-settings-sections.js` | 176 | `renderPermissionsSection`, `renderFoldersSection`, `renderRulesSkillsSection`, `renderGovernanceSection` | 4 section renderers for Workspace Settings |
| | `promote-project-modal.js` | 92 | `openPromoteProjectModal` | Promote Impromptu chat to Workspace Project |
| **DAG Canvas** | `dag-canvas-interactions.js` | 197 | `attachCanvasInteractions` | Pan, zoom, drag nodes, port-connect, marquee select |
| | `dag-canvas-render.js` | 109 | `mkSvg`, `filterGraph`, `renderGroupFrames`, `renderEdges` | Graph filtering, group holsters, SVG edge rendering |
| | `dag-canvas-toolbar.js` | 106 | `buildDagToolbar` | Top DAG toolbar (Pan/Select, Zoom, Filters, Sort) |
| | `dag-color-picker.js` | 65 | `GROUP_COLORS`, `buildColorPillPicker` | Group color-pill dropdown picker |
| | `dag-graph-modals.js` | 181 | `openCreateConversationModal`, `openLinkConversationsModal`, `openGroupManagerModal` | Create node, link handoff, manage groups modals |
| | `dag-layout-engine.js` | 154 | `NODE_W`, `NODE_H`, `computeNodeLayout`, `computeChildSpawnPos` | Auto-layout (`topology`, `phase`, `group`, `chronological`) |
| | `dag-node-card.js` | 128 | `accentOf`, `renderNodeCards` | DAG node card DOM + input/output ports |
| | `dag-selection-bar.js` | 90 | `buildDagSelectionBar` | Floating multi-select bar for grouping/ungrouping |
| | `dag-workbench-drawer.js` | 61 | `PROVIDERS`, `mk`, `addOpts`, `renderNodeWorkbenchDrawer` | Shared DOM helpers (`mk`, `addOpts`) + drawer shim |
| | `dag-automations-tab.js` | 24 | `buildAutomationsPane` | Compatibility shim to `openAutomationsModal` |
| | `handoff-mode-modal.js` | 78 | `getOtherUpstreamParents`, `promptHandoffModeModal`, `linkNodesWithConfirmation` | Merge vs. Overwrite handoff confirmation |
| | `import-conversations-modal.js` | 179 | `openImportConversationsModal` | External conversation importer modal |
| **Node Harness** | `chat-picker-helper.js` | 121 | `buildOpenChatPicker`, `buildCrossProjectPaneSelector` | Existing-chat picker & cross-project Split selector |
| | `chat-tabs-manager.js` | 197 | `createChatTabsManager` | Per-project multi-chat tabs & 2-pane split manager |
| | `chat-tabs-render.js` | 111 | `renderChatTabStrip`, `mountSplitPaneHarness` | Chat tab strip & split-pane DOM renderer |
| | `new-chat-menu.js` | 76 | `buildNewChatMenu` | `+ New Chat ▾` split-button (Project/Custom/Quick) |
| | `harness-header.js` | 195 | `buildHarnessHeader` | Node Harness header bar (Project & Impromptu) |
| | `harness-readonly-bar.js` | 51 | `buildReadOnlyBanner` | Read-only footer banner with Fork-to-Continue |
| | `harness-stream-renderer.js` | 188 | `createHarnessTrailController` | Live SSE + historical transcript trail controller |
| | `harness-stream-status.helper.js` | 55 | `applyStreamStatusEvent` | Status dispatcher (approvals, sub-agents, browser, tasks) |
| | `stream-frame-scheduler.js` | 109 | `createStreamFrameScheduler`, `snapThoughtSlice`, `createThoughtPacer` | Frame-coalesced stream render & thought pacer |
| | `harness-step-row.js` | 197 | `buildDiffPre`, `extractStepInfo`, `createStepRow`, `createSubAgentStepRow` | Collapsible tool step rows & diff `<pre>` builder |
| | `harness-approval-card.js` | 118 | `createApprovalCard` | Inline tool-approval confirmation card |
| | `harness-suback-card.js` | 62 | `isSubAgentAckContent`, `isHandoffLinkedContent`, `buildSubAgentAckCard` | Collapsible sub-agent ack & `[HANDOFF_LINKED]` cards |
| | `harness-task-bar.js` | 184 | `createHarnessTaskBar` | Pinned collapsible Harness task checklist bar |
| | `harness-task-milestone.js` | 38 | `createTaskMilestoneRow` | Inline transcript milestone row for Agent Tasks |
| | `harness-trail-nav.js` | 156 | `createHarnessTrailNav` | Scroll-aware Jump-to-Bottom / Jump-to-Top nav |
| | `harness-composer.js` | 200 | `buildHarnessComposer` | Auto-growing composer with `@`, `/`, paste, Stop |
| | `harness-composer-helpers.js` | 198 | `THINKING_OPTIONS`, `openTurnSseStream`, `openNodeEventsStream`, `loadHarnessTarget` | Composer DOM helpers, thinking select, SSE openers |
| | `harness-composer-chips.js` | 79 | `buildAttachmentPreviewUrl`, `renderComposerChips`, `renderChatAttachmentStrip` | Attachment chips, image thumbnails, folder hydration |
| | `harness-composer-mentions.js` | 98 | `buildInlineMentionToken`, `parseInlineMentions`, `syncComposerHighlightBackdrop` | Inline `@` mention parsing & highlight backdrop |
| | `harness-concurrency.js` | 51 | `normalizePastedFile`, `buildStreamingConcurrencyControls` | Streaming Queue/Steer controls & paste normalizer |
| | `harness-draft-store.js` | 76 | `loadHarnessDraft`, `saveHarnessDraft`, `loadLastModelSelection` | `localStorage` draft & last-model persistence |
| | `composer-palette.js` | 129 | `detectComposerTrigger`, `createComposerPalette` | Cursor-anchored `@` & `/` autocomplete popover |
| | `composer-palette-items.js` | 163 | `BUILTIN_SLASH`, `AT_PREFIXES`, `buildAtItems`, `buildSlashItems` | Item builders for `@` mentions & `/` actions |
| | `composer-slash-mcp.helper.js` | 93 | `parseMcpSlashCommand`, `expandMcpSlashPrompt`, `submitComposerWithMcpSlash` | `/mcp:<server>:<prompt>` expansion helper |
| | `harness-side-drawer.js` | 193 | `buildHarnessSideDrawer` | Collapsible right Inspector (Files/Tasks/Swarm/Agents/Tools) |
| | `harness-inspector-files.js` | 177 | `classifyFileToolAction`, `extractTranscriptFiles`, `renderInspectorFilesTab` | Conversation-scoped Files tab & transcript extractor |
| | `harness-inspector-tabs.js` | 139 | `renderInspectorSubAgentsTab`, `renderInspectorToolsTab` | Sub-Agents & Tools/Handoff Inspector tabs |
| | `harness-handoff-card.js` | 144 | `parseCognitiveHandoff`, `buildCognitiveHandoffCard` | Structured Cognitive Handoff card with Raw/Copy |
| | `harness-browser-pane.js` | 99 | `buildHarnessBrowserPane` | Embedded Headless Browser Preview pane |
| | `harness-subagent-bridge.js` | 91 | `createSubAgentHarnessBridge` | Live polling, follow-up, cancel, revert for sub-agents |
| | `inspector-tasks-tab.js` | 133 | `countActiveTasks`, `renderInspectorTasksTab` | Filterable Workspace Tasks Inspector tab |
| | `worktree-badge-modal.js` | 69 | `openWorktreeInspectorModal` | Per-chat Git worktree diff/merge/discard modal |
| **Swarms** | `swarm-mission-control.js` | 152 | `mountSwarmMissionControl`, `openSwarmMissionControlOverlay` | 3-pane Swarm Mission Control & overlay launcher |
| | `swarm-control-panes.js` | 184 | `renderSwarmRosterPane`, `renderSwarmBoardPane`, `renderSwarmWorkerPane` | Roster, IPC Message Board, Worker Inspector panes |
| | `inspector-swarm-panel.js` | 135 | `applySwarmEventToMap`, `subscribeSwarmEvents`, `renderInspectorSwarmSection` | Live Swarm Inspector section & `swarm.*` SSE subscriber |
| | `inspector-swarm-card.js` | 196 | `formatSwarmStatusBadge`, `formatSwarmBudget`, `renderSwarmCard` | Swarm session card (badges, budget, workers, IPC) |
| | `swarm-artifact-modal.js` | 120 | `openSwarmArtifactModal` | Paginated lossless Swarm artifact viewer modal |
| **Vault & Customizations** | `vault-key-edit-modal.js` | 87 | `openEditKeyPolicyModal` | Edit API key spend caps, alert %, hard-stop, tier |
| | `vault-model-catalog.js` | 192 | `renderVaultModelCatalog` | Model visibility, multi-select, filter, thinking level |
| | `vault-model-context-menu.js` | 76 | `createModelContextMenu` | Right-click menu for multi-selected model rows |
| | `vault-model-selection.js` | 108 | `createModelSelectionController` | Pure state controller for model visibility drafts |
| | `customizations-tabs.js` | 49 | `renderCustomizationsTab` | Router for MCP, Skills/Rules, and Memory tabs |
| | `customizations-skills-rules.js` | 165 | `renderSkillsAndRulesTab` | Skills & Rules list with search, scope & status filters |
| | `mcp-registry-panel.js` | 127 | `renderMcpRegistryPanel` | MCP Server Registry panel & action toolbar |
| | `mcp-registry-banners.helper.js` | 107 | `HEALTH_BADGE`, `resolveServerHealth`, `renderRegistryBanners` | Live MCP health badges, trust banner, diagnostics |
| | `mcp-registry-panes.helper.js` | 124 | `getServerTools`, `renderToolsPane`, `renderResourcesPane`, `renderPromptsPane` | MCP server Tools, Resources, and Prompts panes |
| | `mcp-server-modal.helper.js` | 148 | `openMcpServerModal` | Add/Edit MCP Server modal (OAuth 2.1, Vault refs) |
| | `mcp-import-wizard-modal.js` | 157 | `openMcpImportWizardModal` | Multi-Host & Raw-JSON MCP Import Wizard modal |
| | `mcp-diagnostics-modal.js` | 141 | `openMcpDiagnosticsModal` | Live MCP Diagnostics, DLP logs, Restart, OAuth |
| | `mcp-tool-runner-modal.js` | 141 | `buildArgsSkeleton`, `openMcpToolRunnerModal` | Interactive MCP Test Tool Runner + hash-drift gate |
| | `mcp-vault-secrets-modal.js` | 152 | `openMcpVaultSecretsModal` | Named Vault Secrets CRUD & workspace allowlist |
| | `mcp-skill-modals.js` | 111 | `deriveSkillSlug`, `openSkillModal` | `SKILL.md` manifest CRUD & viewer modal |
| | `rule-modal.js` | 125 | `openRuleModal` | Workspace & global `.md` rule CRUD modal |
| | `plugins-tab.js` | 167 | `renderPluginsTab` | Plugins install, Import Wizard, permission review |
| | `memory-inspector.js` | 194 | `renderMemoryInspector` | Dual-Scope `.ag-memory-mcp` & Dead-Ends explorer |
| | `memory-project-groups.js` | 58 | `renderProjectMemoryGroups` | Grouped project memory accordion renderer |
| **FinOps & Provenance** | `finops-charts.js` | 173 | `buildSpendSparkline`, `buildSpendVelocityChart` | Non-clipping SVG sparkline & spend velocity chart |
| | `finops-tables.js` | 176 | `buildTableCard`, `buildProviderUsageCard`, `buildModelUsageCard`, `exportFinOpsCsv` | Provider, Model, Project, Impromptu tables + CSV |
| | `finops-rate-modal.js` | 87 | `openEditModelRateModal` | Custom per-model $/1M token rate editor modal |
| | `provenance-inspector.js` | 77 | `colorFor`, `compactModel`, `populateFileSelect`, `renderInspector`, `renderSpanSummary` | Provenance Inspector sidebar & AST span cards |
| **Automations** | `automation-studio-canvas.js` | 116 | `renderStudioCanvas` | Visual node-chain canvas for Automation Studio |
| | `automation-studio-inspector.js` | 187 | `formatWorkflowYamlPreview`, `renderStudioInspector` | Right-hand Trigger/Cron/Shell/Agent/MCP inspector |
| | `automations-inbox-tab.js` | 131 | `loadAutomationModels`, `renderAutomationsInboxPane` | Starter Templates, Cron Schedules & Runs Inbox |
| | `automations-modal.js` | 128 | `openAutomationsModal` | Quick-execute Automations & Macros modal |
| **Settings & Shared** | `settings-tabs-core.js` | 183 | `renderModelsTab`, `renderHarnessTab`, `renderFinOpsTab` | Settings tabs 1–3 (Models, Harness, FinOps) |
| | `settings-tabs-extra.js` | 136 | `renderAppearanceTab`, `renderShortcutsTab`, `renderDataArchiveTab` | Settings tabs 4, 7, 8 (Appearance, Shortcuts, Archive) |
| | `settings-tab-api.js` | 121 | `renderApiTab` | Settings tab 6 (API Tokens, Webhooks, Proxy/MCP) |
| | `launchpad-lists.js` | 183 | `buildWorkspaceBuckets`, `createImpromptuCard`, `createWorkspacesCard` | Launchpad Impromptu & Workspace Registry cards |
| | `confirm-modal.js` | 91 | `openConfirmModal`, `promptArchiveNode`, `promptDeleteNode` | Reusable confirmation & archive/delete dialogs |
| | `file-viewer-modal.js` | 127 | `openFileViewerModal` | In-app workspace file & unified diff viewer modal |
| | `markdown-renderer.js` | 184 | `renderSafeMarkdown` | CSP-safe pure-DOM Markdown block renderer |
| | `markdown-inline.js` | 123 | `renderInlineMarkdown`, `stripMarkdownPreview` | CSP-safe inline Markdown & plain-text stripper |

---

## 7. Modal, Drawer & Overlay Inventory

All modals mount into `#modal-root` via `mountModal` (`.modal-backdrop` + `.modal-dialog` with Escape/backdrop dismissal).
- **Global Overlays:** Command Palette (`Ctrl+K`, [`11-command-palette-modal.png`](./screenshots/11-command-palette-modal.png)), Workspace Quick Switcher ([`13-workspace-switcher-modal.png`](./screenshots/13-workspace-switcher-modal.png)), Multi-LLM Routing Hub popover ([`12-llm-switcher-menu.png`](./screenshots/12-llm-switcher-menu.png)), Cross-Project Pending Approvals modal, Add/Create/Clone Project modal, In-App Directory Browser.
- **View-Specific Modals:** Create/Link/Group DAG modals, Import Conversations modal, Handoff Mode (Merge vs. Overwrite) modal, Automations Quick-Run modal, File/Diff Viewer modal, Worktree Inspector modal, Swarm Mission Control overlay & Artifact Viewer, Edit Key Policy modal, Edit Model Rate modal, MCP Server/Import/Diagnostics/Tool-Runner/Vault-Secrets modals, Skill & Rule CRUD modals, Confirm/Archive/Delete modals.
- **Toast Stack:** `#toast-root` (`.toast-stack`) renders auto-dismissing (`3600ms`) `.toast` / `.toast.is-error` notifications.

---

## 8. Observed UI/UX Debt & Overhaul Recommendations

Based on both the code audit and visual inspection of all 21 screenshots:

1. **Inline Style Proliferation vs. Design Tokens:**
   - `index.html` and several view files (`launchpad.view.js`, `provenance-blame.view.js`, `finops-hardware.view.js`, `vault-mcp.view.js`) pass inline `style` objects (`fontSize: '11px'`, `gap: '8px'`, hardcoded `#34D399` / `#FB7185` / `#6EE7B7`) instead of semantic CSS classes and tokens. Consolidating typography scale, spacing scale, and semantic status tokens into `theme.css` / `components.css` will make theming consistent.
2. **Relative Stylesheet Path Bug in `index.html`:**
   - Line 19 uses `<link rel="stylesheet" href="./styles/switcher.css" />` while all other 13 stylesheets use `/styles/...`.
3. **Header & Chrome Stacking Density in Node Harness (`03-node-harness-chat.png`):**
   - When inside Node Harness, 4 horizontal bars stack above the conversation trail: `.os-chrome` (30px) + `#project-bar` + `.topbar` (48px) + `.chat-tabs-strip` + `.harness-header` + `.harness-task-bar`. Merging or tightening chrome/tab/header hierarchy will reclaim significant vertical viewport space.
4. **Action Button Wrapping in Dense Tables (`06a-vault-keys.png`):**
   - In the Zero-Trust Key Enclave table, the 6-button `ACTIONS` cell wraps into two rows (`Edit Caps`, `Pause`, `Set Free`, `Models` / `Discover`, `Revoke`), inflating row height. Converting secondary actions into a compact overflow menu (`⋯`) will make tables cleaner.
5. **DAG Card Micro-Zoom Legibility (`02-conversation-graph-dag.png`):**
   - At `48%` (`Zoom: MICRO`), node card titles and metadata truncate aggressively and group frames overlap slightly (`Discovery, Design & Plan` vs `Implementation & Verification`). Semantic zoom levels should switch cleanly between compact pill nodes (micro) and full metadata cards (macro).
6. **Empty-State Visual Hierarchy (`04-code-provenance.png`, `07-swarm-mission-control.png`, `06b-vault-mcp-registry.png`):**
   - Empty states currently render plain centered muted text inside bordered boxes; adding actionable empty-state CTAs (e.g., "Launch a Swarm", "Add First MCP Server", "Run a Turn to Record Provenance") will improve first-run UX.
7. **200-Line Modularity Gate Planning:**
   - Any new CSS design system overhaul should be structured into small, single-responsibility token/primitive files (e.g. `tokens.css`, `typography.css`, `surfaces.css`, `buttons.css`, `forms.css`) so every file stays comfortably under the `200`-line limit enforced by `npm run check:modularity`.

---

## 9. Screenshot Index (`1440×900`, Captured Against Live `ControlPlaneServer`)

| # | Screen / State | File |
| :---: | :--- | :--- |
| 1 | Projects & Launchpad (`Ctrl+0`) | [`01-launchpad.png`](./screenshots/01-launchpad.png) |
| 2 | Conversation Graph / DAG (`Ctrl+1`) | [`02-conversation-graph-dag.png`](./screenshots/02-conversation-graph-dag.png) |
| 3 | Node Harness & Chat + Inspector | [`03-node-harness-chat.png`](./screenshots/03-node-harness-chat.png) |
| 4 | Code Provenance Treemap & Blame (`Ctrl+2`) | [`04-code-provenance.png`](./screenshots/04-code-provenance.png) |
| 5 | FinOps Quota Center & Hardware Governor (`Ctrl+3`) | [`05-finops-hardware.png`](./screenshots/05-finops-hardware.png) |
| 6a | Vault & MCP — Zero-Trust Key Vault (`Ctrl+4`) | [`06a-vault-keys.png`](./screenshots/06a-vault-keys.png) |
| 6b | Vault & MCP — MCP Server Registry | [`06b-vault-mcp-registry.png`](./screenshots/06b-vault-mcp-registry.png) |
| 6c | Vault & MCP — Skills (`SKILL.md`) & Rules | [`06c-vault-skills-rules.png`](./screenshots/06c-vault-skills-rules.png) |
| 6d | Vault & MCP — Plugins | [`06d-vault-plugins.png`](./screenshots/06d-vault-plugins.png) |
| 6e | Vault & MCP — Project Memory (`.ag-memory-mcp`) | [`06e-vault-memory.png`](./screenshots/06e-vault-memory.png) |
| 7 | Swarm Mission Control (`Ctrl+5`) | [`07-swarm-mission-control.png`](./screenshots/07-swarm-mission-control.png) |
| 8a | Automation Studio — Node Builder | [`08a-automations-studio-builder.png`](./screenshots/08a-automations-studio-builder.png) |
| 8b | Automation Studio — Templates & Inbox | [`08b-automations-studio-inbox.png`](./screenshots/08b-automations-studio-inbox.png) |
| 9a | Matrix Settings — Providers & Models (`Ctrl+,`) | [`09a-settings-models.png`](./screenshots/09a-settings-models.png) |
| 9b | Matrix Settings — Agent Harness & Safety | [`09b-settings-harness.png`](./screenshots/09b-settings-harness.png) |
| 9c | Matrix Settings — Workspace & Appearance | [`09c-settings-appearance.png`](./screenshots/09c-settings-appearance.png) |
| 9d | Matrix Settings — API, Tokens & Webhooks | [`09d-settings-api.png`](./screenshots/09d-settings-api.png) |
| 10 | Workspace Settings | [`10-workspace-settings.png`](./screenshots/10-workspace-settings.png) |
| 11 | Command Palette Modal (`Ctrl+K`) | [`11-command-palette-modal.png`](./screenshots/11-command-palette-modal.png) |
| 12 | Multi-LLM Routing Hub Popover | [`12-llm-switcher-menu.png`](./screenshots/12-llm-switcher-menu.png) |
| 13 | Workspace Quick Switcher Modal | [`13-workspace-switcher-modal.png`](./screenshots/13-workspace-switcher-modal.png) |
