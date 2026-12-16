/**
 * @fileoverview Stage 1 local 10-task benchmark runner for Matrix CLI (`--output-format stream-json`).
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStreamJsonTrajectory, renderMarkdownReport } from './trajectory-parser.ts';
import type { BenchRunSummary, BenchTaskSpec, ModelTarget, TaskRunResult } from './types.ts';

interface CliOpts {
  models: ModelTarget[];
  taskFilter: string[];
  maxSteps: number;
  maxBudgetUsd: number;
  timeoutSec: number;
  thinking?: string;
  globalDir?: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliOpts {
  const opts: CliOpts = { models: [], taskFilter: [], maxSteps: 25, maxBudgetUsd: 0.5, timeoutSec: 180, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--models') {
      const raw = argv[++i] ?? '';
      for (const item of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        const idx = item.indexOf(':');
        if (idx <= 0 || idx === item.length - 1) throw new Error(`Invalid --models entry "${item}". Expected provider:modelId`);
        const provider = item.slice(0, idx), modelId = item.slice(idx + 1);
        opts.models.push({ provider, modelId, label: `${provider}/${modelId}` });
      }
    } else if (arg === '--tasks') opts.taskFilter.push(...(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    else if (arg === '--max-steps') opts.maxSteps = Math.max(1, Number(argv[++i] ?? 25));
    else if (arg === '--max-budget-usd') opts.maxBudgetUsd = Math.max(0.01, Number(argv[++i] ?? 0.5));
    else if (arg === '--timeout-sec') opts.timeoutSec = Math.max(10, Number(argv[++i] ?? 180));
    else if (arg === '--thinking') opts.thinking = argv[++i];
    else if (arg === '--global-dir') opts.globalDir = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node --experimental-strip-types benchmarks/local-eval/run.ts [--dry-run] --models provider:modelId,... [--tasks id,...] [--max-steps 25] [--max-budget-usd 0.50] [--timeout-sec 180] [--thinking low|medium|high] [--global-dir dir]');
      process.exit(0);
    }
  }
  if (!opts.dryRun && opts.models.length === 0) throw new Error('--models <provider:modelId,...> is required unless --dry-run is set.');
  if (opts.dryRun && opts.models.length === 0) opts.models.push({ provider: 'dry-run', modelId: 'starter', label: 'dry-run/starter' });
  return opts;
}

function loadTasks(tasksRoot: string, filters: string[]): BenchTaskSpec[] {
  const dirs = readdirSync(tasksRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const tasks: BenchTaskSpec[] = [];
  for (const dir of dirs) {
    const specPath = path.join(tasksRoot, dir, 'task.json');
    if (!existsSync(specPath)) continue;
    const spec = JSON.parse(readFileSync(specPath, 'utf8')) as BenchTaskSpec;
    if (filters.length === 0 || filters.some((f) => spec.id.includes(f))) tasks.push(spec);
  }
  return tasks;
}

function runMatrixCli(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; timedOut: boolean; code: number | null }> {
  return new Promise((resolveDone) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, settled = false;
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone({ stdout, stderr, timedOut, code });
    });
  });
}

async function runSingleTask(params: {
  repoRoot: string; tasksRoot: string; outDir: string; task: BenchTaskSpec; model: ModelTarget; opts: CliOpts;
}): Promise<TaskRunResult> {
  const { repoRoot, tasksRoot, outDir, task, model, opts } = params;
  const taskDir = path.join(tasksRoot, task.id);
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), `matrix-bench-${task.id}-`));
  const modelDir = path.join(outDir, model.label.replace(/[^a-zA-Z0-9._-]+/g, '_'));
  mkdirSync(modelDir, { recursive: true });

  const t0 = Date.now();
  let timedOut = false, rawJsonl = '', cliStderr = '';
  try {
    cpSync(path.join(taskDir, 'repo'), tmpDir, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: tmpDir });
    spawnSync('git', ['add', '-A'], { cwd: tmpDir });
    spawnSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@local', 'commit', '-q', '-m', 'init'], { cwd: tmpDir });

    if (!opts.dryRun) {
      const cliBin = path.join(repoRoot, 'apps', 'cli', 'src', 'bin.ts');
      const cliArgs = [
        '--experimental-strip-types', cliBin,
        '-p', task.prompt,
        '--cwd', tmpDir,
        '--provider', model.provider,
        '--model', model.modelId,
        '--permissions', 'autonomous',
        '--max-steps', String(opts.maxSteps),
        '--max-budget-usd', String(opts.maxBudgetUsd),
        '--no-web-search',
        '--output-format', 'stream-json',
      ];
      if (opts.thinking) cliArgs.push('--thinking', opts.thinking);
      if (opts.globalDir) cliArgs.push('--global-dir', opts.globalDir);
      const res = await runMatrixCli(cliArgs, opts.timeoutSec * 1000);
      timedOut = res.timedOut;
      rawJsonl = res.stdout;
      cliStderr = res.stderr;
      writeFileSync(path.join(modelDir, `${task.id}.jsonl`), rawJsonl, 'utf8');
      if (cliStderr.trim()) writeFileSync(path.join(modelDir, `${task.id}.stderr.log`), cliStderr, 'utf8');
      const diff = spawnSync('git', ['diff'], { cwd: tmpDir, encoding: 'utf8' });
      writeFileSync(path.join(modelDir, `${task.id}.diff`), diff.stdout ?? '', 'utf8');
    }

    const hiddenDst = path.join(tmpDir, '__eval_hidden.test.ts');
    cpSync(path.join(taskDir, 'hidden.test.ts'), hiddenDst);
    const verify = spawnSync(process.execPath, ['--experimental-strip-types', '--test', '__eval_hidden.test.ts'], {
      cwd: tmpDir, encoding: 'utf8', timeout: 30_000,
    });
    const passed = !timedOut && verify.status === 0;
    const trajectory = opts.dryRun
      ? { status: 'DRY_RUN', steps: 0, toolCalls: 0, failedToolCalls: 0, remindersFired: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
      : parseStreamJsonTrajectory(rawJsonl);

    return {
      taskId: task.id, category: task.category, modelLabel: model.label, provider: model.provider, modelId: model.modelId,
      passed, timedOut, durationMs: Date.now() - t0, verifyExitCode: verify.status,
      verifyOutput: `${verify.stdout ?? ''}\n${verify.stderr ?? ''}`.trim().slice(0, 4000),
      trajectory,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '..', '..');
  const tasksRoot = path.join(here, 'tasks');
  const tasks = loadTasks(tasksRoot, opts.taskFilter);
  if (tasks.length === 0) throw new Error('No matching tasks found.');

  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(here, 'results', runId);
  mkdirSync(outDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const results: TaskRunResult[] = [];
  for (const model of opts.models) {
    for (const task of tasks) {
      process.stderr.write(`[bench] running ${model.label} :: ${task.id}... `);
      const res = await runSingleTask({ repoRoot, tasksRoot, outDir, task, model, opts });
      results.push(res);
      process.stderr.write(`${res.timedOut ? 'TIMEOUT' : res.passed ? 'PASS' : 'FAIL'} (${(res.durationMs / 1000).toFixed(1)}s, $${res.trajectory.costUsd.toFixed(4)})\n`);
    }
  }

  const summary: BenchRunSummary = {
    runId, startedAt, finishedAt: new Date().toISOString(), dryRun: opts.dryRun,
    models: opts.models, taskIds: tasks.map((t) => t.id), results,
  };
  const reportMd = renderMarkdownReport(summary);
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  writeFileSync(path.join(outDir, 'report.md'), reportMd, 'utf8');
  console.log(`\n${reportMd}`);
  console.log(`Artifacts saved to ${outDir}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
