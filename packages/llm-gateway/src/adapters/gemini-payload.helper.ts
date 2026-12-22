/**
 * @fileoverview Google Gemini `@google/genai` v1beta `generateContent` payload builder
 * supporting tool call/response IDs, thoughtSignature echo, and inlineData images.
 */

import type { LLMChatRequest } from '../../../shared-types/src/index.ts';
import { buildByteStableMessages } from './adapter-utils.ts';
import { applyGeminiThinking } from './thinking-mapper.ts';

/** Builds a `@google/genai` v1beta `generateContent` payload from normalized messages. */
export function buildGeminiPayload(request: LLMChatRequest): Record<string, unknown> {
  const ordered = buildByteStableMessages(request.messages);
  const systemParts = ordered.filter((m) => m.role === 'system').map((m) => ({ text: m.content }));
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  for (const m of ordered) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const part = {
        functionResponse: {
          ...(m.toolCallId ? { id: m.toolCallId } : {}),
          name: m.toolName ?? 'tool',
          response: { result: m.content },
        },
      };
      const last = contents[contents.length - 1];
      if (last?.role === 'user' && last.parts.every((p) => 'functionResponse' in p)) last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    } else if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: { ...(tc.id ? { id: tc.id } : {}), name: tc.name, args: tc.arguments },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      contents.push({ role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] });
    } else {
      const parts: Array<Record<string, unknown>> = [{ text: m.content }];
      for (const att of m.attachments ?? []) {
        if (att.kind === 'image' && att.contentBase64) {
          parts.push({ inlineData: { mimeType: att.mimeType, data: att.contentBase64 } });
        }
      }
      const last = contents[contents.length - 1];
      if (last?.role === 'user' && !last.parts.some((p) => 'functionResponse' in p)) last.parts.push(...parts);
      else contents.push({ role: 'user', parts });
    }
  }

  const payload: Record<string, unknown> = { contents };
  if (systemParts.length > 0) payload.systemInstruction = { parts: systemParts };
  const geminiTools: Array<Record<string, unknown>> = [];
  const fnTools = request.nativeWebSearch
    ? (request.tools ?? []).filter((t) => t.name !== 'web_search')
    : (request.tools ?? []);
  if (fnTools.length) {
    geminiTools.push({ functionDeclarations: fnTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parametersSchema })) });
  }
  if (request.nativeWebSearch) {
    geminiTools.push({ googleSearch: {} });
  }
  if (geminiTools.length > 0) payload.tools = geminiTools;
  if (fnTools.length && request.nativeWebSearch) {
    payload.toolConfig = { includeServerSideToolInvocations: true };
  }
  const genConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) genConfig.temperature = request.temperature;
  if (request.maxOutputTokens !== undefined) genConfig.maxOutputTokens = request.maxOutputTokens;
  applyGeminiThinking(genConfig, request.modelId, request);
  if (Object.keys(genConfig).length > 0) payload.generationConfig = genConfig;
  return payload;
}
