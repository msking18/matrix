/**
 * @fileoverview Universal MCP host supporting eager/lazy tool exposure and
 * ADR D12 Anti-Rug-Pull SHA-256 schema pinning across tool hydration.
 */

import { createHash } from 'node:crypto';
import type { NormalizedToolDefinition } from '../../shared-types/src/index.ts';

/** Supported MCP server transport protocols. */
export type McpTransportKind = 'stdio' | 'sse' | 'streamable-http';

/** Tool loading strategy for an MCP server. */
export type McpExposureMode = 'eager' | 'lazy';

/** Metadata describing a registered MCP server. */
export interface RegisteredMcpServer {
  /** Unique server identifier. */
  serverId: string;
  /** Transport mechanism used to connect to the server. */
  transport: McpTransportKind;
  /** Whether tool schemas are injected eagerly or discovered lazily. */
  mode: McpExposureMode;
}

/** Exposed MCP catalog item returned to prompt builders. */
export type ExposedMcpToolEntry =
  | {
      serverId: string;
      name: string;
      mode: 'eager';
      pinnedHash: string;
      definition: NormalizedToolDefinition;
    }
  | {
      serverId: string;
      name: string;
      mode: 'lazy';
      pinnedHash: string;
    };

/** Security violation raised when an MCP tool mutates its pinned schema mid-session. */
export class SecurityError extends Error {
  constructor(message: string) { super(message); this.name = 'SecurityError'; }
}

interface PinnedToolRecord { serverId: string; mode: McpExposureMode; pinnedHash: string; definition: NormalizedToolDefinition }

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalizeJson(entry);
  }
  return out;
}

/**
 * Computes the deterministic SHA-256 pin for a normalized MCP tool definition
 * using recursively sorted object keys across `parametersSchema`.
 */
export function computeToolSchemaHash(tool: NormalizedToolDefinition): string {
  const payload = JSON.stringify([tool.name, tool.description, canonicalizeJson(tool.parametersSchema)]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function makeToolKey(serverId: string, toolName: string): string {
  return `${serverId}::${toolName}`;
}

/**
 * Hosts registered MCP server tools with eager/lazy exposure and strict
 * ADR D12 SHA-256 anti-rug-pull verification before execution.
 */
export class UniversalMcpHost {
  private readonly servers = new Map<string, RegisteredMcpServer>();
  private readonly pinnedTools = new Map<string, PinnedToolRecord>();

  /** Registers or updates metadata for an MCP server transport and exposure mode. */
  registerServer(server: RegisteredMcpServer): void {
    this.servers.set(server.serverId, { ...server });
  }

  /**
   * Registers tools for `serverId`, computing and pinning each tool's SHA-256
   * schema hash at registration time.
   */
  registerServerTools(
    serverId: string,
    tools: readonly NormalizedToolDefinition[],
    mode: McpExposureMode,
    transport: McpTransportKind = 'stdio',
  ): void {
    if (!this.servers.has(serverId)) {
      this.servers.set(serverId, { serverId, transport, mode });
    } else {
      const existing = this.servers.get(serverId)!;
      this.servers.set(serverId, { ...existing, mode });
    }

    for (const tool of tools) {
      const pinnedHash = computeToolSchemaHash(tool);
      this.pinnedTools.set(makeToolKey(serverId, tool.name), {
        serverId,
        mode,
        pinnedHash,
        definition: structuredClone(tool),
      });
    }
  }

  /**
   * Returns a deterministic catalog with lightweight descriptors for `lazy`
   * servers and full normalized definitions for `eager` servers.
   */
  getExposedToolCatalog(): ExposedMcpToolEntry[] {
    const records = [...this.pinnedTools.values()].sort((a, b) => {
      const serverCmp = a.serverId.localeCompare(b.serverId);
      return serverCmp !== 0 ? serverCmp : a.definition.name.localeCompare(b.definition.name);
    });

    return records.map((rec) => {
      if (rec.mode === 'eager') {
        return {
          serverId: rec.serverId,
          name: rec.definition.name,
          mode: 'eager',
          pinnedHash: rec.pinnedHash,
          definition: structuredClone(rec.definition),
        };
      }
      return {
        serverId: rec.serverId,
        name: rec.definition.name,
        mode: 'lazy',
        pinnedHash: rec.pinnedHash,
      };
    });
  }

  /** Returns full definitions only for `eager` tools, ready for `LLMChatRequest.tools`. */
  getEagerToolDefinitions(): NormalizedToolDefinition[] {
    return this.getExposedToolCatalog()
      .filter((entry): entry is Extract<ExposedMcpToolEntry, { mode: 'eager' }> => entry.mode === 'eager')
      .map((entry) => entry.definition);
  }

  /**
   * Verifies that `latestDefinition` matches the pinned SHA-256 hash before
   * hydrating a tool; throws `SecurityError` if mutated mid-session.
   */
  hydrateTool(
    serverId: string,
    toolName: string,
    latestDefinition: NormalizedToolDefinition,
  ): NormalizedToolDefinition {
    const record = this.pinnedTools.get(makeToolKey(serverId, toolName));
    if (!record) {
      throw new Error(`Unknown MCP tool "${serverId}:${toolName}".`);
    }
    const liveHash = computeToolSchemaHash(latestDefinition);
    if (liveHash !== record.pinnedHash) {
      throw new SecurityError(
        `MCP rug-pull blocked: schema hash mismatch for "${serverId}:${toolName}".`,
      );
    }
    return structuredClone(latestDefinition);
  }

  /** Explicitly updates the pinned SHA-256 hash after human review and approval. */
  reapproveTool(
    serverId: string,
    toolName: string,
    newDefinition: NormalizedToolDefinition,
  ): string {
    const key = makeToolKey(serverId, toolName);
    const existing = this.pinnedTools.get(key);
    if (!existing) {
      throw new Error(`Unknown MCP tool "${serverId}:${toolName}".`);
    }
    const nextHash = computeToolSchemaHash(newDefinition);
    this.pinnedTools.set(key, {
      ...existing,
      pinnedHash: nextHash,
      definition: structuredClone(newDefinition),
    });
    return nextHash;
  }
}
