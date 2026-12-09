# Matrix design system (v3)

Status: ready for implementation. The five themes (section 4) are agreed in shape (three dark, one mid-tone, one light); exact values for Dusk and Sakura Mochi are expected to be tuned later, which is safe because themes only set tokens.
Companion files: `ui-styles/tokens.css`, `ui-styles/theme-{graphite,ink,contrast,dusk,mochi}.css`, `ui-styles/aliases.css`.

## 0. How agents use this file

- Read it fully before touching `apps/desktop/src/ui/`. Where a rule here conflicts with existing code, the rule wins. Where a rule is missing, choose the quieter option and say so in the PR.
- Do not change behaviour, IPC channels, data shapes, or security posture while restyling. If a UI change needs one, stop and describe it.
- Work in the order in section 12. Each phase must build, run, and pass `npm run check:modularity` and `npm run check:design-tokens`.

## 1. What the UI is for

Matrix is a local-first control plane for coding agents: many models, many projects, parallel chats and swarms, running under gates, sandboxes, budgets and scheduled automations. A developer sits in it for hours. The UI is an instrument for supervision and inspection, not a chat app and not an IDE (Monaco is for inspection and surgical edits only).

At any moment it must answer three questions at a glance:
1. What is running, and what is waiting on me?
2. Who produced this (which model, or a human), what did it cost, and did it survive into the code?
3. Is anything unsafe, over budget, or stuck?

Design for the polyglot engineer (many providers, failover), the cost-conscious lead (budgets, per-feature cost) and the audit lead (provenance, traceability).

## 2. Engineering envelope (non-negotiable)

The UI is vanilla ES modules and CSS, served as static files, under a strict CSP and a 200-line-per-file gate.

1. Every `.js`, `.css`, `.html`, `.ts` file stays at or under 200 lines. Split by responsibility. Icon sprites and font files are not counted, which is one reason icons are delivered as an SVG sprite.
2. CSP is `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:`. No CDN, no remote fonts, no eval. `unsafe-inline` styles exist but are banned by this system: no inline `style` objects, no hardcoded colours or sizes in JS. Dynamic geometry (a node's x/y, a bar's width) is set with `el.style.setProperty('--x', ...)` and read by a CSS rule.
3. No `innerHTML` with anything dynamic. Build DOM with `createElement`, `createElementNS`, and `textContent`. A tiny `h(tag, attrs, children)` helper in `components/dom.js` is the only way views create elements.
4. No bundler. Files must be valid native ESM and CSS. Use `@import`-free CSS: list stylesheets in `index.html` with absolute paths (`/styles/...`). Fix the current `./styles/switcher.css` relative-path bug while there.
5. Raw secrets never reach the renderer. Nothing in the UI reveals, copies, exports, logs or holds a decrypted key. Only hints and ids exist client-side.
6. State is expressed with `data-*` attributes and classes (`data-state="running"`, `aria-selected`), never by inline style.

Stylesheet plan under `ui/styles/` (all under 200 lines; split further as needed):
`fonts.css`, `tokens.css`, `theme-*.css`, `aliases.css` (temporary), `base.css` (reset, scrollbars, focus), `type.css`, `shell.css`, `nav.css`, `buttons.css`, `forms.css`, `surfaces.css`, `tables.css`, `overlays.css` (menus, popovers, modals, drawers, toasts), `states.css`, then one file per view family (`graph.css`, `chat.css`, `usage.css`, `swarm.css`, `studio.css`, `settings.css`).

## 3. The core idea: authorship is the only colour

Matrix's distinctive data is provenance. So colour is spent on exactly one thing: which provider authored something.

- Chrome (title bar, rail, panels, buttons, tabs, inputs) is neutral. There is no brand accent. The amber accent, amber glows, amber primary buttons and amber focus rings are retired.
- Anything with an author carries a **spine**: a 3px vertical bar in the provider's colour on its leading edge. Graph nodes, chat turns, blame lines, treemap tiles, usage rows, key rows, terminal tabs, swarm workers. One device, learned once.
- Human-authored content has no spine. Uncoloured means a person wrote it.
- Colour is never the only carrier of meaning. Every provider also has a monogram glyph and its name in text wherever there is room.
- Status colours (ok, warn, danger) appear only as small icons and text, never as spines, never as card fills, and always with an icon.
- When two models from the same provider appear side by side (Arena), the spine is identical and the model name distinguishes them.

Provider tokens are `--mx-prov-anthropic|gemini|openai|openrouter|local`, and every provider not in that list (Groq, DeepSeek, xAI, Mistral, Together, Cerebras) uses `--mx-ink-3` with its monogram. One helper, `providerToken(id)` in `components/provider.js`, returns `{ cssVar, glyph, label }`. No view maps providers to colours itself.

## 4. Themes

### 4.1 Mechanism
- `html[data-theme="graphite|ink|contrast|dusk|mochi"]`, set by `applyAppearanceSettings`. Persist in settings. Add a "System" option mapping OS light to `mochi` and OS dark to `graphite`.
- The existing "Obsidian glass intensity" setting is removed (glass and `backdrop-filter` are retired). Replace it with "Theme". Keep "Interface density" (`data-density`) and "Base UI font size".
- A theme sets colour, shadow and radius tokens only. A theme may not change layout, spacing, type scale or icon geometry. Components never contain colour values; they reference `--mx-*` tokens.
- Required token set (every theme must define all of them): `--mx-canvas|panel|raised|overlay`, `--mx-line-subtle|line|line-strong|line-control`, `--mx-ink-1|2|3|inverse`, `--mx-sel`, `--mx-focus`, `--mx-prov-*` (5), `--mx-ok|warn|danger`, `--mx-tint-warn|danger`, `--mx-shadow-float`, `--mx-r-data|control|float`.
- Surfaces step by lightness, never by glow: canvas (app background, graph) then panel (sidebars, tables) then raised (inputs, hovered rows, node bodies) then overlay (menus, dialogs). Only overlay uses a shadow.
- `--mx-line-control` is the border of inputs and buttons and must be at least 3:1 against the surface it sits on. `--mx-line` and `--mx-line-subtle` are decorative dividers.

### 4.2 The five themes

| Theme | Kind | Canvas / panel / raised | Ink 1 | Mood |
|---|---|---|---|---|
| Graphite (default) | dark | `#1A1C20` / `#212429` / `#292D33` | `#ECEAE5` | Cool neutral graphite. The reference theme. |
| Ink | dark | `#11131A` / `#171A23` / `#1E222D` | `#E8EAF2` | Blue-black, lowest luminance, flattest surfaces. |
| Contrast | dark, high contrast | `#050505` / `#0D0D0D` / `#171717` | `#FFFFFF` | Near-black, strong borders, brighter provider hues. Meets WCAG AAA for text (ink 3 is 9.9:1 or better). For accessibility, glare, projectors and screen shares. |
| Dusk | mid-tone | `#363A41` / `#3D424A` / `#454A53` | `#F4F4F2` | Neutral mid grey for bright rooms without going fully light. |
| Sakura Mochi | light | `#F6EFEC` / `#FBF7F5` / `#FFFFFF` | `#2A2226` | Rice-paper white with a faint blush, plum-black ink, selection in soft sakura (`#F3D6DC`), softer radii (3/8/14px). |

All five keep the same rules: neutral chrome, primary buttons filled with `--mx-ink-1` (text `--mx-ink-inverse`), focus ring in `--mx-ink-1`. Sakura Mochi's pink appears only as the selection and hover tint, not on buttons or links, so it reads as a palette rather than an accent. Provider hues are retuned per theme: lighter on Dusk, darker on Mochi, so each stays at 4.4:1 or better against the panel. The token files record measured contrast: ink 1 is 8:1 or better on every surface of every theme, ink 3 is at least 4.8:1 on the worst surface, control borders are at least 3:1.

Decisions recorded: Dusk is the mid-tone "neutral" theme; Sakura Mochi is the only light theme for now; Contrast replaced the earlier Umber proposal because it adds an accessibility capability the other dark themes lack, instead of a third near-identical dark.

### 4.3 Plugin contract
Tier 2 plugin UI panels run in sandboxed iframes that receive the active theme. Inject `data-theme` and the full `--mx-*` set. Token names are a public API: adding is fine, renaming or removing is a breaking change and needs a version bump. Tier 1 plugins may contribute a theme file; validate that it defines every required token and that ink and control-border contrast pass before it can be selected.

### 4.4 Migration
`aliases.css` maps every legacy token (`--bg-*`, `--accent-*`, `--text-*`, `--radius-*`, glass and amber shadows) onto `--mx-*` so unmigrated views keep working. Delete it when `check:design-tokens` reports no legacy uses.

## 5. Typography

- Fonts are bundled in `ui/assets/fonts/` as variable `woff2` and declared in `fonts.css` with `font-display: swap`. **Hanken Grotesk** for UI, **Commit Mono** for literal machine text. Both are open-licence; keep the licence files beside them. Always keep the system fallback stacks from `tokens.css`.
- Root font-size is the user's base size setting (default 13px). All type tokens are rem multiples, so the setting scales everything. Layout dimensions stay in px.
- Sans is the default for everything, including numbers. Use `font-variant-numeric: tabular-nums` on any number that sits in a column or updates live.
- Mono only for text someone might paste into a terminal or compare character by character: paths, git URLs, hashes, key hints, model ids, code, worktree names. Never for headings, labels, buttons, nav or metrics.
- Sentence case. Remove every ALL CAPS and letter-spaced label ("PROJECT LAUNCHPAD", "WORKSPACE COMMAND HUB / CTRL+0", "RECENT & SAVED WORKSPACES"). If a section needs a label, it is the heading.
- Minimum text size is 12px (`--mx-fs-small`). `--mx-fs-caption` (11px) is for graph node metadata only.

| Role | Token | Size | Weight |
|---|---|---|---|
| Page title | `--mx-fs-page` | 20 | 600 |
| Section title | `--mx-fs-title` | 14 | 600 |
| Body, controls | `--mx-fs-body` | 13 | 400 |
| Secondary, table headers | `--mx-fs-small` | 12 | 400 |
| Graph captions | `--mx-fs-caption` | 11 | 500 |
| Page metric (one per page) | `--mx-fs-metric` | 28 | 500 |

## 6. Iconography: a custom set

Today's icons are a mix of Unicode and emoji (🌐 Browser, 🌿 Worktree, ⚡ Automations, ✋ Pan, ↗, ✓, ✕). They are the single clearest tell of a generated interface. Replace all of them with one drawn set. No emoji or symbol glyphs in any UI string, enforced by lint.

### 6.1 Construction rules
- Grid: 20×20 viewBox, 2px safe margin (live area 16×16). Rendered at 16px (dense UI, tables, tabs), 20px (rail, buttons) or 24px (empty states, section headers). No other sizes.
- Stroke 1.5px at 20px, round caps and joins. The viewBox is scaled per render size, so `ui-assets/icons.css` adjusts stroke-width to keep the line weight constant: 1.75 at 16px, 1.5 at 20px, 1.25 at 24px.
- Angles are 90°, 45° and circles only. Rectangles have 2px corner radii. Keep a consistent 1.5px minimum gap between strokes.
- **Signature**: icons that involve graphs, authorship or live state use one small filled dot (3 to 4px, radius 1.5 to 2 in the grid), the "node", placed on the subject (the active item, the author, the live point). Maximum one dot per icon. This echoes the graph and the spine and is what makes the set recognisably Matrix. Provider monograms are the exception: filled glyphs in the same grid.
- `fill: none; stroke: currentColor` everywhere so icons take ink and state colour from CSS. Never bake colours into the SVG. Filled parts (the node dot, the provenance spine) carry `fill="currentColor" stroke="none"` as attributes inside the sprite, because page CSS cannot reach into an externally referenced sprite; stroke and fill defaults come from `.mx-icon` through inheritance.
- Do not use an off-the-shelf icon library as the final set. A stand-in during development must be tagged `data-placeholder` and tracked until replaced.

### 6.2 Delivery
- One sprite, `ui/assets/icons.svg`, containing `<symbol id="mx-graph" viewBox="0 0 20 20">…</symbol>` entries. Same-origin external sprites load under the CSP.
- `components/icon.js` exports `icon(name, { size = 16, label })`, building `<svg class="mx-icon" data-size="16" aria-hidden="true"><use href="/assets/icons.svg#mx-name"/></svg>` with `createElementNS`. If `label` is passed, drop `aria-hidden` and add `role="img"` and `aria-label`. Icon-only buttons must have a visible tooltip and an `aria-label`.
- Names are `mx-<kebab-case>`. A dev-only `/styleguide` page renders every icon at 16, 20 and 24 on all five themes.
- **Batch 1 is drawn and delivered** in `ui-assets/` (`icons.svg` with 50 symbols, `icon.js`, `icons.css`), with a preview sheet in `matrix-icons-preview.html`. Place them at `ui/assets/icons.svg`, `ui/components/icon.js` and `ui/styles/icons.css`. New icons must follow the same construction rules and be added to the sprite in the same style; review each at 16, 20 and 24px in all five themes.

### 6.3 Inventory (names to draw)
- **Navigation**: home, graph, swarm, automation, provenance, usage, tools, keys, settings, project-settings, chat, panel-toggle, inspector-toggle, dock-toggle, command (⌘K).
- **Node and task states**: queued, running, needs-you, gated, done, dead-end, failed, archived, skipped, blocked, waiting, conflict.
- **Actions**: add, close, search, filter, sort, layout, link, group, fork, hot-swap, rollback, send, stop, queue, steer, attach, mention, slash, thinking, gate, split, worktree, browser, copy, edit, delete, archive, pin, open-external, refresh, export, import, play, pause, unload, overflow, chevron-up/down/left/right, drag-handle, zoom-in, zoom-out, fit.
- **Objects**: file, folder, diff, branch, merge, terminal, database, memory, adr, skill, rule, plugin, mcp-server, webhook, api-token, cron, cost, token, cache, clock, cpu, ram, gpu, local-model, cloud-model.
- **Security**: shield, lock, key-sealed, sandbox-kernel, sandbox-container, sandbox-off, trust-workspace, allowlist, redaction, loopback. There is deliberately no "eye" or "reveal" icon for secrets.
- **People and providers (monograms)**: human, anthropic, gemini, openai, openrouter, groq, deepseek, xai, mistral, together, cerebras, local. Draw original monograms in the set's geometry; do not copy vendor logos.

Roughly 110 symbols. **Drawn in batch 1:** home, graph, swarm, automation, provenance, usage, tools, keys, settings, project-settings, chat, panel-toggle, inspector-toggle, dock-toggle, command; queued, running, needs-you, gated, done, dead-end, failed, archived, skipped, blocked, waiting, conflict; send, stop, queue, steer, attach, mention, slash, thinking, gate, split, worktree, browser, fork, hot-swap, rollback, add, close, search, overflow, and the four chevrons. **Still to draw:** the remaining actions (filter, sort, layout, link, group, copy, edit, delete, archive-action, pin, open-external, refresh, export, import, play, pause, unload, drag-handle, zoom, fit), objects, security icons, and provider monograms.

## 7. Shell and navigation

### 7.1 Why it is organised this way
The app has four scope levels: window, project, perspective, node. Navigation should show which level a control belongs to, and put frequent controls where the eye and cursor already are.
- Window-level things (which project, what needs me) sit at the top edge, always visible.
- Perspective-level navigation is a vertical icon rail on the left, the standard place for "where am I working".
- Ambient telemetry the user glances at but rarely acts on sits at the bottom edge.
- Per-object detail sits in a right-hand inspector, where it can be opened without losing the main view.
- Per-turn controls (model, thinking, gate, send) sit next to the composer, because that is where they take effect.

### 7.2 Layout

```
┌─────────────────────────────────────────────────────────────────────────┐
│ title bar 36px  [Matrix ● ] [Other ▸] [+]         ⚑ 2 need you  ─ □ ✕   │
├──────┬──────────────┬───────────────────────────────────┬───────────────┤
│ rail │ conversations│ breadcrumb · view actions     ⌘K  │ inspector 380 │
│ 56px │ panel 248px  ├───────────────────────────────────┤ (contextual,  │
│      │ (collapsible)│ main view                         │  collapsible) │
│      │              ├───────────────────────────────────┤               │
│      │              │ dock: Terminal · Security log     │               │
├──────┴──────────────┴───────────────────────────────────┴───────────────┤
│ status bar 26px   engine · ollama │ cpu · ram · vram │ spend today │ sync │
└─────────────────────────────────────────────────────────────────────────┘
```

(The window-control glyphs above are ASCII only for this diagram; the product uses drawn icons.)

### 7.3 Zones

**Title bar (36px, replaces the OS strip and the project bar).** Draggable region. Left: project tabs. A tab shows a monogram, the name, a running dot when a turn or swarm is active, and an approvals count when something is waiting. Tabs reorder by drag, close on middle-click, and pop out into a window from the tab menu. The overflow button opens the project switcher. Right: the **attention tray** button ("2 need you", hidden at zero), then the window controls. Latency and "control plane online" leave this bar; the status bar owns them. The text "Matrix Control Plane — Autonomous Orchestrator" is removed.

**Rail (56px).** Icons only, grouped by purpose with 12px gaps instead of dividers:
- Work: Home, Graph, Swarms, Automations.
- Insight: Provenance, Usage.
- Bottom, anchored: Tools, Keys, Settings, then the collapse toggle.

Project-scoped items dim when no project is open. The active item has `--mx-sel` background and a 2px ink bar on its leading edge. Every item has a tooltip with its name and shortcut. Existing shortcuts are kept: Ctrl+0 Home, Ctrl+1 Graph, Ctrl+2 Provenance, Ctrl+3 Usage, Ctrl+4 Tools, Ctrl+5 Swarms, plus Ctrl+6 Automations, Ctrl+7 Keys, Ctrl+, Settings, Ctrl+K palette.

**Conversations panel (248px, collapsible with Ctrl+B).** Replaces the old sidebar list. A project switcher header (monogram, name, branch or VCS badge, gear for project settings), then conversations grouped by epic or group, each row: state icon, title (no ellipsis lost to a status word), cost on hover, a spine for its provider. Quick chats sit in their own collapsible group at the bottom, and background tasks under them. "New" is a single split button at the top of the panel. The panel is visible by default on Graph, Chat and Swarms and hidden on Settings, Tools, Keys and Usage, where it is not useful.

**Main view header (40px).** Breadcrumb on the left (project, then perspective, then node) and view-specific actions on the right. The command palette trigger lives here as a search field showing the shortcut. The model picker, CPU, RAM, VRAM and spend no longer appear here.

**Inspector (380px, resizable 320 to 560).** Appears per view when something is selected, and in Chat by default. Tabs are icon plus label with a count badge, in one row; when they would wrap, show icons only with tooltips. Chat inspector tabs: Files, Tasks, Swarm, Agents, Tools.

**Dock.** Resizable bottom panel for the integrated terminal and the Security log, toggled with Ctrl+`. It is per project and remembers its height. Terminal tabs carry the spine of their attributed node.

**Status bar (26px).** Left: engine and Ollama state. Centre: CPU, RAM and VRAM as small text values with a dot only when above the governor threshold. Right: today's spend, security alert count, sync. Every item is clickable and navigates to the place that explains it (spend goes to Usage, VRAM to the hardware governor).

### 7.4 Responsive behaviour
- Under 1120px wide: the conversations panel auto-hides (rail stays), the inspector becomes a drawer.
- Under 720px: the rail becomes a bottom tab bar with the six most-used items and an overflow, the status bar shows spend and attention only.
- Pop-out windows (opened by `?workspaceId=...&view=...&nodeId=...`) hide the title-bar tabs and the rail and show only breadcrumb, main view and status bar.

## 8. Components

Naming: classes use the `mx-` prefix and a flat BEM style (`mx-btn`, `mx-btn--primary`). State goes in `data-*` and ARIA attributes. Each component is a CSS block in a themed file plus an ESM factory that returns a DOM element. Specs:

- **Button.** Primary (fill `--mx-ink-1`, text inverse; at most one per region), secondary (1px `--mx-line-control`, transparent), ghost (toolbars), destructive (secondary until hover, then danger text and border). Labels start with a verb, have no arrows and no emoji: "Open workspace", "Send turn", "Seal key". Icon buttons are 28px (compact) to 36px (comfortable) square. Destructive actions never have a resting red fill and always confirm, naming the object.
- **Input, select, textarea.** `--mx-raised` fill, 1px `--mx-line-control`, `--mx-r-control`. Label above in 12px ink-2, sentence case. Placeholders are example values, not instructions. Replace native `<select>` with the popover list component wherever the options have structure (models, providers); keep native selects for short plain lists.
- **Checkbox, switch.** Drawn custom controls; a switch for immediate settings, a checkbox for form fields.
- **Segmented control.** For 2 to 4 mutually exclusive views (Active / Archived, Global / This project, Line blame / AST spans, 24h / 7D / 30D). Replaces the amber-filled pill groups.
- **Tabs.** Underline, 2px ink indicator, counts in ink-3. Used for in-page sections of up to five items. Anything with more is a left sub-nav.
- **Status.** Icon plus text ("Active", "Needs review"). No filled pills for status. Pills are for removable filters and tokens only.
- **Provider chip.** Spine, monogram, name. Reduce to monogram and spine in dense contexts.
- **Panel.** `--mx-panel`, 1px `--mx-line-subtle`. Docked panels have no radius; floating ones use `--mx-r-float`. Active is shown by spine or `--mx-sel`, never by glow or coloured border.
- **Table.** Row height from `--mx-row`. Sticky header, 12px ink-2. Numeric columns right-aligned and tabular. Hover `--mx-raised`. A row's primary action is Enter; secondary actions live in an **overflow menu** (⋯) revealed on hover and focus. A row shows at most one visible action button. This fixes the six-button key rows.
- **Popover, menu, drawer, dialog.** Overlay surface plus `--mx-shadow-float`. Dialogs are for confirmation only. Rarely used forms (add key, clone repository, install plugin, add MCP server, mint token) open in a right drawer. Escape closes the top layer; focus returns to the trigger.
- **Tooltip.** Name and shortcut for icon controls; one plain sentence (under 120 characters) for product terms: Arena, Hot-swap, Enclave, Governor, Confidence gate, Handoff.
- **Toast.** Bottom-right, above the status bar, 4s, one line plus optional action. Errors persist until dismissed and say what failed and what to do.
- **Empty state.** Left-aligned: heading saying what is missing, one sentence on why it matters, the action that fixes it ("No MCP servers yet. Add one so agents can reach your tools. [Add server] [Import from another app]"). No illustrations, no "No data".
- **Command palette.** A single, wide palette with one input. Results are grouped (Recent, Navigate, Conversations, Projects, Actions), shortcuts right-aligned, and prefixes narrow it: `>` actions, `@` conversations, `#` projects. Replaces the separate workspace switcher modal: "Switch project" opens the palette pre-filtered to projects, and the title-bar overflow button does the same.

## 9. Cross-cutting patterns

### 9.1 State registry
One vocabulary, one set of icons, used on nodes, tasks, swarm workers and the conversation list. State is always icon plus text.

| State | Used by | Icon | Treatment |
|---|---|---|---|
| Queued / pending | node, task | queued | ink-3 |
| Running / in progress | node, task, worker | running | ink-1; the icon pulses (2s opacity) |
| Needs you / waiting approval | node, worker | needs-you | warn icon; adds the item to the attention tray |
| Gated | node | gated | ink-2; text names the gate ("Waiting for 95% confidence") |
| Waiting | worker | waiting | ink-3; "zero-cost wait" |
| Blocked | task | blocked | ink-2; names the blocker |
| Conflict | swarm | conflict | danger icon; opens the merge decision |
| Done / completed | node, task | done | ink-2 |
| Skipped | task | skipped | ink-3 |
| Dead end | node | dead-end | title in ink-3, spine kept |
| Failed | node, task | failed | danger icon |
| Archived | node | archived | ink-3, collapsed by default |

### 9.2 Decision card and attention tray
Matrix regularly stops to ask. All such moments use one component: a decision card with a one-line title (what is blocked and why), one or two lines of specifics, and 2 to 3 buttons.
- The recommended, safe action is primary and first. Destructive or permission-widening actions are never primary.
- Consequences are shown before the click.
- If a policy will auto-resolve it, show the countdown and a Cancel button.
- Cards never block the app: other agents keep running. They render inline in the node's chat, in the attention tray, and as a banner on the selected graph node, from the same state.
- The tray is daemon-wide and cross-project. Because any window can resolve an approval and the first wins, a card resolved elsewhere collapses to "Resolved in another window" instead of vanishing.
- Resolved cards collapse to a one-line record in the node history.

Catalogue (content, not new layouts):
- Quota failover: "Claude hit its rate limit on [node]. Resume on Gemini?" Buttons: Hot-swap to [model] (primary), Wait for cooldown, Choose model. Shows what carries over (plan steps, file invariants, dead ends skipped). The same card covers auto-failover with a countdown.
- Hardware admission: VRAM now versus the requested model, with Queue, Downshift to the loaded model, and Overflow to cloud for this turn.
- Elevation and tool approval: the command, why it needs permission, Allow once (primary), Allow this prefix, Deny.
- File collision: Wait, Proceed anyway, Fork into isolated worktree.
- Swarm conflict: names the conflicting files; Spawn resolver agent, Open diff.
- MCP: schema changed since approval (Block tool primary, Re-approve), auth required (Sign in), untrusted workspace (Trust workspace, Vault and allowlist).
- Plugin install: permission and integrity review of requested scopes and entry points, with the digest shown.
- Handoff: Merge or Overwrite, each with a one-line consequence.
- Three-strike halt and confidence gate: stated reason, Review attempts, Retry with another model, Take over.
- Unattended automation blocked on a destructive action: shown in the runs inbox with the blocked step.

### 9.3 Survival bar
A 6px horizontal bar for spend or lines split into survived and wasted. Survived is a solid fill in the provider colour; wasted is a diagonal hatch in `--mx-line-strong`. Numbers are always printed beside it.

### 9.4 Sandbox badge
Small text badge ("Kernel sandbox", "Container sandbox", "Unsandboxed (approved once)") on terminals, nodes and MCP servers. The last is warn-coloured and shown wherever an elevated command runs.

### 9.5 Forms and destructive actions
Settings autosave per control with a "Saved" note in ink-3, except groups that must be applied together (budget caps), which get a single Save in the group footer. No page-level "Save Changes" that sits disabled. Deletion, revoke, wipe and archive all use the confirm dialog naming the object and the effect.

## 10. Screens

### 10.1 Home (was Projects & Launchpad)
- Replace the hero and the three equal creation cards. Lead with **recent projects** as a table: monogram, name, path (mono, middle-truncated), VCS, last opened, active conversations, running dot, approvals count. The most recent row has the primary "Resume".
- Toolbar: "Add project" split button (New, Open folder, Clone) opening one right drawer with a segmented control for the three modes. Open shows detected stack as plain text, not pills.
- Below: Quick chats (Active / Archived segmented control, quick-chat input) and a "Needs you" list mirroring the tray. Remove the KPI boxes; their data lives in the status bar.

### 10.2 Graph
- Toolbar in two clear groups: view (Pan/Select, zoom level, filters, sort/layout, search) and create (Conversation, Temp node, Import, Link). Automations leaves this toolbar and becomes a rail item. Node and edge count move to the status area of the canvas.
- Semantic zoom: far (under 50%) spine, title, state icon only; mid (50 to 100%) adds phase, model glyph, cost; near (over 100%) adds state label, tokens, worktree, last activity. Groups never overlap: auto-layout reserves frame padding.
- Node card: `--mx-raised`, `--mx-r-float`, spine, state per 9.1, no glow. Ports appear only on hover or while connecting.
- Edges by line style: dependency solid, handoff dashed, hot-swap solid with a swap glyph, arena fork as a split pair. Labels on hover or selection.
- Context menu: Open chat, Fork arena, Hot-swap model, Open review, Open worktree, Roll back last turn, Archive, Delete (last, confirms).
- Floating selection bar for group and unlink stays; use the segmented and button primitives.

### 10.3 Chat (node harness)
Collapse six bars into three:
1. **Chat tabs** (editor-style, in the main view header band): tabs with spine and state icon, "+" new chat split button, split-view toggle.
2. **Node header (40px, one row)**: back to graph, inline editable title, state, provider chip with model, cost and tokens, then Inspector toggle. Phase, group, temp, automations, browser, archive and delete move into an overflow menu; Worktree is a visible badge only when the chat is isolated.
3. **Task bar**: the pinned checklist stays directly under the header, collapsed to one line ("Tasks 3 of 7") until expanded.

The transcript uses a spine per turn, tool steps collapse to one line with state icon, approval cards use the decision card, and milestones are a single quiet row.

**Composer**: one auto-growing textarea. Left cluster: attach (drawn icon); `@` and `/` open inline pickers when typed, so the Mention and Actions buttons go away. Right cluster, in order: model chip (opens the model picker), thinking level (icon with level), gate indicator ("Gate 95%, confidence 88%"), then the primary Send button. While a turn streams, Send becomes Stop, and Queue and Steer appear as a split next to it. Orchestrate becomes a toggle in the model picker.

**Model picker (replaces the Model Routing Hub flyout)**: a popover anchored to the model chip. A segmented control at the top sets what the choice applies to: This chat, Orchestrator, Sub-agents. Search field. Pinned and recent models first. Then provider groups (collapsible, with spine, monogram and count). Rows show model name, mono id, context size, a thinking icon if supported, local or cloud icon and price per million tokens. Footer: Auto-fallback toggle, and secondary Hot-swap and Fork arena actions (also available in the node overflow). Replace the nested hover flyout with in-popover expansion so it is keyboard- and touch-friendly.

### 10.4 Provenance
- A real proportional treemap (tile area is lines), tile spine for the dominant provider, stacked spine for mixed files. Summary strip as text with provider chips and tabular percentages, including a Human entry with no spine.
- Blame view: line numbers, spine column, code. No row washes; model and cost labels once per contiguous span. Low-confidence or unreviewed lines get `--mx-tint-warn`.
- Click a span for a popover (model, timestamp, cost, prompt excerpt, ADR or "No ADR", Show node in graph) that can pin into the inspector. Code scrolls horizontally in its own container.
- Empty state: "No provenance yet. Run a turn that edits files, and its lines will appear here."

### 10.5 Usage (was FinOps and Hardware)
1. Survival ROI by model: spend, retries, dead-end spend, survival rate and cost per surviving line, with survival bars. Sorted by cost per surviving line.
2. Spend by feature (epics and nodes, expandable) with link to the node.
3. Spend against budget by key: bars with cap marker, hard-stop lock icon, cooldown or exhausted states with countdown, "Manage key" link.
4. Tokens: compact table of in, out, cache, reasoning, cache hit rate. Spend and velocity chart: lines in ink, series distinguished by provider spine on the legend, not rainbow fills.
5. Hardware governor: CPU, RAM, VRAM gauges with the 80% and 95% ticks, loaded local models with idle time and Unload.
- Controls: scope (This project / All projects) and range as segmented controls, plus Export CSV. "Governor rules" is a link to the relevant Settings section.

### 10.6 Swarms
Three panes remain (roster, message board, worker inspector) with the state registry on every worker, a conflict strip using the decision card, budget as a survival-style bar, and worker rows with spines. The IPC board uses kind icons (contract, question, blocker, handoff, status) and filters as a segmented control. Empty state: "No swarms running. Start one from a conversation with 3 or more independent tasks. [Open Graph]".

### 10.7 Automations
Studio keeps three columns, but as a step list, not a node canvas: workflows list, ordered step cards (Shell, Agent, MCP) with spine for agent steps and add-step buttons, and an inspector. Trigger, schedule, isolation and budget live in the inspector with plain labels; the "when" guards are a select on each step. Templates & Inbox becomes two real tabs: Runs inbox first (each run: status, summary, cost, generated tasks, Open in chat), then Schedules, then Templates.

### 10.8 Tools (new, from the old Vault & MCP minus keys)
Left sub-nav: MCP servers, Skills and rules, Plugins, Memory. Each section is a table or list plus a right inspector. MCP: health state, sandbox badge, scope (global or workspace), pin state, tools count, approval policy; Add server, Import wizard, Vault secrets, Diagnostics are in a toolbar overflow. The "Untrusted workspace" banner is a decision card. Skills and rules: scope and state as segmented filters, token cost shown, rule merge order read-only. Plugins: install drawer with permission review. Memory: grouped by project, category and search.

### 10.9 Keys (new)
The sealed-key table with one visible action and an overflow menu (Edit caps, Pause, Set free, Models, Discover, Revoke). Add key opens a drawer; the secret field is masked and write-only. A posture checklist replaces the tiles. The model catalogue (visibility and thinking level) moves here as a second section. Security events live in the dock's Security log.

### 10.10 Settings (merged)
One settings surface with a scope switcher at the top: Global defaults or This project. A control that can be overridden shows a small "inherited" or "overridden" marker with a reset. Left sub-nav: Providers and models, Agent harness and safety, Permissions (the old Workspace Settings: presets, per-capability allow/ask/deny as a segmented control, folders, rules/skills/MCP, gates), Hardware and spend rules, Appearance (theme, density, font size, send key), API, tokens and webhooks, Keyboard shortcuts, Data and archive. The old standalone Workspace Settings view and the gear in the sidebar both open this surface in "This project" scope.

### 10.11 Overlays
Command palette and project switcher as in section 8. The model picker as in 10.3. Add project, folder picker, handoff, import, file viewer and worktree inspector modals use the dialog and drawer primitives; the file viewer and worktree inspector are full-height drawers.

## 11. Writing, motion, accessibility

- Name things by what they do; explain product terms in tooltips. Page titles are the page's name: Home, Graph, Provenance, Usage, Swarms, Automations, Tools, Keys, Settings. No taglines, no "Command hub", no decorative eyebrows.
- Errors say what failed, why if known, and what to do. No apologies.
- Motion: none on load, none on card hover. Allowed: open and close of menus, drawers and dialogs; row hover; the running-state pulse; graph pan and zoom. All of it honours `prefers-reduced-motion`.
- Long operations show a determinate bar when the total is known, otherwise a 2px indeterminate line on the affected panel. No full-screen spinners.
- Contrast: text 4.5:1 or better, UI boundaries 3:1. Visible focus ring (2px `--mx-focus`, 2px offset) on everything.
- Everything operable by keyboard; arrow keys move between graph nodes and between rail items; hit targets are at least 28px.
- Survives 125% OS scaling and base font sizes 12 to 16 without clipping.

## 12. Rollout and agent instructions

1. **Tooling.** Add `scripts/check-design-tokens.ts` (fails on hex or `rgb()` colours outside `theme-*.css`, inline `style` objects with colour or size values in `ui/**/*.js`, emoji or symbol glyphs in UI strings, legacy token names outside `aliases.css`, and missing required tokens in any theme). Add fonts, `tokens.css`, the five themes and `aliases.css`; wire `data-theme` into settings.
2. **Icons.** Create `icons.svg`, `icon.js`, and the dev `/styleguide` page. Draw the navigation, state and composer icons first; use tagged placeholders for the rest until drawn.
3. **Shell.** Title bar with project tabs and the attention tray, rail, conversations panel, status bar, dock slot, inspector slot, palette with the project switcher.
4. **Primitives** (section 8), each with variants and states in the styleguide.
5. **Views in this order:** Chat, Graph, Settings (merged), Keys, Tools, Usage, Provenance, Swarms, Automations, Home.
6. **Cleanup.** Delete `aliases.css`, the old Workspace Settings view, the glass setting and dead styles.

Hard rules:
- No colour outside the tokens. No new accent. No gradients, glows, blur, or coloured shadows. Only `--mx-shadow-float` on floating layers.
- No ALL CAPS, no letter-spaced labels, no mono for non-literal text, no emoji.
- No identical card grids for content with a hierarchy.
- No inline colour or size styles; no `innerHTML` with dynamic content.
- Do not weaken CSP, loopback binding, or secret handling.

Definition of done for a screen:
- [ ] Only primitives and tokens; `check:design-tokens` and `check:modularity` pass
- [ ] Looks correct in all five themes; screenshots at 1440×900 in Graphite and Sakura Mochi attached
- [ ] At most one primary button per region; destructive actions confirm
- [ ] Every authored object has a spine or is plainly human
- [ ] Empty, loading, error and decision states written and visible
- [ ] Keyboard operable; focus visible; nothing under 12px except graph captions
- [ ] Drawn icons only; no placeholders left in this screen

## 13. Open decisions

1. Final tuning of Dusk and Sakura Mochi values after living with the prototype (section 4.2).
2. Whether Home keeps a "Needs you" list or the tray alone carries it.
3. Whether rail items beyond the first six should be user-reorderable.
4. Whether to commission the full icon set as drawn artwork or draw it in-repo against the rules in section 6.
