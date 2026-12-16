# Matrix Stage 1 Local Eval (10-Task Suite)

Fast, zero-Docker, deterministic 10-task TypeScript coding benchmark for comparing Matrix's headless CLI across models and providers (`openai`, `anthropic`, `gemini`, `openrouter`, `ollama`).

## 1. Dry-Run (Verify Tasks & Zero API Spend)

Confirms all 10 starter repos load cleanly and fail their hidden verification suites before an agent runs:

```powershell
node --experimental-strip-types benchmarks/local-eval/run.ts --dry-run
```

## 2. Single-Model Baseline

```powershell
node --experimental-strip-types benchmarks/local-eval/run.ts `
  --models gemini:gemini-2.5-flash `
  --max-steps 25 `
  --max-budget-usd 0.50
```

## 3. Multi-Provider Comparison

```powershell
node --experimental-strip-types benchmarks/local-eval/run.ts `
  --models openai:gpt-4.1,anthropic:claude-sonnet-4-5,gemini:gemini-2.5-flash `
  --max-steps 25 `
  --max-budget-usd 0.50 `
  --timeout-sec 180
```

### Useful Flags
- `--tasks 01-lru,04-multifile` — run a subset of tasks by ID substring
- `--thinking low|medium|high` — set reasoning level
- `--global-dir <dir>` — isolate Matrix Vault/global DB for hermetic runs

## Output Layout

Each run writes to `benchmarks/local-eval/results/<runId>/` (gitignored):
- `report.md` — Markdown comparison table (Pass@1, Avg Steps, Tool Errors, Reminders, Avg Tokens, Total Cost, Avg Time)
- `summary.json` — full structured results
- `<provider>_<model>/<taskId>.jsonl` — raw `stream-json` trajectory
- `<provider>_<model>/<taskId>.diff` — `git diff` produced by the agent
