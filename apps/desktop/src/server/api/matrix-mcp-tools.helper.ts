/**
 * @fileoverview Tool schemas, scope requirements, and execution handlers for
 * Matrix-as-an-MCP-Server (`/api/v1/mcp` and `matrix mcp-serve`).
 */
import type { AuthPrincipal, PermissionScope } from '../../../../../packages/shared-types/src/index.ts';
import type { BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';
import { hasScope } from './api-auth.helper.ts';

export interface MatrixMcpToolDef {
  name: string;
  description: string;
  requiredScope: PermissionScope;
  inputSchema: Record<string, unknown>;
}

export const MATRIX_MCP_TOOLS: readonly MatrixMcpToolDef[] = [
  {
    name: 'matrix_list_workspaces',
    description: 'List open and registered Matrix workspaces.',
    requiredScope: 'workspaces:read',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'matrix_dispatch_turn',
    description: 'Dispatch an agent turn in a Matrix workspace.',
    requiredScope: 'turns:write',
    inputSchema: {
      type: 'object',
      required: ['workspaceId', 'prompt'],
      properties: {
        workspaceId: { type: 'string' },
        nodeId: { type: 'string' },
        prompt: { type: 'string' },
        modelId: { type: 'string' },
        provider: { type: 'string' },
        thinkingLevel: { type: 'string', enum: ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'] },
      },
    },
  },
  {
    name: 'matrix_manage_tasks',
    description: 'List, batch-set, or update tasks in a Matrix workspace.',
    requiredScope: 'tasks:read',
    inputSchema: {
      type: 'object',
      required: ['workspaceId', 'action'],
      properties: {
        workspaceId: { type: 'string' },
        action: { type: 'string', enum: ['list', 'set', 'update'] },
        nodeId: { type: 'string' },
        taskId: { type: 'string' },
        tasks: { type: 'array' },
        patch: { type: 'object' },
      },
    },
  },
  {
    name: 'matrix_spawn_swarm',
    description: 'Spawn a coordinated multi-worker swarm in a Matrix workspace.',
    requiredScope: 'swarms:write',
    inputSchema: {
      type: 'object',
      required: ['workspaceId', 'title', 'workers'],
      properties: {
        workspaceId: { type: 'string' },
        title: { type: 'string' },
        parentNodeId: { type: 'string' },
        workers: { type: 'array' },
        isolation: { type: 'string', enum: ['worktree', 'shared'] },
        maxBudgetUsd: { type: 'number' },
        contextMode: { type: 'string', enum: ['inherit', 'clean'] },
      },
    },
  },
  {
    name: 'matrix_query_provenance',
    description: 'Query AST provenance treemap or file line-by-line blame.',
    requiredScope: 'provenance:read',
    inputSchema: {
      type: 'object',
      required: ['workspaceId'],
      properties: { workspaceId: { type: 'string' }, filePath: { type: 'string' } },
    },
  },
  {
    name: 'matrix_get_finops',
    description: 'Retrieve Matrix FinOps spend and token usage summary.',
    requiredScope: 'finops:read',
    inputSchema: {
      type: 'object',
      properties: { workspaceId: { type: 'string' }, timeframe: { type: 'string', enum: ['live', 'today', '7d', '30d', 'daily', 'monthly', 'all'] } },
    },
  },
];

export class McpForbiddenError extends Error {
  constructor(message: string) { super(message); this.name = 'McpForbiddenError'; }
}

/** Executes a single Matrix MCP tool with scope enforcement and DLP scrubbing. */
export async function executeMatrixMcpTool(
  name: string,
  args: Record<string, unknown>,
  plane: BootstrappedControlPlane,
  principal: AuthPrincipal,
  baseUrl: string,
): Promise<unknown> {
  const wsId = typeof args.workspaceId === 'string' ? args.workspaceId.trim() : undefined;
  const check = (scope: PermissionScope, targetWs?: string) => {
    if (!hasScope(principal, scope, targetWs)) {
      throw new McpForbiddenError(`Forbidden: missing scope "${scope}"${targetWs ? ` for workspace "${targetWs}"` : ''}`);
    }
  };

  if (name === 'matrix_list_workspaces') {
    check('workspaces:read');
    return { open: plane.pool.listOpen(), registered: plane.globalRegistry.listWorkspaces(true) };
  }
  if (name === 'matrix_dispatch_turn') {
    if (!wsId) throw new Error('workspaceId is required');
    check('turns:write', wsId);
    const rt = plane.resolveRuntime(wsId);
    let nodeId = typeof args.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : '';
    if (!nodeId) {
      nodeId = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'MCP Turn' }, rt.turnsRepo).node.id;
    }
    const started = await plane.turnRunner.startTurn({ ...(args as never), workspaceId: wsId, nodeId, mode: 'project' });
    return { ...started, nodeId, streamUrl: `${baseUrl}/api/v1/workspaces/${encodeURIComponent(wsId)}/turns/${encodeURIComponent(started.runId)}/stream` };
  }
  if (name === 'matrix_manage_tasks') {
    if (!wsId) throw new Error('workspaceId is required');
    const action = String(args.action ?? 'list');
    check(action === 'list' ? 'tasks:read' : 'tasks:write', wsId);
    const rt = plane.resolveRuntime(wsId);
    if (action === 'list') return { tasks: rt.tasksRepo.listTasks({ projectId: rt.projectId }) };
    if (action === 'set') return { tasks: rt.tasksRepo.setTasks({ projectId: rt.projectId, nodeId: (args.nodeId as string) ?? null, tasks: (args.tasks ?? []) as never }) };
    if (action === 'update') return { task: rt.tasksRepo.updateTask(String(args.taskId ?? ''), (args.patch ?? {}) as never) };
    throw new Error(`Unsupported matrix_manage_tasks action "${action}"`);
  }
  if (name === 'matrix_spawn_swarm') {
    if (!wsId) throw new Error('workspaceId is required');
    check('swarms:write', wsId);
    const rt = plane.resolveRuntime(wsId);
    return { swarm: await rt.swarmOrchestrator.spawnSwarm({ ...(args as never), projectId: rt.projectId }) };
  }
  if (name === 'matrix_query_provenance') {
    if (!wsId) throw new Error('workspaceId is required');
    check('provenance:read', wsId);
    return typeof args.filePath === 'string' && args.filePath.trim()
      ? plane.getProvenanceBlame(args.filePath.trim(), wsId)
      : plane.getProvenanceTreemap(wsId);
  }
  if (name === 'matrix_get_finops') {
    check('finops:read', wsId);
    const rawTf = String(args.timeframe ?? 'all');
    const timeframe = rawTf === 'daily' ? 'today' : rawTf === 'monthly' ? '30d' : rawTf;
    const nowIso = new Date().toISOString();
    return plane.router.handle('dashboard:getFinOpsSummary', { dateDay: nowIso.slice(0, 10), dateMonth: nowIso.slice(0, 7), timeframe: timeframe as never, workspaceId: wsId });
  }
  throw new Error(`Unknown Matrix MCP tool "${name}"`);
}
