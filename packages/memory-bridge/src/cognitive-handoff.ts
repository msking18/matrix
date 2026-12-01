/**
 * @fileoverview Cross-model Cognitive Handoff Packet compiler, `<MATRIX_COGNITIVE_HANDOFF>`
 * formatter, and context-window downshift compactor (`docs/04`, ADR D12).
 */

import type { ChatMessage, CognitiveHandoffPacket } from '../../shared-types/src/index.ts';
import type { AgDeadEndRecord, AgMemoryNode } from './memory-types.ts';

/** Input parameters required to compile a deterministic `CognitiveHandoffPacket`. */
export interface CompileCognitiveHandoffParams {
  activeGoal: string;
  previousModelId: string;
  nextModelId: string;
  handoffReason: string;
  architectureNodes: AgMemoryNode[];
  dirtyFiles: string[];
  fileMemories: AgMemoryNode[];
  deadEnds: AgDeadEndRecord[];
  nextMicroTask: string;
}

/** Result returned by `compactMessagesForTargetWindow`. */
export interface CompactMessagesResult {
  messages: ChatMessage[];
  wasCompacted: boolean;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
}

const HANDOFF_OPEN_TAG = '<MATRIX_COGNITIVE_HANDOFF>';
const HANDOFF_CLOSE_TAG = '</MATRIX_COGNITIVE_HANDOFF>';

function normalizeRelPath(filePath: string): string {
  return filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function compactText(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= maxChars ? singleLine : `${singleLine.slice(0, maxChars - 3)}...`;
}

function estimateTokens(content: string): number {
  return Math.ceil(content.length / 4);
}

function sumTokens(messages: ChatMessage[]): number {
  return messages.reduce((acc, msg) => acc + estimateTokens(msg.content), 0);
}

/**
 * Compiles a deterministic `CognitiveHandoffPacket` from `.ag-memory-mcp` architecture,
 * file-anchored invariants, dirty branch files, and active anti-loop dead-ends.
 */
export function compileCognitiveHandoff(
  params: CompileCognitiveHandoffParams,
): CognitiveHandoffPacket {
  const hydratedArchitectureSummaries = params.architectureNodes.map((node) => {
    const label = node.slug ?? node.id;
    return `[${label}] ${node.title}: ${compactText(node.summary, 220)}`;
  });

  const uniqueDirtyFiles = Array.from(
    new Set(params.dirtyFiles.map(normalizeRelPath).filter((p) => p.length > 0)),
  );
  const modifiedFilesSummary = uniqueDirtyFiles.map((filePath) => {
    const anchored = params.fileMemories.filter((mem) =>
      mem.files.some((f) => normalizeRelPath(f) === filePath),
    );
    if (anchored.length === 0) return filePath;
    const notes = anchored
      .map((mem) => `${mem.title}: ${compactText(mem.summary, 140)}`)
      .join('; ');
    return `${filePath} — ${notes}`;
  });

  const forbiddenDeadEnds = params.deadEnds
    .filter((de) => de.status === 'ACTIVE')
    .map((de) => {
      const constraint = de.constraints.length > 0 ? de.constraints.join('; ') : de.rootCause;
      return `[dead_end ${de.id}] Error: \`${de.errorPattern}\` | Failed Fix: ${de.attemptedSolution} | Constraint: ${constraint}`;
    });

  return {
    activeGoal: params.activeGoal,
    previousModelId: params.previousModelId,
    nextModelId: params.nextModelId,
    handoffReason: params.handoffReason,
    hydratedArchitectureSummaries,
    modifiedFilesSummary,
    forbiddenDeadEnds,
    nextMicroTask: params.nextMicroTask,
  };
}

/**
 * Renders a `CognitiveHandoffPacket` into the exact `<MATRIX_COGNITIVE_HANDOFF>`
 * markdown block defined in `docs/04`.
 */
export function formatHandoffMarkdown(packet: CognitiveHandoffPacket): string {
  const archSection =
    packet.hydratedArchitectureSummaries.length > 0
      ? `\n${packet.hydratedArchitectureSummaries.map((item) => `  - ${item}`).join('\n')}`
      : ' None';
  const filesSection =
    packet.modifiedFilesSummary.length > 0
      ? `\n${packet.modifiedFilesSummary.map((item) => `  - ${item}`).join('\n')}`
      : ' None';
  const deadEndSection =
    packet.forbiddenDeadEnds.length > 0
      ? `\n${packet.forbiddenDeadEnds.map((item, idx) => `  ${idx + 1}. ${item}`).join('\n')}`
      : ' None';

  return [
    HANDOFF_OPEN_TAG,
    `- **Active Goal:** ${packet.activeGoal}`,
    `- **Previous Model & Handoff Reason:** ${packet.previousModelId} -> ${packet.nextModelId} | Reason: ${packet.handoffReason}`,
    `- **Hydrated Project Architecture (.ag-memory-mcp):**${archSection}`,
    `- **Files Modified in Current Branch:**${filesSection}`,
    `- **Forbidden Dead-Ends (DO NOT REPEAT):**${deadEndSection}`,
    `- **Immediate Next Micro-Task:** ${packet.nextMicroTask}`,
    HANDOFF_CLOSE_TAG,
  ].join('\n');
}

/**
 * Downshifts a chat transcript to fit within `75%` of `targetContextTokens`, preserving
 * static system prompts and the newest turns while compacting older history into a
 * `<MATRIX_COGNITIVE_HANDOFF>` system checkpoint.
 */
export function compactMessagesForTargetWindow(
  messages: ChatMessage[],
  targetContextTokens: number,
  handoffPacket: CognitiveHandoffPacket,
): CompactMessagesResult {
  const budgetTokens = Math.max(1, Math.floor(targetContextTokens * 0.75));
  const estimatedTokensBefore = sumTokens(messages);

  if (estimatedTokensBefore <= budgetTokens) {
    return {
      messages: [...messages],
      wasCompacted: false,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
    };
  }

  const staticSystems = messages.filter(
    (m) => m.role === 'system' && !m.content.includes(HANDOFF_OPEN_TAG),
  );
  const conversational = messages.filter((m) => m.role !== 'system');
  const handoffMessage: ChatMessage = {
    role: 'system',
    content: formatHandoffMarkdown(handoffPacket),
  };

  let usedTokens = sumTokens(staticSystems) + estimateTokens(handoffMessage.content);
  const tail: ChatMessage[] = [];

  for (let i = conversational.length - 1; i >= 0; i -= 1) {
    const candidate = conversational[i];
    const msgTokens = estimateTokens(candidate.content);
    if (usedTokens + msgTokens <= budgetTokens) {
      tail.unshift(candidate);
      usedTokens += msgTokens;
    } else {
      break;
    }
  }

  while (tail.length > 0 && tail[0].role === 'tool') {
    tail.shift();
  }

  if (tail.length === 0 && conversational.length > 0 && budgetTokens > usedTokens + 16) {
    let latest: ChatMessage | undefined;
    for (let i = conversational.length - 1; i >= 0; i -= 1) {
      if (conversational[i].role !== 'tool') {
        latest = conversational[i];
        break;
      }
    }
    if (latest) {
      const maxChars = Math.max(32, (budgetTokens - usedTokens) * 4 - 3);
      const content =
        latest.content.length <= maxChars ? latest.content : `${latest.content.slice(0, maxChars)}...`;
      tail.push({ ...latest, content });
    }
  }

  const compacted = [...staticSystems, handoffMessage, ...tail];
  return {
    messages: compacted,
    wasCompacted: true,
    estimatedTokensBefore,
    estimatedTokensAfter: sumTokens(compacted),
  };
}
