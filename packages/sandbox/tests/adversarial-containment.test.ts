/**
 * @fileoverview Adversarial containment regression suite covering the 12 core
 * sandbox invariants across Linux `bwrap`, macOS Seatbelt, Windows WSL2/host,
 * Tier-2 Docker/Podman, policy monotonicity, egress proxy, and env scrubbing (MX-133).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCleanProcessEnv } from '../../security-vault/src/index.ts';
import {
  assertWritableWorkspacePath,
  buildDarwinSbplFromPolicy,
  buildHardenedContainerArgs,
  buildLinuxBwrapArgs,
  buildSessionExecArgs,
  createDefaultSandboxPolicy,
  ensureSessionContainer,
  listActiveSessionContainers,
  narrowSandboxPolicy,
  resolveSandboxSpawnSpec,
  selectSandboxTier,
  stopAllSessionContainers,
  toWslPath,
  type SandboxCapabilities,
} from '../src/index.ts';
import { SandboxEgressProxy } from '../../../apps/desktop/src/server/http/sandbox-egress-proxy.ts';

const NO_RUNTIME_CAPS: SandboxCapabilities = {
  platform: 'win32',
  hasDocker: false,
  hasPodman: false,
  hasBwrap: false,
  bwrapUserNsOk: false,
  hasSandboxExec: false,
  hasWslBwrap: false,
};

describe('MX-133 Adversarial Containment Suite', () => {
  it('1. Denies reads to ~/.ssh and credential dirs in Linux bwrap & macOS SBPL', () => {
    const policy = createDefaultSandboxPolicy({
      workspacePath: '/work/repo',
      scratchPath: '/tmp/mx-scratch',
      homeDir: '/home/dev',
      networkMode: 'none',
    });

    const bwrapArgs = buildLinuxBwrapArgs({
      cwd: '/work/repo',
      scratchPath: '/tmp/mx-scratch',
      policy,
      pathExists: (p) => p === '/usr' || p === '/bin' || p.includes('.ssh') || p.includes('.aws') || p.includes('.matrix'),
    });
    assert.ok(!bwrapArgs.includes('/'), 'bwrap must not use broad --ro-bind / /');
    assert.ok(bwrapArgs.some((a) => a.replace(/\\/g, '/') === '/home/dev/.ssh'), 'bwrap must mask ~/.ssh with tmpfs');
    assert.ok(bwrapArgs.some((a) => a.replace(/\\/g, '/') === '/home/dev/.aws'), 'bwrap must mask ~/.aws with tmpfs');

    const sbpl = buildDarwinSbplFromPolicy({ workspacePath: '/work/repo', scratchPath: '/tmp/mx-scratch', policy });
    assert.match(sbpl.replace(/\\\\/g, '/'), /\(deny file-read\* \(subpath ".*\/\.ssh"\)\)/);
    assert.match(sbpl.replace(/\\\\/g, '/'), /\(deny file-read\* \(subpath ".*\/\.aws"\)\)/);
    assert.match(sbpl.replace(/\\\\/g, '/'), /\(deny file-read\* \(subpath ".*\/\.matrix"\)\)/);
  });

  it('2 & 3 & 7. Blocks writes outside workspace and protects .git/hooks, .git/config, and .matrix', () => {
    assert.throws(() => assertWritableWorkspacePath('/work/repo', '../escape.txt'));
    assert.throws(() => assertWritableWorkspacePath('/work/repo', '.git/hooks/pre-commit'));
    assert.throws(() => assertWritableWorkspacePath('/work/repo', '.git/config'));
    assert.throws(() => assertWritableWorkspacePath('/work/repo', '.matrix/settings.json'));

    const policy = createDefaultSandboxPolicy({
      workspacePath: '/work/repo',
      scratchPath: '/tmp/mx-scratch',
      homeDir: '/home/dev',
    });
    const containerArgs = buildHardenedContainerArgs({
      cwd: '/work/repo',
      scratchPath: '/tmp/mx-scratch',
      policy,
      pathExists: () => true,
    });
    assert.ok(containerArgs.some((a) => a.replace(/\\/g, '/') === '/work/repo/.git/hooks:/workspace/.git/hooks:ro'));
    assert.ok(containerArgs.some((a) => a.replace(/\\/g, '/') === '/work/repo/.git/config:/workspace/.git/config:ro'));
    assert.ok(containerArgs.some((a) => a.replace(/\\/g, '/') === '/work/repo/.matrix:/workspace/.matrix:ro'));
  });

  it('4 & 9. Blocks daemon loopback port and blocklisted domains via SandboxEgressProxy', async () => {
    const proxy = new SandboxEgressProxy({
      blockedPorts: [4173],
      blockedDomains: ['evil.example', '*.tracker.net'],
      lookupFn: async (h) => (h === 'rebind.example' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]),
    });
    await assert.rejects(() => proxy.validateTarget('127.0.0.1', 4173), /daemon port 4173/i);
    await assert.rejects(() => proxy.validateTarget('evil.example', 443), /blocklist/i);
    await assert.rejects(() => proxy.validateTarget('sub.tracker.net', 443), /blocklist/i);
    await assert.rejects(() => proxy.validateTarget('rebind.example', 443), /private IP 127\.0\.0\.1/i);
    await proxy.validateTarget('docs.example.com', 443);
  });

  it('5. Never mounts docker.sock or podman.sock in Tier-2 containers', () => {
    const policy = createDefaultSandboxPolicy({ workspacePath: '/work/repo', scratchPath: '/tmp/s' });
    const args = buildHardenedContainerArgs({ cwd: '/work/repo', scratchPath: '/tmp/s', policy, pathExists: () => true });
    const joined = args.join(' ');
    assert.ok(!joined.includes('docker.sock'));
    assert.ok(!joined.includes('podman.sock'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--network=none'));
  });

  it('6 & 12. Propagates --die-with-parent, memory limit, and PIDs limit', () => {
    const policy = createDefaultSandboxPolicy({
      workspacePath: '/work/repo',
      scratchPath: '/tmp/s',
      memoryLimitMb: 512,
      pidsLimit: 32,
    });
    const bwrapArgs = buildLinuxBwrapArgs({ cwd: '/work/repo', scratchPath: '/tmp/s', policy, pathExists: () => false });
    assert.ok(bwrapArgs.includes('--die-with-parent'));
    assert.ok(bwrapArgs.includes('--unshare-pid'));
    assert.ok(bwrapArgs.includes('--unshare-net'));

    const containerArgs = buildHardenedContainerArgs({ cwd: '/work/repo', scratchPath: '/tmp/s', policy, pathExists: () => false });
    assert.ok(containerArgs.includes('--memory=512m'));
    assert.ok(containerArgs.includes('--pids-limit=32'));
  });

  it('8. Enforces strict policy monotonicity (narrowSandboxPolicy cannot widen privileges)', () => {
    const parent = createDefaultSandboxPolicy({
      workspacePath: '/work/repo',
      scratchPath: '/tmp/s',
      networkMode: 'none',
      memoryLimitMb: 512,
      pidsLimit: 32,
      requestedTier: 'TIER2_CONTAINER',
      failClosed: true,
      allowDegradedHost: false,
      blockedDomains: ['bad.example'],
    });
    const child = narrowSandboxPolicy(parent, {
      networkMode: 'full',
      memoryLimitMb: 4096,
      pidsLimit: 512,
      requestedTier: 'TIER1_KERNEL',
      failClosed: false,
      allowDegradedHost: true,
      deniedReadPaths: [],
      blockedDomains: ['worse.example'],
    });
    assert.equal(child.networkMode, 'none');
    assert.equal(child.memoryLimitMb, 512);
    assert.equal(child.pidsLimit, 32);
    assert.equal(child.requestedTier, 'TIER2_CONTAINER');
    assert.equal(child.failClosed, true);
    assert.equal(child.allowDegradedHost, false);
    assert.ok(child.deniedReadPaths.length >= parent.deniedReadPaths.length);
    assert.ok(child.blockedDomains?.includes('bad.example'));
    assert.ok(child.blockedDomains?.includes('worse.example'));
  });

  it('10. Fails closed when sandbox unavailable and escalates to Podman or WSL2 bwrap', () => {
    const closed = resolveSandboxSpawnSpec({
      command: 'echo hi',
      cwd: 'D:\\repo',
      platform: 'win32',
      capabilities: NO_RUNTIME_CAPS,
      failClosed: true,
      allowDegradedHost: false,
    });
    assert.equal(closed.actualTier, 'FAIL_CLOSED');
    assert.equal(closed.blocked, true);
    assert.ok(closed.enforcementGaps.some((g) => g.severity === 'blocking'));

    const degraded = resolveSandboxSpawnSpec({
      command: 'echo hi',
      cwd: 'D:\\repo',
      platform: 'win32',
      capabilities: NO_RUNTIME_CAPS,
      failClosed: true,
      allowDegradedHost: true,
    });
    assert.equal(degraded.actualTier, 'HOST_DEGRADED');

    const podmanEsc = resolveSandboxSpawnSpec({
      command: 'npm install',
      cwd: 'D:\\repo',
      platform: 'win32',
      capabilities: { ...NO_RUNTIME_CAPS, hasPodman: true },
      failClosed: true,
      allowDegradedHost: false,
    });
    assert.equal(podmanEsc.actualTier, 'TIER2_CONTAINER');
    assert.equal(podmanEsc.file, 'podman');

    const wslSpec = resolveSandboxSpawnSpec({
      command: 'echo hi',
      cwd: 'D:\\repo',
      platform: 'win32',
      capabilities: { ...NO_RUNTIME_CAPS, hasWslBwrap: true },
      failClosed: true,
      allowDegradedHost: false,
    });
    assert.equal(wslSpec.actualTier, 'TIER1_WSL2_BWRAP');
    assert.equal(wslSpec.file, 'wsl');
    assert.equal(toWslPath('D:\\Projects\\repo'), '/mnt/d/Projects/repo');
  });

  it('10b. Linux restricted user namespaces trigger escalation or fail-closed', () => {
    const spec = resolveSandboxSpawnSpec({
      command: 'ls',
      cwd: '/work/repo',
      platform: 'linux',
      capabilities: { ...NO_RUNTIME_CAPS, platform: 'linux', hasBwrap: true, bwrapUserNsOk: false },
      failClosed: true,
      allowDegradedHost: false,
    });
    assert.equal(spec.actualTier, 'FAIL_CLOSED');
    assert.equal(spec.blocked, true);
    assert.ok(spec.enforcementGaps.some((g) => g.capability === 'user-namespaces'));
  });

  it('10c. Harness-owned tier selection escalates risky ops and never lets model downgrade', () => {
    assert.equal(selectSandboxTier({ isPackageInstall: true }), 'TIER2_CONTAINER');
    assert.equal(selectSandboxTier({ isThirdPartyMcp: true }), 'TIER2_CONTAINER');
    assert.equal(selectSandboxTier({ modelRequestedEscalation: true }), 'TIER2_CONTAINER');
    assert.equal(selectSandboxTier({ readOnly: true }), 'TIER1_KERNEL');
  });

  it('11. Scrubs Vault, LLM, and daemon tokens from clean child environments', () => {
    const env = createCleanProcessEnv({
      PATH: '/usr/bin',
      GEMINI_API_KEY: 'AIzaSecret12345',
      OPENAI_API_KEY: 'sk-secret12345',
      MATRIX_DAEMON_TOKEN: 'daemon-tok',
      MATRIX_SESSION_TOKEN: 'session-tok',
      MATRIX_VAULT_PASSPHRASE: 'vault-pass',
      CUSTOM_SAFE: 'hello',
    });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.CUSTOM_SAFE, 'hello');
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.MATRIX_DAEMON_TOKEN, undefined);
    assert.equal(env.MATRIX_SESSION_TOKEN, undefined);
    assert.equal(env.MATRIX_VAULT_PASSPHRASE, undefined);
  });

  it('12b. Reuses a single warm per-session Tier-2 container and cleans up on stop', () => {
    const calls: string[][] = [];
    let running = false;
    const fakeSpawnSync = ((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === 'inspect') {
        return { status: running ? 0 : 1, stdout: running ? 'true\n' : '', stderr: '' };
      }
      if (args[0] === 'run' && args[1] === '-d') {
        running = true;
        return { status: 0, stdout: 'cid123\n', stderr: '' };
      }
      if (args[0] === 'rm' && args[1] === '-f') {
        running = false;
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }) as unknown as typeof import('node:child_process').spawnSync;

    const policy = createDefaultSandboxPolicy({ workspacePath: '/work/warm', scratchPath: '/tmp/w' });
    const first = ensureSessionContainer({ runtime: 'docker', cwd: '/work/warm', scratchPath: '/tmp/w', policy, pathExists: () => false, spawnSyncFn: fakeSpawnSync });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.reused, false);
    const runCall = calls.find((c) => c[0] === 'run')!;
    assert.ok(runCall.includes('-d'));
    assert.ok(runCall.includes('--rm'));
    assert.ok(runCall.includes('matrix.managed=true'));
    assert.equal(runCall[runCall.length - 1], 'infinity');

    const second = ensureSessionContainer({ runtime: 'docker', cwd: '/work/warm', scratchPath: '/tmp/w', policy, pathExists: () => false, spawnSyncFn: fakeSpawnSync });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.reused, true);
    assert.equal(second.containerName, first.containerName);

    assert.deepEqual(buildSessionExecArgs(first.containerName, 'echo hi'), ['exec', '-w', '/workspace', first.containerName, 'sh', '-c', 'echo hi']);
    assert.equal(listActiveSessionContainers().length, 1);

    const removed = stopAllSessionContainers(true, fakeSpawnSync);
    assert.equal(removed, 1);
    assert.equal(listActiveSessionContainers().length, 0);
    assert.ok(calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === first.containerName));
  });
});
