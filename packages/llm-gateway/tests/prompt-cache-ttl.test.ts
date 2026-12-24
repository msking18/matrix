import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAnthropicPayload } from '../src/adapters/anthropic-payload.helper.ts';
import { buildOpenRouterPayload } from '../src/adapters/openrouter-mappers.ts';
import { buildChatPayload } from '../src/adapters/openai.adapter.ts';
import type { LLMChatRequest } from '../../shared-types/src/index.ts';

function baseReq(modelId: string, cacheTtl?: 'default' | 'extended'): LLMChatRequest {
  return {
    modelId,
    role: 'coder',
    cacheTtl,
    messages: [
      { role: 'system', content: 'System prompt', cacheBreakpoint: true },
      { role: 'user', content: 'User turn', cacheBreakpoint: true },
      { role: 'assistant', content: 'Assistant turn', cacheBreakpoint: true },
      { role: 'tool', toolCallId: 'call_1', content: 'Tool output', cacheBreakpoint: true },
    ],
  };
}

describe('Extended Prompt Cache TTL', () => {
  it('buildAnthropicPayload emits standard ephemeral by default and ttl: 1h when extended', () => {
    const def = buildAnthropicPayload(baseReq('claude-sonnet-4-5'));
    const sysDef = def.system as Array<{ cache_control?: Record<string, unknown> }>;
    assert.deepEqual(sysDef[0]?.cache_control, { type: 'ephemeral' });

    const ext = buildAnthropicPayload(baseReq('claude-sonnet-4-5', 'extended'));
    const sysExt = ext.system as Array<{ cache_control?: Record<string, unknown> }>;
    assert.deepEqual(sysExt[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });

    const msgsExt = ext.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // user, assistant, tool_result (mapped to user role)
    assert.deepEqual(msgsExt[0]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(msgsExt[1]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(msgsExt[2]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });
  });

  it('buildOpenRouterPayload emits ttl: 1h for anthropic/* (including role: tool) when extended, and keeps default/plain tool for google/*', () => {
    const anthExt = buildOpenRouterPayload(baseReq('anthropic/claude-sonnet-4-5', 'extended'));
    const anthMsgs = anthExt.messages as Array<{ content: Array<{ cache_control?: Record<string, unknown> }> }>;
    assert.deepEqual(anthMsgs[0]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(anthMsgs[1]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(anthMsgs[3]?.content[0]?.cache_control, { type: 'ephemeral', ttl: '1h' });

    const anthDef = buildOpenRouterPayload(baseReq('anthropic/claude-sonnet-4-5', 'default'));
    const anthDefMsgs = anthDef.messages as Array<{ content: Array<{ cache_control?: Record<string, unknown> }> }>;
    assert.deepEqual(anthDefMsgs[3]?.content[0]?.cache_control, { type: 'ephemeral' });

    const googExt = buildOpenRouterPayload(baseReq('google/gemini-2.5-pro', 'extended'));
    const googMsgs = googExt.messages as Array<{ content: unknown }>;
    assert.deepEqual((googMsgs[0]?.content as Array<{ cache_control?: Record<string, unknown> }>)[0]?.cache_control, { type: 'ephemeral' });
    assert.equal(googMsgs[3]?.content, 'Tool output');
  });

  it('buildChatPayload (OpenAI) sets prompt_cache_retention: 24h on supported models when extended', () => {
    const gpt41Ext = buildChatPayload(baseReq('gpt-4.1', 'extended'));
    assert.equal(gpt41Ext.prompt_cache_retention, '24h');

    const gpt51Ext = buildChatPayload(baseReq('gpt-5.1-codex', 'extended'));
    assert.equal(gpt51Ext.prompt_cache_retention, '24h');

    const gpt4oExt = buildChatPayload(baseReq('gpt-4o', 'extended'));
    assert.equal(gpt4oExt.prompt_cache_retention, undefined);

    const gpt41Def = buildChatPayload(baseReq('gpt-4.1', 'default'));
    assert.equal(gpt41Def.prompt_cache_retention, undefined);
  });
});
