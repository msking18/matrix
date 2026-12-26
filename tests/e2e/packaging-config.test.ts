/**
 * @fileoverview E2E verification tests for Matrix cross-platform Electron
 * packaging targets, secret exclusions, and Electron Fuses security auditing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildElectronPackagingConfig,
  validatePackagingSecurity,
} from '../../apps/desktop/src/packaging/electron-builder.config.ts';
import type {
  ElectronBuilderConfig,
  ElectronFusesConfig,
} from '../../apps/desktop/src/packaging/electron-builder.config.ts';

describe('Electron cross-platform packaging configuration', () => {
  it('configures Windows (nsis), macOS (dmg + hardenedRuntime), and Linux (AppImage) across x64 and arm64', () => {
    const config: ElectronBuilderConfig = buildElectronPackagingConfig();

    assert.equal(config.appId, 'matrix.agent.harness');
    assert.equal(config.productName, 'Matrix');

    assert.deepEqual(config.win.target, [
      { target: 'nsis', arch: ['x64', 'arm64'] },
    ]);
    assert.equal(typeof config.win.artifactName, 'string');
    assert.ok(config.win.artifactName.length > 0);

    assert.deepEqual(config.mac.target, [
      { target: 'dmg', arch: ['x64', 'arm64'] },
    ]);
    assert.equal(config.mac.hardenedRuntime, true);
    assert.equal(config.mac.gatekeeperAssess, false);
    assert.equal(config.mac.category, 'public.app-category.developer-tools');

    assert.deepEqual(config.linux.target, [
      { target: 'AppImage', arch: ['x64', 'arm64'] },
    ]);
    assert.equal(config.linux.category, 'Development');
  });

  it('enables asar packaging, drops stale node-pty unpack, configures extraResources and afterPack', () => {
    const config = buildElectronPackagingConfig();

    assert.equal(config.asar, true);
    assert.deepEqual(config.asarUnpack, []);
    assert.equal(config.afterPack, 'scripts/after-pack-fuses.mjs');

    const dests = config.extraResources.map((e) => e.to);
    for (const req of ['app/daemon', 'app/ui', 'app/cli', 'runtime']) {
      assert.equal(dests.includes(req), true, `missing extraResource destination: ${req}`);
    }

    assert.ok(config.files.includes('!**/*.db*'));
    assert.ok(config.files.includes('!**/.env*'));
    assert.ok(config.files.includes('!**/.matrix/**'));
    assert.ok(config.files.includes('!**/tests/**'));
  });

  it('passes validatePackagingSecurity on the default hardened config', () => {
    const config = buildElectronPackagingConfig();
    assert.equal(config.fuses.enableEmbeddedAsarIntegrityValidation, true);
    const result = validatePackagingSecurity(config);

    assert.equal(result.valid, true);
    assert.deepEqual(result.violations, []);
  });

  it('rejects tampered Electron Fuses such as runAsNode: true or disabled ASAR integrity', () => {
    const base = buildElectronPackagingConfig();
    const tamperedFuses = {
      ...base.fuses,
      runAsNode: true,
      enableEmbeddedAsarIntegrityValidation: false,
    } as unknown as ElectronFusesConfig;

    const tamperedConfig: ElectronBuilderConfig = {
      ...base,
      fuses: tamperedFuses,
    };

    const result = validatePackagingSecurity(tamperedConfig);
    assert.equal(result.valid, false);
    assert.ok(
      result.violations.some((msg) => msg.includes('runAsNode')),
      `Expected runAsNode violation, got: ${result.violations.join('; ')}`,
    );
    assert.ok(
      result.violations.some((msg) => msg.includes('enableEmbeddedAsarIntegrityValidation')),
      `Expected ASAR integrity violation, got: ${result.violations.join('; ')}`,
    );
  });

  it('rejects configs missing .db or .env exclusions or disabling asar / hardenedRuntime', () => {
    const base = buildElectronPackagingConfig();

    const missingDbConfig: ElectronBuilderConfig = {
      ...base,
      files: base.files.filter((entry) => entry !== '!**/*.db*'),
    };
    const missingDbResult = validatePackagingSecurity(missingDbConfig);
    assert.equal(missingDbResult.valid, false);
    assert.ok(
      missingDbResult.violations.some((msg) => msg.includes('!**/*.db*')),
    );

    const missingEnvConfig: ElectronBuilderConfig = {
      ...base,
      files: base.files.filter((entry) => entry !== '!**/.env*'),
    };
    const missingEnvResult = validatePackagingSecurity(missingEnvConfig);
    assert.equal(missingEnvResult.valid, false);
    assert.ok(
      missingEnvResult.violations.some((msg) => msg.includes('!**/.env*')),
    );

    const disabledAsarAndMac = {
      ...base,
      asar: false,
      mac: { ...base.mac, hardenedRuntime: false },
    } as unknown as ElectronBuilderConfig;
    const disabledResult = validatePackagingSecurity(disabledAsarAndMac);
    assert.equal(disabledResult.valid, false);
    assert.ok(disabledResult.violations.some((msg) => msg.includes('asar')));
    assert.ok(
      disabledResult.violations.some((msg) => msg.includes('hardenedRuntime')),
    );
  });
});
