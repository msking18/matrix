/**
 * @fileoverview Pure thinking/reasoning configuration mappers for all 5 LLM gateway providers.
 */

import type { LLMChatRequest, ThinkingLevel } from '../../../shared-types/src/index.ts';
import type { LocalRuntimeId } from './local-runtime-probes.ts';

const LEVEL_BUDGETS: Record<'low' | 'medium' | 'high' | 'xhigh' | 'max', number> = {
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 28672,
  max: 32768,
};

function isEffortLevel(level?: ThinkingLevel): level is 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  return level === 'low' || level === 'medium' || level === 'high' || level === 'xhigh' || level === 'max';
}

function toThreeTierEffort(level: 'low' | 'medium' | 'high' | 'xhigh' | 'max'): 'low' | 'medium' | 'high' {
  return level === 'xhigh' || level === 'max' ? 'high' : level;
}

function budgetToEffort(budget: number): 'low' | 'medium' | 'high' {
  if (budget <= 2048) return 'low';
  if (budget <= 8192) return 'medium';
  return 'high';
}

/** Resolves a normalized `ThinkingLevel` + optional legacy budget into a token budget. */
export function resolveThinkingBudget(
  level?: ThinkingLevel,
  explicitBudget?: number,
): number | null | undefined {
  if (level === 'off') return 0;
  if (isEffortLevel(level)) return LEVEL_BUDGETS[level];
  return explicitBudget;
}

const OPENAI_REASONING_MODEL_RE = /^(o1|o3|o4|gpt-[5-9])/i;
const OPENAI_EXTENDED_EFFORT_RE = /^gpt-[6-9]/i;
const ANTHROPIC_ADAPTIVE_THINKING_RE = /(?:4[.-][6-9]|[5-9][.-]\d|(?:fable|mythos|sonnet|opus|haiku)-[5-9]|claude-[5-9]|fable|mythos)/i;
const ANTHROPIC_XHIGH_RE = /(?:opus-4[.-][7-9]|(?:fable|mythos|opus|sonnet|haiku)-[5-9]|claude-[5-9])/i;

/** Applies Anthropic `/messages` thinking & max_tokens/temperature rules to `payload`. */
export function applyAnthropicThinking(
  payload: Record<string, unknown>,
  request: LLMChatRequest,
): void {
  const isAdaptive = ANTHROPIC_ADAPTIVE_THINKING_RE.test(request.modelId);
  if (request.thinkingLevel === 'off') {
    delete payload.thinking;
    return;
  }
  if (isAdaptive) {
    payload.thinking = { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
    delete payload.temperature;
    if (isEffortLevel(request.thinkingLevel)) {
      const effort = request.thinkingLevel === 'xhigh' && !ANTHROPIC_XHIGH_RE.test(request.modelId)
        ? 'high'
        : request.thinkingLevel;
      payload.output_config = { ...(payload.output_config as Record<string, unknown> | undefined), effort };
      if (effort === 'max') {
        payload.max_tokens = Math.max(Number(payload.max_tokens ?? request.maxOutputTokens ?? 16384), 65536);
      } else if (effort === 'xhigh') {
        payload.max_tokens = Math.max(Number(payload.max_tokens ?? request.maxOutputTokens ?? 16384), 32768);
      }
    }
    return;
  }
  const budget = resolveThinkingBudget(request.thinkingLevel, request.thinkingBudgetTokens);
  if (budget === 0) {
    delete payload.thinking;
    return;
  }
  if (typeof budget === 'number' && budget > 0) {
    payload.thinking = { type: 'enabled', budget_tokens: budget };
    delete payload.temperature;
    payload.max_tokens = Math.max(request.maxOutputTokens ?? 4096, budget + 1024);
  }
}

/** Applies OpenAI `reasoning_effort` rules to `payload` and strips `temperature` on reasoning models. */
export function applyOpenAIThinking(
  payload: Record<string, unknown>,
  request: LLMChatRequest,
): void {
  if (OPENAI_REASONING_MODEL_RE.test(request.modelId)) {
    delete payload.temperature;
  }
  if (isEffortLevel(request.thinkingLevel)) {
    const effort = OPENAI_EXTENDED_EFFORT_RE.test(request.modelId)
      ? request.thinkingLevel
      : /^mistral-5/i.test(request.modelId) && request.thinkingLevel === 'max'
        ? 'max'
        : toThreeTierEffort(request.thinkingLevel);
    payload.reasoning_effort = effort;
    delete payload.temperature;
    return;
  }
  if (request.thinkingLevel === 'off') return;
  const budget = request.thinkingBudgetTokens;
  if (typeof budget === 'number' && budget > 0) {
    payload.reasoning_effort = budgetToEffort(budget);
    delete payload.temperature;
  }
}

/** Applies Gemini `@google/genai` `thinkingConfig` (level for 3/4/helium, budget for 2.5) to `genConfig`. */
export function applyGeminiThinking(
  genConfig: Record<string, unknown>,
  modelId: string,
  request: LLMChatRequest,
): void {
  const level = request.thinkingLevel;
  const budget = resolveThinkingBudget(level, request.thinkingBudgetTokens);
  const isHelium = /gemini-helium/i.test(modelId);
  const isLevelModel = /gemini-(?:[34]|helium)/i.test(modelId);
  if (level === 'off' || budget === 0) {
    if (isLevelModel) {
      genConfig.thinkingConfig = { thinkingLevel: isHelium ? 'minimal' : 'low', includeThoughts: false };
      return;
    }
    const offBudget = /gemini-2\.5-pro/i.test(modelId) ? 128 : 0;
    genConfig.thinkingConfig = { thinkingBudget: offBudget, includeThoughts: false };
    return;
  }
  if (isEffortLevel(level)) {
    if (isLevelModel) {
      const thinkingLevel = isHelium
        ? (level === 'max' ? 'xhigh' : level)
        : toThreeTierEffort(level);
      genConfig.thinkingConfig = { thinkingLevel, includeThoughts: true };
      return;
    }
    genConfig.thinkingConfig = { thinkingBudget: LEVEL_BUDGETS[level], includeThoughts: true };
    return;
  }
  if (typeof budget === 'number' && budget > 0) {
    genConfig.thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
    return;
  }
  if ((!level || level === 'auto') && /(?:gemini-(?:2\.5|3|4|helium)|thinking|deep-research)/i.test(modelId) && !/-tts\b|embedding/i.test(modelId)) {
    genConfig.thinkingConfig = { includeThoughts: true };
  }
}

const OPENROUTER_MANDATORY_REASONING_RE = /(?:gemini-(?:2\.5-pro|[34]|helium)|(?:^|\/)(?:o1|o3|o4|deepseek-r1|qwq))/i;

/** Applies OpenRouter `reasoning` object rules to `payload`. */
export function applyOpenRouterThinking(
  payload: Record<string, unknown>,
  request: LLMChatRequest,
): void {
  const level = request.thinkingLevel;
  const budget = request.thinkingBudgetTokens;
  if (level === 'off' || (!isEffortLevel(level) && budget === 0)) {
    payload.reasoning = OPENROUTER_MANDATORY_REASONING_RE.test(request.modelId)
      ? { effort: 'low' }
      : { enabled: false };
    return;
  }
  if (isEffortLevel(level)) {
    payload.reasoning = { effort: level };
    return;
  }
  if (typeof budget === 'number' && budget > 0) {
    payload.reasoning = { max_tokens: budget };
  }
}

/** Applies local runtime thinking (`think` for Ollama, `reasoning_effort` for OpenAI-compat). */
export function applyLocalThinking(
  payload: Record<string, unknown>,
  runtime: LocalRuntimeId,
  modelId: string,
  request: LLMChatRequest,
): void {
  const level = request.thinkingLevel;
  if (runtime === 'ollama') {
    if (level === 'off') {
      payload.think = false;
    } else if (isEffortLevel(level)) {
      payload.think = /gpt-oss/i.test(modelId) ? toThreeTierEffort(level) : true;
    }
    return;
  }
  if (isEffortLevel(level)) {
    payload.reasoning_effort = toThreeTierEffort(level);
  }
}
