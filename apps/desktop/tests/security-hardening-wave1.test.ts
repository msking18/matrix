/**
 * @fileoverview Wave 1 Security & Permissions hardening regression tests.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { classifyShellCommand } from '../../../packages/sandbox/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../src/server/registry/matrix-settings.helper.ts';
import { executeAgentTool, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { DEFAULT_BACKGROUND_SAFE_PREFIXES, evaluateShellGate } from '../src/server/turns/runtime/background-task-sandbox.helper.ts';
import { createProjectFolderAuthorizer } from '../src/server/turns/guards/folder-permission.helper.ts';
import { authorizeToolWithMcpPolicy } from '../src/server/turns/guards/mcp-approval-policy.helper.ts';
import { mapToolToCapability, ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { DEFAULT_WORKSPACE_SETTINGS, WorkspaceSettingsStore } from '../src/server/workspace/workspace-settings-store.ts';

function withTempDir(prefix: string, fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe('Wave 1 Security & Permissions Hardening', () => {
  it('defaults workspace settings preset to supervised', () => {
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.preset, 'supervised');
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.permissions.fileRead, 'allow');
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.permissions.fileWrite, 'ask');
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.permissions.terminalExec, 'ask');
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.permissions.codeExec, 'ask');
    return withTempDir('mtx-w1-ws-', (dir) => {
      const store = new WorkspaceSettingsStore(dir);
      assert.equal(store.getSettings().preset, 'supervised');
    });
  });

  it('supervised mode allows fileRead without prompting while prompting for fileWrite/terminalExec without blanket escalation', async () => {
    await withTempDir('mtx-w1-auth-', async (dir) => {
      const broker = new ToolApprovalBroker();
      const prompts: Array<{ capability: string; toolName: string }> = [];
      const auth = createProjectFolderAuthorizer({
        runId: 'run-1',
        nodeId: 'node-1',
        workspaceRoot: dir,
        workspaceSettings: DEFAULT_WORKSPACE_SETTINGS,
        approvalBroker: broker,
        emitStatus: (payload) => {
          if (payload.state === 'TOOL_APPROVAL_REQUIRED') {
            prompts.push({ capability: String(payload.capability), toolName: String(payload.toolName) });
            broker.resolveApprovalAtomic(String(payload.approvalId), { approved: true, alwaysAllow: false });
          }
        },
      });

      const readRes = await auth('fileRead', { id: 'r1', name: 'read_file', arguments: { filePath: 'a.txt' } });
      assert.equal(readRes.allowed, true);
      assert.equal(prompts.length, 0);

      // One-time approvals (alwaysAllow: false) must NOT grant blanket session access
      const w1 = await auth('fileWrite', { id: 'w1', name: 'write_file', arguments: { filePath: 'a.txt' } });
      const w2 = await auth('fileWrite', { id: 'w2', name: 'write_file', arguments: { filePath: 'b.txt' } });
      assert.equal(w1.allowed, true);
      assert.equal(w2.allowed, true);
      assert.equal(prompts.filter((p) => p.capability === 'fileWrite').length, 2);

      const s1 = await auth('terminalExec', { id: 's1', name: 'run_shell', arguments: { command: 'git status' } });
      const s2 = await auth('terminalExec', { id: 's2', name: 'run_shell', arguments: { command: 'git diff' } });
      assert.equal(s1.allowed, true);
      assert.equal(s2.allowed, true);
      assert.equal(prompts.filter((p) => p.capability === 'terminalExec').length, 2);
    });
  });

  it('requires interactive elevation for destructive commands even in autonomous mode', async () => {
    await withTempDir('mtx-w1-destr-', async (dir) => {
      const broker = new ToolApprovalBroker();
      const prompts: string[] = [];
      const auth = createProjectFolderAuthorizer({
        runId: 'run-2',
        nodeId: 'node-2',
        workspaceRoot: dir,
        workspaceSettings: {
          ...DEFAULT_WORKSPACE_SETTINGS,
          preset: 'autonomous',
          permissions: { fileRead: 'allow', fileWrite: 'allow', terminalExec: 'allow', codeExec: 'allow', subAgentSpawn: 'allow' },
        },
        approvalBroker: broker,
        emitStatus: (payload) => {
          if (payload.state === 'TOOL_APPROVAL_REQUIRED') {
            prompts.push(String(payload.targetPreview));
            broker.resolveApprovalAtomic(String(payload.approvalId), { approved: false, reason: 'Denied destructive test' });
          }
        },
      });

      const safe = await auth('terminalExec', { id: 's-ok', name: 'run_shell', arguments: { command: 'git status' } });
      assert.equal(safe.allowed, true);
      assert.equal(prompts.length, 0);

      for (const cmd of [
        'git push origin main --force',
        'rm -r -f ./tmp',
        'del /s /q foo',
        'rd /s /q foo',
        'Format-Volume -DriveLetter D',
        'find . -exec rm {} ;',
      ]) {
        const res = await auth('terminalExec', { id: `d-${cmd}`, name: 'run_shell', arguments: { command: cmd } });
        assert.equal(res.allowed, false, `Expected destructive command "${cmd}" to require approval`);
      }
      assert.equal(prompts.length, 6);
    });
  });

  it('blocks PowerShell short encoded flags and removes bare node from background safe prefixes', () => {
    const pwsh = classifyShellCommand('powershell -e SQBFAFgA', DEFAULT_APPROVED_SHELL_PREFIXES);
    assert.equal(pwsh.decision, 'BLOCK');
    assert.equal((DEFAULT_BACKGROUND_SAFE_PREFIXES as readonly string[]).includes('node'), false);
    const nodeEval = evaluateShellGate('node -e "process.exit(0)"');
    assert.equal(nodeEval.allowed, false);
    if (!nodeEval.allowed) assert.equal(nodeEval.verdict, 'REQUIRE_APPROVAL');
  });

  it('blocks .pem/.key reads and masks .env secrets while preserving .env.example', async () => {
    await withTempDir('mtx-w1-read-', async (dir) => {
      writeFileSync(join(dir, 'private.pem'), '-----BEGIN PRIVATE KEY-----\nSECRET\n', 'utf8');
      writeFileSync(join(dir, 'client_secret_oauth.json'), '{"installed":{"client_secret":"top-secret"}}\n', 'utf8');
      writeFileSync(join(dir, 'secrets.yaml'), 'db_pass: hunter2\n', 'utf8');
      writeFileSync(join(dir, '.env'), 'PORT=3000\nOPENAI_API_KEY=sk-proj-1234567890abcdef1234567890\nDATABASE_URL=postgresql://admin:pass123@localhost:5432/app\n', 'utf8');
      writeFileSync(join(dir, '.env.example'), 'OPENAI_API_KEY=your_key_here\n', 'utf8');
      const ctx: ToolExecContext = { mode: 'project', workspaceDir: dir, checkpointId: 'ckpt-w1-1' };

      await assert.rejects(() => executeAgentTool(ctx, { id: 'k1', name: 'read_file', arguments: { filePath: 'private.pem' } }), /protected secret\/key file/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'k2', name: 'read_file', arguments: { filePath: 'client_secret_oauth.json' } }), /protected secret\/key file/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'k3', name: 'read_file', arguments: { filePath: 'secrets.yaml' } }), /protected secret\/key file/i);
      const envOut = (await executeAgentTool(ctx, { id: 'e1', name: 'read_file', arguments: { filePath: '.env' } })).output;
      assert.match(envOut, /PORT=3000/);
      assert.match(envOut, /REDACTED_SECRET_LEN_/);
      assert.doesNotMatch(envOut, /sk-proj-1234567890abcdef/);
      assert.doesNotMatch(envOut, /pass123/);

      const exOut = (await executeAgentTool(ctx, { id: 'e2', name: 'read_file', arguments: { filePath: '.env.example' } })).output;
      assert.match(exOut, /your_key_here/);

      for (const cmd of [
        'findstr /B "DATABASE_URL" .env',
        'cat .env.local',
        'type backend\\.env',
        'Get-Content client_secret_123.json',
        'cat secrets.yaml',
        "python -c \"print(open('.env').read())\"",
      ]) {
        const res = classifyShellCommand(cmd, DEFAULT_APPROVED_SHELL_PREFIXES);
        assert.equal(res.decision, 'BLOCK', `Expected shell secret access "${cmd}" to be BLOCKED`);
      }
      assert.notEqual(classifyShellCommand('cat .env.example', DEFAULT_APPROVED_SHELL_PREFIXES).decision, 'BLOCK');
    });
  });

  it('allows agent writes/reads in .matrix/{rules,macros,automations,skills,plugins} while blocking .matrix internals', async () => {
    await withTempDir('mtx-w1-matrix-', async (dir) => {
      writeFileSync(join(dir, '.matrix-keep'), 'ok', 'utf8');
      const ctx: ToolExecContext = { mode: 'project', workspaceDir: dir, checkpointId: 'ckpt-w1-1' };
      await executeAgentTool(ctx, { id: 'mw1', name: 'write_file', arguments: { filePath: '.matrix/rules/tests.md', content: '# Test Rule' } });
      await executeAgentTool(ctx, { id: 'mw2', name: 'write_file', arguments: { filePath: '.matrix/macros/quick-check.yaml', content: 'id: quick-check\n' } });
      const readRule = (await executeAgentTool(ctx, { id: 'mr1', name: 'read_file', arguments: { filePath: '.matrix/rules/tests.md' } })).output;
      assert.match(readRule, /# Test Rule/);

      await assert.rejects(() => executeAgentTool(ctx, { id: 'mb1', name: 'write_file', arguments: { filePath: '.matrix/matrix.db', content: 'bad' } }), /forbidden/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'mb2', name: 'write_file', arguments: { filePath: '.matrix/settings.json', content: '{}' } }), /forbidden/i);
      await assert.rejects(() => executeAgentTool(ctx, { id: 'mb3', name: 'write_file', arguments: { filePath: '.matrix/mcp.json', content: '{}' } }), /forbidden/i);
    });
  });

  it('maps swarm tools to subAgentSpawn, enforces ask-all on MCP resources/prompts, and fails closed without authorizeTool', async () => {
    assert.equal(mapToolToCapability('spawn_swarm'), 'subAgentSpawn');
    assert.equal(mapToolToCapability('cancel_swarm'), 'subAgentSpawn');
    assert.equal(mapToolToCapability('resolve_swarm_conflict'), 'subAgentSpawn');

    const fakeReg = {
      listCatalog: () => [{ serverId: 'srv-1', approvalPolicy: 'ask-all' as const }],
    };
    await assert.rejects(
      () => authorizeToolWithMcpPolicy({
        mode: 'project',
        call: { id: 'm1', name: 'read_mcp_resource', arguments: { serverId: 'srv-1', uri: 'file:///a' } },
        capability: 'fileRead',
        mcpRegistry: fakeReg,
      }),
      /ask-all|interactive user approval/i,
    );

    await assert.rejects(
      () => authorizeToolWithMcpPolicy({
        mode: 'project',
        call: { id: 'm2', name: 'get_mcp_prompt', arguments: { serverId: 'srv-1', name: 'p' } },
        capability: 'codeExec',
        mcpRegistry: fakeReg,
      }),
      /ask-all|interactive user approval/i,
    );

    await assert.rejects(
      () => authorizeToolWithMcpPolicy({
        mode: 'project',
        call: { id: 'w1', name: 'write_file', arguments: { filePath: 'x.txt', content: 'hi' } },
        capability: 'fileWrite',
        liveWs: DEFAULT_WORKSPACE_SETTINGS,
      }),
      /requires interactive approval/i,
    );
  });
});
