/**
 * @fileoverview Shared CLI flag parser supporting long/short flags, `--flag=value`,
 * headless agent options, session continuity flags, and subcommand positionals.
 */
import { resolve } from 'node:path';
import type { ProviderId, ThinkingLevel } from '../../../../packages/shared-types/src/index.ts';
import { SUPPORTED_PROVIDERS, isValidProviderId } from './daemon-keys.cmd.ts';

export type CliOutputFormat = 'text' | 'json' | 'stream-json';
export type CliPermissionMode = 'read-only' | 'supervised' | 'autonomous';

/** Normalized CLI invocation structure produced by {@link parseCliArgs}. */
export interface ParsedCliArgs {
  subcommand?: string; positionals: string[]; help: boolean;
  dbPath?: string; explicitDb: boolean; cwd: string; globalDir?: string;
  printPrompt?: string; outputFormat: CliOutputFormat;
  provider?: ProviderId; modelId?: string; thinkingLevel?: ThinkingLevel;
  files: string[]; dirs: string[];
  continueLatest: boolean; resumeNodeId?: string; forkNodeId?: string; quickChat: boolean;
  permissionMode?: CliPermissionMode; allowedTools: string[]; yes: boolean;
  maxSteps?: number; maxBudgetUsd?: number; noConfidenceGate: boolean; noWebSearch: boolean; showThinking: boolean;
  json: boolean; stdin: boolean; readOnly: boolean; forkable: boolean;
  source?: string; port?: number; shell?: string; trust: boolean;
}

const OUTPUT_FORMATS = new Set<CliOutputFormat>(['text', 'json', 'stream-json']);
const THINKING_LEVELS = new Set<ThinkingLevel>(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
const PERMISSION_MODES = new Set<CliPermissionMode>(['read-only', 'supervised', 'autonomous']);

function parsePositiveNum(flag: string, raw: string, integer: boolean): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new Error(`Invalid value "${raw}" for ${flag}. Expected a positive ${integer ? 'integer' : 'number'}.`);
  }
  return n;
}

/** Parses Matrix CLI arguments supporting `--flag value`, `--flag=value`, and short flags. */
export function parseCliArgs(argv: string[], defaultCwd = process.cwd()): ParsedCliArgs {
  const out: ParsedCliArgs = {
    positionals: [], help: false, explicitDb: false, cwd: resolve(defaultCwd),
    outputFormat: 'text', files: [], dirs: [], continueLatest: false, quickChat: false,
    allowedTools: [], yes: false, noConfidenceGate: false, noWebSearch: false, showThinking: false,
    json: false, stdin: false, readOnly: false, forkable: false, trust: false,
  };
  let stopFlags = false;
  const pushPos = (tok: string): void => {
    if (out.subcommand === undefined) out.subcommand = tok;
    else out.positionals.push(tok);
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (stopFlags) { pushPos(raw); continue; }
    if (raw === '--') { stopFlags = true; continue; }
    if (!raw.startsWith('-') || raw === '-') { pushPos(raw); continue; }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;
    const takeVal = (allowEmpty = false): string => {
      if (inlineVal !== undefined) {
        if (!allowEmpty && inlineVal.length === 0) throw new Error(`Missing value for ${flag}.`);
        return inlineVal;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        if (allowEmpty) return '';
        throw new Error(`Missing value for ${flag}.`);
      }
      i++;
      return next;
    };

    switch (flag) {
      case '-h': case '--help': out.help = true; break;
      case '-c': case '--continue': out.continueLatest = true; break;
      case '-y': case '--yes': out.yes = true; break;
      case '--quick-chat': case '--impromptu': out.quickChat = true; break; // DEV_COMPAT(MX-141)
      case '--no-confidence-gate': out.noConfidenceGate = true; break;
      case '--no-web-search': out.noWebSearch = true; break;
      case '--show-thinking': out.showThinking = true; break;
      case '--json': out.json = true; break;
      case '--stdin': out.stdin = true; break;
      case '--read-only': out.readOnly = true; break;
      case '--forkable': out.forkable = true; break;
      case '--trust': out.trust = true; break;
      case '--db': out.dbPath = takeVal(); out.explicitDb = true; break;
      case '--cwd': out.cwd = resolve(takeVal()); break;
      case '--global-dir': out.globalDir = resolve(takeVal()); break;
      case '-p': case '--print': case '--prompt': out.printPrompt = takeVal(true); break;
      case '-m': case '--model': out.modelId = takeVal(); break;
      case '-f': case '--file': out.files.push(takeVal()); break;
      case '-d': case '--dir': out.dirs.push(takeVal()); break;
      case '--resume': out.resumeNodeId = takeVal(); break;
      case '--fork': out.forkNodeId = takeVal(); break;
      case '--source': out.source = takeVal(); break;
      case '--shell': out.shell = takeVal(); break;
      case '--port': out.port = parsePositiveNum(flag, takeVal(), true); break;
      case '--max-steps': out.maxSteps = parsePositiveNum(flag, takeVal(), true); break;
      case '--max-budget-usd': out.maxBudgetUsd = parsePositiveNum(flag, takeVal(), false); break;
      case '--allow-tool':
        for (const t of takeVal().split(',').map((s) => s.trim()).filter(Boolean)) out.allowedTools.push(t);
        break;
      case '--output-format': {
        const v = takeVal() as CliOutputFormat;
        if (!OUTPUT_FORMATS.has(v)) throw new Error(`Invalid --output-format "${v}". Expected: text, json, stream-json.`);
        out.outputFormat = v; break;
      }
      case '--provider': {
        const v = takeVal();
        if (!isValidProviderId(v)) throw new Error(`Invalid --provider "${v}". Supported: ${SUPPORTED_PROVIDERS.join(', ')}`);
        out.provider = v; break;
      }
      case '--thinking': {
        const v = takeVal() as ThinkingLevel;
        if (!THINKING_LEVELS.has(v)) throw new Error(`Invalid --thinking "${v}". Expected: auto, off, low, medium, high, xhigh, max.`);
        out.thinkingLevel = v; break;
      }
      case '--permission-mode': case '--permissions': {
        const v = takeVal() as CliPermissionMode;
        if (!PERMISSION_MODES.has(v)) throw new Error(`Invalid ${flag} "${v}". Expected: read-only, supervised, autonomous.`);
        out.permissionMode = v; break;
      }
      case '--standalone': break;
      default: throw new Error(`Unknown flag "${flag}". Run "matrix --help" for usage.`);
    }
  }
  return out;
}
