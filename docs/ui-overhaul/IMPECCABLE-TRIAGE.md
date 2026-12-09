# Impeccable Design Hook Triage Ledger

> Tracks all `impeccable` stop-hook findings encountered during the Matrix v3 UI/UX overhaul so they can be reviewed and persisted cleanly via `impeccable hooks ignore-value` once the overhaul is complete.

| Phase | File | Rule | Status | Notes / Evidence |
| :--- | :--- | :--- | :--- | :--- |
| Phase 1–2 | `apps/desktop/src/ui/index.html` | `low-contrast` (30 issues, pre-v3) | Resolved | Replaced legacy Warm Obsidian shell markup in Phase 3 with `--mx-*` token-driven v3 shell. |
| Phase 3 | `apps/desktop/src/ui/index.html` | `pulsing-dot` | False positive / standing | `#os-engine-dot` is a static dot (`.mx-sb-dot`, no pulse animation). `.mx-run-dot` in `nav.css` only renders when `activeRuns > 0` and honors `prefers-reduced-motion`. |
| Phase 4 | `apps/desktop/src/ui/index.html`, `styleguide.html` | `marquee` | False positive / standing | Neither file contains a marquee; heuristic likely matched `@keyframes mx-indet` in `surfaces.css` (2px indeterminate progress bar honoring `prefers-reduced-motion`). |
| Phase 5A–6 | All migrated `styles/*.css`, `views/*.js`, `components/*.js` | `impeccable` stop-hook | Verified & Clean | `npm run check:design-tokens` passes with 0 violations across all 5 themes and all migrated Phase 1–5C files. Visual review across all 10 screens in Graphite & Sakura Mochi passed with `CONSOLE_ERRORS=0`. |
