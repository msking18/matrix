# Matrix Stage 2: Harbor Benchmark Adapter

Runs Matrix CLI inside isolated Docker containers via [Harbor](https://harborframework.com/) (`harbor==0.28.0` in `benchmarks/harbor/.venv`) so you can compare Matrix directly against **Claude Code**, **Codex CLI**, and **OpenCode** on **Terminal-Bench** and **SWE-bench Verified**.

## Prerequisites
1. **Docker Desktop** running.
2. Export your API key(s) in the PowerShell session before running Harbor (never committed to disk):
   ```powershell
   $env:OPENROUTER_API_KEY = "sk-or-..."
   $env:ANTHROPIC_API_KEY = "sk-ant-..."
   $env:GEMINI_API_KEY = "AIza..."
   ```

## 1. Terminal-Bench 2.0 (10-Task Slice)

```powershell
$env:PYTHONPATH = "benchmarks/harbor"
benchmarks\harbor\.venv\Scripts\harbor.exe run `
  --dataset terminal-bench@2.0 `
  --agent matrix_agent:MatrixHarborAgent `
  --model openrouter/deepseek/deepseek-v4.1-flash-1214 `
  --n-tasks 10 `
  --n-concurrent 1
```

## 2. SWE-bench Verified (10-Task Slice)

```powershell
$env:PYTHONPATH = "benchmarks/harbor"
benchmarks\harbor\.venv\Scripts\harbor.exe run `
  --dataset swebench-verified `
  --agent matrix_agent:MatrixHarborAgent `
  --model openrouter/deepseek/deepseek-v4.1-flash-1214 `
  --n-tasks 10 `
  --n-concurrent 1
```

## 3. Head-to-Head Baseline Comparison
Swap `--agent ...` for Harbor's built-in `--agent claude-code`, `--agent codex`, or `--agent opencode` on the exact same dataset/slice to compare Pass@1, token usage, cache hits, and USD cost.
