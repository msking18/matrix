/** @fileoverview JSON overlay persistence, group/layout state mutators, handoff formatting, and graph enrichment helpers for `ProjectGraphService`. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationNodeRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import type { ReactFlowGraphPayload } from '../../ipc/ipc-contracts.ts';
import { compileParentDigestBody, mergeHandoffPackets } from './cognitive-handoff.helper.ts';
import { sanitizeNodePositions } from './project-init-helper.ts';

/** Built-in lifecycle phase tags available on every project graph. */
export const BUILTIN_PHASES = ['DESIGN', 'PLAN', 'EXECUTE', 'REVIEW'] as const;
const BUILTIN_PHASE_SET = new Set<string>(BUILTIN_PHASES);
/** Lifecycle phase/tag assigned to a conversation node inside a project workflow (built-in or per-project custom). */
export type ConversationPhase = string;
/** Normalizes a phase tag (trimmed, collapsed whitespace, uppercase, max 24 chars). */
export function normalizePhaseTag(raw: unknown): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 24);
  return s || 'DESIGN';
}
/** Accent color palette token for conversation grouping clusters. */
export type GroupColor = 'indigo' | 'emerald' | 'violet' | 'amber' | 'cyan';
/** Logical conversation group cluster uniting related design, plan, or execution nodes. */
export interface ConversationGroupRecord { id: string; name: string; color: GroupColor; description?: string; createdAt: string; }
/** Workspace-scoped phase, grouping, and ephemeral node metadata overlay. */
export interface ConversationNodeOverlay { phase: ConversationPhase; groupId: string | null; isTemporary: boolean; handoffUpdatedAt?: string; }
/** Launchpad summary card representing an active or recent project workspace. */
export interface ProjectSummaryCard { workspaceDir: string; workspaceName: string; vcsKind: string; nodeCount: number; groupCount: number; isActive: boolean; }

/** Persisted `.matrix/conversation-graph.json` overlay state for a workspace. */
export interface GraphOverlayState {
  groups: ConversationGroupRecord[];
  nodeMeta: Record<string, ConversationNodeOverlay>;
  nodePositions: Record<string, { x: number; y: number }>;
  customPhases: string[];
}

/** Normalizes and registers a custom phase tag into `state.customPhases` if not built-in (max 24 custom tags). */
export function registerCustomPhase(state: GraphOverlayState, rawPhase: unknown): string {
  const tag = normalizePhaseTag(rawPhase);
  if (!BUILTIN_PHASE_SET.has(tag) && !state.customPhases.includes(tag) && state.customPhases.length < 24) {
    state.customPhases.push(tag);
  }
  return tag;
}

const SEEDED_NODE_OVERLAYS: Record<string, ConversationNodeOverlay> = {
  'node-plan-1': { phase: 'DESIGN', groupId: 'grp-design-plan', isTemporary: false }, 'node-route-2': { phase: 'PLAN', groupId: 'grp-design-plan', isTemporary: false },
  'node-vault-3': { phase: 'EXECUTE', groupId: 'grp-exec-verify', isTemporary: false }, 'node-arena-4': { phase: 'EXECUTE', groupId: 'grp-exec-verify', isTemporary: false },
  'node-dead-5': { phase: 'REVIEW', groupId: 'grp-exec-verify', isTemporary: false },
};

/** Resolves a node's phase, group assignment, and temporary flag from persisted state or seeded defaults. */
export function resolveNodeOverlay(state: GraphOverlayState, seedDemo: boolean, nodeId: string): ConversationNodeOverlay {
  return { ...(state.nodeMeta[nodeId] ?? (seedDemo ? SEEDED_NODE_OVERLAYS[nodeId] : undefined) ?? { phase: 'DESIGN', groupId: null, isTemporary: false }) };
}

/** Loads persisted `.matrix/conversation-graph.json` overlay state with optional demo seeding. */
export function loadGraphOverlayState(workspaceDir: string, seedDemo: boolean): GraphOverlayState {
  const now = new Date().toISOString();
  const state: GraphOverlayState = {
    groups: seedDemo ? [{ id: 'grp-design-plan', name: 'Discovery, Design & Plan', color: 'indigo', createdAt: now }, { id: 'grp-exec-verify', name: 'Implementation & Verification', color: 'emerald', createdAt: now }] : [],
    nodeMeta: seedDemo ? Object.fromEntries(Object.entries(SEEDED_NODE_OVERLAYS).map(([k, v]) => [k, { ...v }])) : {},
    nodePositions: {},
    customPhases: [],
  };
  const file = join(workspaceDir, '.matrix', 'conversation-graph.json');
  if (!existsSync(file)) return state;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { groups?: ConversationGroupRecord[]; nodeMeta?: Record<string, ConversationNodeOverlay>; nodePositions?: unknown; customPhases?: unknown };
    if (Array.isArray(parsed.groups)) state.groups = parsed.groups;
    if (parsed.nodeMeta && typeof parsed.nodeMeta === 'object') state.nodeMeta = { ...state.nodeMeta, ...parsed.nodeMeta };
    state.nodePositions = sanitizeNodePositions(parsed.nodePositions);
    if (Array.isArray(parsed.customPhases)) {
      for (const cp of parsed.customPhases) registerCustomPhase(state, cp);
    }
  } catch { /* fallback to defaults */ }
  return state;
}

/** Persists conversation graph overlay state into `.matrix/conversation-graph.json`. */
export function saveGraphOverlayState(workspaceDir: string, state: GraphOverlayState): void {
  const dir = join(workspaceDir, '.matrix');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'conversation-graph.json'), JSON.stringify({ groups: state.groups, nodeMeta: state.nodeMeta, nodePositions: state.nodePositions, customPhases: state.customPhases }, null, 2), 'utf8');
}

/** Enriches a React Flow graph payload with phase, group metadata, custom tags, saved coordinates, and temporary flags. */
export function enrichFlowGraph(graph: ReactFlowGraphPayload, state: GraphOverlayState, seedDemo: boolean): ReactFlowGraphPayload & { groups: ConversationGroupRecord[]; customPhases: string[] } {
  const groups = state.groups.map((g) => ({ ...g })), byId = new Map(groups.map((g) => [g.id, g]));
  const nodes = graph.nodes.map((n) => {
    const ov = resolveNodeOverlay(state, seedDemo, n.id), grp = ov.groupId ? byId.get(ov.groupId) : undefined, pos = state.nodePositions[n.id];
    return { ...n, ...(pos ? { position: { ...pos } } : {}), data: { ...n.data, phase: ov.phase, groupId: ov.groupId, groupName: grp?.name ?? null, groupColor: grp?.color ?? null, isTemporary: ov.isTemporary } };
  });
  return { ...graph, groups, customPhases: [...state.customPhases], nodes };
}

/** Synthesizes a compact `<MATRIX_COGNITIVE_HANDOFF>` digest when linking two conversation nodes. */
export function buildHandoffMarkdown(
  sourceNode: ConversationNodeRecord, _targetNode: ConversationNodeRecord,
  srcOverlay: ConversationNodeOverlay, reason: string,
  turnsRepo?: Pick<TurnsRepository, 'listNodeTranscript'>,
): string {
  const incoming = compileParentDigestBody({ sourceNode, sourcePhase: srcOverlay.phase, reason, turnsRepo });
  return mergeHandoffPackets({ incoming, mode: 'overwrite' });
}

/** Creates or updates a group cluster in `state.groups`. */
export function upsertGroupInState(state: GraphOverlayState, input: { id?: string; name: string; color?: GroupColor; description?: string }, nextId: () => string): ConversationGroupRecord {
  const name = input?.name?.trim() ?? '';
  if (!name) throw new Error('Conversation group name must be non-empty');
  const existing = input.id ? state.groups.find((g) => g.id === input.id) : undefined;
  if (existing) {
    existing.name = name;
    if (input.color) existing.color = input.color;
    if (input.description !== undefined) existing.description = input.description.trim() || undefined;
    return { ...existing };
  }
  const created: ConversationGroupRecord = {
    id: input.id?.trim() || nextId(), name, color: input.color ?? 'indigo',
    ...(input.description?.trim() ? { description: input.description.trim() } : {}), createdAt: new Date().toISOString(),
  };
  state.groups.push(created);
  return { ...created };
}

/** Deletes a group cluster from `state` and unassigns it from node overlays. */
export function deleteGroupFromState(state: GraphOverlayState, groupId: string): boolean {
  const idx = state.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return false;
  state.groups.splice(idx, 1);
  for (const meta of Object.values(state.nodeMeta)) if (meta.groupId === groupId) meta.groupId = null;
  return true;
}

/** Merges or resets sanitized node `(x, y)` coordinates in `state.nodePositions`. */
export function applyLayoutToState(state: GraphOverlayState, input: { positions: Record<string, { x: number; y: number }>; reset?: boolean }): { savedCount: number; positions: Record<string, { x: number; y: number }> } {
  if (input?.reset) { state.nodePositions = {}; return { savedCount: 0, positions: {} }; }
  const clean = sanitizeNodePositions(input?.positions);
  Object.assign(state.nodePositions, clean);
  return { savedCount: Object.keys(clean).length, positions: Object.fromEntries(Object.entries(state.nodePositions).map(([k, v]) => [k, { ...v }])) };
}

/** Removes persisted overlays and canvas positions for deleted node IDs, returning whether state changed. */
export function removeOverlayNodes(state: GraphOverlayState, nodeIds: string[]): boolean {
  let changed = false;
  for (const id of nodeIds) {
    if (id in state.nodeMeta) { delete state.nodeMeta[id]; changed = true; }
    if (id in state.nodePositions) { delete state.nodePositions[id]; changed = true; }
  }
  return changed;
}
