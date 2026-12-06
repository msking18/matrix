/**
 * @fileoverview Stdio MCP server bridge (`matrix mcp-serve`) forwarding newline-delimited
 * JSON-RPC 2.0 requests to the Matrix daemon `POST /api/v1/mcp` endpoint.
 */
import { createInterface } from 'node:readline';
import { MatrixClient } from '../../../../packages/sdk/src/index.ts';

export interface McpServeOptions {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  stdinText?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

function resolveMcpClient(args: string[], opts: McpServeOptions): MatrixClient {
  let token = '';
  let url = '';
  let lockPath = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--token' && args[i + 1]) token = args[++i]!;
    else if (a === '--url' && args[i + 1]) url = args[++i]!;
    else if (a === '--lock' && args[i + 1]) lockPath = args[++i]!;
  }
  const env = opts.env ?? process.env;
  token = token.trim() || env.MATRIX_API_TOKEN?.trim() || '';
  url = url.trim() || env.MATRIX_DAEMON_URL?.trim() || '';
  if (url && token) return new MatrixClient({ baseUrl: url, token, fetchFn: opts.fetchFn });

  const lockClient = MatrixClient.fromDaemonLock(lockPath || env.MATRIX_DAEMON_LOCK_PATH);
  return new MatrixClient({
    baseUrl: url || lockClient.baseUrl,
    token: token || lockClient.token,
    fetchFn: opts.fetchFn,
  });
}

/** Runs `matrix mcp-serve` over stdin/stdout (or injected `stdinText` for tests). */
export async function runMatrixMcpServeCommand(
  args: string[],
  opts: McpServeOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let client: MatrixClient;
  try {
    client = resolveMcpClient(args, opts);
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  }

  const outLines: string[] = [];
  const writeLine = (line: string) => {
    if (opts.stdout) opts.stdout(`${line}\n`);
    else outLines.push(line);
  };

  const processLine = async (raw: string): Promise<void> => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      parsed = JSON.parse(trimmed) as typeof parsed;
    } catch {
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }
    try {
      const resp = await client.callMatrixMcp(parsed.method ?? '', parsed.params, parsed.id ?? null);
      if (parsed.id !== undefined) writeLine(JSON.stringify(resp));
    } catch (err) {
      writeLine(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id ?? null,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  if (opts.stdinText !== undefined) {
    for (const line of opts.stdinText.split(/\r?\n/)) await processLine(line);
    return { exitCode: 0, stdout: opts.stdout ? '' : outLines.join('\n'), stderr: '' };
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) await processLine(line);
  return { exitCode: 0, stdout: '', stderr: '' };
}
