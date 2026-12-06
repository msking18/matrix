/**
 * @fileoverview Tests for Phase 5 Task 1: PermissionScope, ApiTokensStore, and zero-trust auth resolver.
 */
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import test from 'node:test';
import { ALL_PERMISSION_SCOPES } from '../../../packages/shared-types/src/index.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { hasScope, resolveRequestPrincipal } from '../src/server/api/api-auth.helper.ts';
import { isProtectedApiPath } from '../src/server/http/http-utils.helper.ts';

function fakeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

test('ALL_PERMISSION_SCOPES includes all 18 platform scopes', () => {
  assert.equal(ALL_PERMISSION_SCOPES.length, 18);
  assert.ok(ALL_PERMISSION_SCOPES.includes('proxy:invoke'));
  assert.ok(ALL_PERMISSION_SCOPES.includes('ui:panel'));
});

test('ApiTokensStore mints SHA-256 hashed tokens, verifies once-returned secret, and enforces expiry/revocation', () => {
  const reg = new GlobalRegistryService({ globalDbPath: ':memory:', masterPassphrase: 'test-passphrase-123' });
  try {
    const created = reg.apiTokens.createToken({
      name: 'ci-runner',
      scopes: ['tasks:read', 'turns:write'],
      workspaceIds: ['ws-1'],
    });
    assert.ok(created.plaintextToken.startsWith('mtx_tok_'));
    assert.equal(created.record.tokenPrefix, created.plaintextToken.slice(0, 16));
    assert.deepEqual(created.record.scopes, ['tasks:read', 'turns:write']);
    assert.deepEqual(created.record.workspaceIds, ['ws-1']);

    const row = reg.rawDb.prepare('SELECT token_hash FROM api_tokens WHERE id = ?').get(created.record.id) as { token_hash: string };
    assert.notEqual(row.token_hash, created.plaintextToken);
    assert.equal(row.token_hash.length, 64);

    const listed = reg.apiTokens.listTokens();
    assert.equal(listed.length, 1);
    assert.equal('tokenHash' in listed[0], false);

    const principal = reg.apiTokens.verifyToken(created.plaintextToken);
    assert.ok(principal && principal.kind === 'api_token');
    assert.equal(principal.tokenId, created.record.id);
    assert.ok(reg.apiTokens.listTokens()[0].lastUsedAt);

    assert.equal(hasScope(principal, 'tasks:read', 'ws-1'), true);
    assert.equal(hasScope(principal, 'tasks:read', 'ws-2'), false);
    assert.equal(hasScope(principal, 'swarms:write', 'ws-1'), false);

    assert.equal(reg.apiTokens.revokeToken(created.record.id), true);
    assert.equal(reg.apiTokens.verifyToken(created.plaintextToken), null);

    const expired = reg.apiTokens.createToken({
      name: 'expired-tok',
      scopes: ['workspaces:read'],
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    assert.equal(reg.apiTokens.verifyToken(expired.plaintextToken), null);
  } finally {
    reg.close();
  }
});

test('resolveRequestPrincipal distinguishes daemon session from external scoped tokens', () => {
  const reg = new GlobalRegistryService({ globalDbPath: ':memory:', masterPassphrase: 'test-passphrase-123' });
  try {
    const sessionTok = 'session-secret-token-abc';
    const created = reg.apiTokens.createToken({ name: 'ext', scopes: ['workspaces:read'] });

    const pSession = resolveRequestPrincipal(fakeReq({ authorization: `Bearer ${sessionTok}` }), sessionTok, reg.apiTokens);
    assert.deepEqual(pSession, { kind: 'session', scopes: '*' });

    const pCookie = resolveRequestPrincipal(fakeReq({ cookie: `matrix_session=${sessionTok}` }), sessionTok, reg.apiTokens);
    assert.deepEqual(pCookie, { kind: 'session', scopes: '*' });

    const pToken = resolveRequestPrincipal(fakeReq({ authorization: `Bearer ${created.plaintextToken}` }), sessionTok, reg.apiTokens);
    assert.ok(pToken && pToken.kind === 'api_token');
    assert.equal(pToken.name, 'ext');

    const pBad = resolveRequestPrincipal(fakeReq({ authorization: 'Bearer wrong' }), sessionTok, reg.apiTokens);
    assert.equal(pBad, null);

    assert.equal(isProtectedApiPath('/api/v1/workspaces', 'GET'), true);
    assert.equal(isProtectedApiPath('/proxy/v1/chat/completions', 'POST'), true);
    assert.equal(isProtectedApiPath('/api/v1/webhooks/hook-123', 'POST'), false);
    assert.equal(isProtectedApiPath('/api/v1/webhooks', 'GET'), true);
  } finally {
    reg.close();
  }
});
