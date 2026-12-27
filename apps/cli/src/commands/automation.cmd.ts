/**
 * @fileoverview CLI handlers for `matrix macro <list|run>` and
 * `matrix automation <list|run|templates|inbox|schedule>`.
 */
import { execSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { DlpSecretFirewall } from '../../../../packages/security-vault/src/index.ts';
import { classifyShellCommand } from '../../../../packages/sandbox/src/index.ts';
import { STARTER_WORKFLOW_TEMPLATES } from '../../../desktop/src/server/automations/starter-templates.helper.ts';
import { WorkflowRunner } from '../../../desktop/src/server/automations/workflow-runner.ts';
import { WorkflowsYamlStore } from '../../../desktop/src/server/automations/workflows-yaml-store.ts';
import { GlobalRegistryService } from '../../../desktop/src/server/registry/global-registry-service.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface AutomationCliOptions {
  cwd?: string;
  globalDir?: string;
  masterPassphrase?: string;
}

function parseFlags(args: string[]) {
  const pos: string[] = [];
  const vals: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--json') { json = true; continue; }
    if (t.startsWith('--') && i + 1 < args.length) { vals[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, vals, json };
}

/** Executes `matrix macro <list|run>` or `matrix automation <list|run|templates|inbox|schedule>`. */
export async function runMatrixAutomationCliCommand(
  mode: 'macro' | 'automation',
  args: string[],
  opts: AutomationCliOptions = {},
): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, vals, json } = parseFlags(rest);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const globalRoot = opts.globalDir ? resolve(opts.globalDir) : undefined;
  const store = new WorkflowsYamlStore({ globalRoot, workspaceDir: cwd });

  if (!sub || sub === 'list') {
    const list = store.listWorkflows(true).filter((w) => w.kind === mode);
    if (json) return { exitCode: 0, stdout: JSON.stringify(list, null, 2), stderr: '' };
    const lines = list.map((w) => `${w.id} (${w.scope}) | ${w.name} | ${w.steps.length} step(s)`);
    return { exitCode: 0, stdout: lines.length ? lines.join('\n') : `(no ${mode}s found)`, stderr: '' };
  }

  if (sub === 'templates') {
    if (json) return { exitCode: 0, stdout: JSON.stringify(STARTER_WORKFLOW_TEMPLATES, null, 2), stderr: '' };
    return { exitCode: 0, stdout: STARTER_WORKFLOW_TEMPLATES.map((t) => `${t.id} (${t.kind}) | ${t.name} — ${t.description}`).join('\n'), stderr: '' };
  }

  if (sub === 'install-template') {
    const tpl = STARTER_WORKFLOW_TEMPLATES.find((t) => t.id === pos[0]);
    if (!tpl) return { exitCode: 1, stdout: '', stderr: `Unknown template "${pos[0] ?? ''}"` };
    const saved = store.saveWorkflow({ ...tpl, scope: 'workspace', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    return { exitCode: 0, stdout: json ? JSON.stringify(saved, null, 2) : `Installed template ${saved.id}`, stderr: '' };
  }

  if (sub === 'run') {
    const wf = store.getWorkflow(pos[0] || '');
    if (!wf) return { exitCode: 1, stdout: '', stderr: `Unknown ${mode} "${pos[0] ?? ''}"` };
    const runner = new WorkflowRunner({
      dlpFirewall: new DlpSecretFirewall(),
      execShell: async (command) => {
        const cls = classifyShellCommand(command, { workspaceDir: cwd });
        if (cls.decision !== 'ALLOW') return { decision: cls.decision, output: cls.reason ?? 'Blocked by sandbox' };
        try {
          const out = execSync(command, { cwd, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
          return { decision: 'ALLOW', output: out, exitCode: 0 };
        } catch (e: unknown) {
          const err = e as { stdout?: string; stderr?: string; status?: number };
          return { decision: 'ALLOW', output: `${err.stdout ?? ''}${err.stderr ?? ''}`, exitCode: err.status ?? 1 };
        }
      },
    });
    const res = await runner.run(wf, { input: vals['--input'] });
    return { exitCode: res.status === 'COMPLETED' ? 0 : 1, stdout: json ? JSON.stringify(res, null, 2) : res.summary, stderr: '' };
  }

  if (sub === 'inbox' || sub === 'schedule') {
    const reg = new GlobalRegistryService({
      globalDbPath: opts.globalDir ? join(opts.globalDir, 'global.db') : undefined,
      masterPassphrase: opts.masterPassphrase,
    });
    try {
      if (sub === 'inbox') {
        const runs = reg.automationInbox.listInbox({ limit: 20 });
        return { exitCode: 0, stdout: json ? JSON.stringify(runs, null, 2) : (runs.map((r) => `${r.id} | ${r.workflowName} | ${r.status} | $${r.costUsd.toFixed(4)}`).join('\n') || '(inbox empty)'), stderr: '' };
      }
      const scheds = reg.automationInbox.listSchedules();
      return { exitCode: 0, stdout: json ? JSON.stringify(scheds, null, 2) : (scheds.map((s) => `${s.id} | ${s.name} | ${s.cronExpr} | tz=${s.timezone || 'UTC'} | next=${s.nextRunAt}`).join('\n') || '(no schedules)'), stderr: '' };
    } finally { reg.close(); }
  }

  return { exitCode: 2, stdout: '', stderr: `Unknown ${mode} subcommand "${sub}".` };
}
