/**
 * @fileoverview Role-pinned SmartRouter with pre-dispatch quota circuit-breaker checks,
 * bidirectional DLP scrubbing hooks, and automatic 429/5xx failover down fallback chains.
 */

import type {
  AgentRole,
  DlpRedactionResult,
  LLMChatRequest,
  LLMChatResponse,
  LLMProviderAdapter,
  ProviderId,
  QuotaStatusReport,
} from '../../../shared-types/src/index.ts';
import { GatewayHttpError } from './adapters/adapter-utils.ts';
import { isAuthGatewayError } from './adapters/error-formatter.ts';

/** Target provider, model, and API key tuple in a role routing chain. */
export interface RouteTarget {
  provider: ProviderId;
  modelId: string;
  apiKeyId: string | null;
}

/** Pre-dispatch quota evaluation hook for an API key. */
export type QuotaChecker = (
  apiKeyId: string,
  target: RouteTarget,
) => Promise<QuotaStatusReport> | QuotaStatusReport;

/** Pre-dispatch DLP secret redaction hook applied to outbound message content. */
export type DlpScrubber = (
  text: string,
) => Promise<DlpRedactionResult> | DlpRedactionResult;

/** Recorded failover event when a route target is skipped or errors with 429/5xx. */
export interface FailoverEvent {
  fromTarget: RouteTarget;
  reason: string;
  statusCode?: number;
  timestamp: string;
}

/** Result returned by `SmartRouter.routeChat()`. */
export interface SmartRouterResult {
  response: LLMChatResponse;
  routeTaken: RouteTarget;
  failoverEvents: FailoverEvent[];
}

/** Configuration options for `SmartRouter`. */
export interface SmartRouterOptions {
  adapters: Partial<Record<ProviderId, LLMProviderAdapter>>;
  roleRoutes: Partial<Record<AgentRole, RouteTarget[]>>;
  defaultRoutes?: RouteTarget[];
  quotaChecker?: QuotaChecker;
  dlpScrubber?: DlpScrubber;
  onKeyAuthFailed?: (apiKeyId: string, target: RouteTarget, reason: string) => void | Promise<void>;
}

function isFailoverEligible(error: unknown): { eligible: boolean; authFailed: boolean; statusCode?: number; reason: string } {
  const authFailed = isAuthGatewayError(error);
  if (error instanceof GatewayHttpError) {
    const eligible = authFailed || error.retryable || error.statusCode === 429 || error.statusCode >= 500;
    return { eligible, authFailed, statusCode: error.statusCode, reason: error.message };
  }
  if (error instanceof Error) {
    const eligible = authFailed || /429|QUOTA_EXHAUSTED|rate.?limit/i.test(error.message);
    return { eligible, authFailed, reason: error.message };
  }
  return { eligible: authFailed, authFailed, reason: String(error) };
}

/** Role-pinned multi-provider router with automatic quota and 429/5xx failover. */
export class SmartRouter {
  private readonly adapters: Partial<Record<ProviderId, LLMProviderAdapter>>;
  private readonly roleRoutes: Partial<Record<AgentRole, RouteTarget[]>>;
  private readonly defaultRoutes: RouteTarget[];
  private readonly quotaChecker?: QuotaChecker;
  private readonly dlpScrubber?: DlpScrubber;
  private readonly onKeyAuthFailed?: SmartRouterOptions['onKeyAuthFailed'];

  /** Creates a new `SmartRouter` instance. */
  constructor(options: SmartRouterOptions) {
    this.adapters = options.adapters;
    this.roleRoutes = options.roleRoutes;
    this.defaultRoutes = options.defaultRoutes ?? [];
    this.quotaChecker = options.quotaChecker;
    this.dlpScrubber = options.dlpScrubber;
    this.onKeyAuthFailed = options.onKeyAuthFailed;
  }

  /** Resolves the ordered fallback chain for a given `AgentRole`. */
  getChainForRole(role: AgentRole): RouteTarget[] {
    const chain = this.roleRoutes[role] ?? this.defaultRoutes;
    if (chain.length === 0) {
      throw new GatewayHttpError(`No route targets configured for role "${role}"`, 500, {
        retryable: false,
      });
    }
    return chain;
  }

  /** Dispatches a chat request across the role's ordered chain with DLP, quota, and failover handling. */
  async routeChat(
    request: Omit<LLMChatRequest, 'modelId'> & { modelId?: string },
    overrideChain?: RouteTarget[],
  ): Promise<SmartRouterResult> {
    const chain = overrideChain && overrideChain.length > 0 ? overrideChain : this.getChainForRole(request.role);
    const messages = this.dlpScrubber
      ? await Promise.all(
          request.messages.map(async (msg) => {
            const scrubbed = await this.dlpScrubber!(msg.content);
            return { ...msg, content: scrubbed.sanitizedText };
          }),
        )
      : request.messages;

    const failoverEvents: FailoverEvent[] = [];

    for (const target of chain) {
      const adapter = this.adapters[target.provider];
      if (!adapter) {
        failoverEvents.push({
          fromTarget: target,
          reason: `No adapter registered for provider "${target.provider}"`,
          timestamp: new Date().toISOString(),
        });
        continue;
      }

      if (this.quotaChecker && target.apiKeyId !== null) {
        const report = await this.quotaChecker(target.apiKeyId, target);
        if (!report.allowed || report.hardLimitReached) {
          failoverEvents.push({
            fromTarget: target,
            reason: `QUOTA_EXHAUSTED: ${report.reason ?? 'Quota limit reached'}`,
            statusCode: 429,
            timestamp: new Date().toISOString(),
          });
          continue;
        }
      }

      try {
        const fullRequest: LLMChatRequest = {
          ...request,
          modelId: target.modelId,
          messages,
        };
        const response = await adapter.chat(fullRequest, target.apiKeyId);
        return { response, routeTaken: target, failoverEvents };
      } catch (error) {
        const check = isFailoverEligible(error);
        if (check.authFailed && target.apiKeyId) {
          await this.onKeyAuthFailed?.(target.apiKeyId, target, check.reason);
        }
        if (!check.eligible) {
          throw error;
        }
        failoverEvents.push({
          fromTarget: target,
          reason: check.reason,
          statusCode: check.statusCode,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const summary = failoverEvents.map((e) => `${e.fromTarget.provider}/${e.fromTarget.modelId}: ${e.reason}`).join('; ');
    throw new GatewayHttpError(`All route targets failed: ${summary}`, 503, { retryable: false });
  }
}
