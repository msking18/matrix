/** @fileoverview Settings tabs 1-3: Models & Providers, Agent & Safety, Hardware & Budget. */
import { h } from '../core/dom.js';
import { mxButton, mxProviderChip, mxSwitch } from '../core/mx-primitives.js';
import { applyThinkingOptions, getSupportedThinkingLevels } from '../llm/thinking-levels.helper.js';
import { renderBrowserSafetyCard, renderSandboxStatusCard } from './settings-browser-safety.helper.js';

const PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
const LOCAL_URLS = [['ollama', 'Ollama Base URL'], ['lm-studio', 'LM Studio URL'], ['llama-cpp', 'llama.cpp Server URL'], ['vllm', 'vLLM Server URL']];
const REC_PREFIXES = ['git status', 'git diff', 'git log', 'git show', 'git branch', 'git rev-parse', 'git remote -v', 'git tag', 'git ls-files', 'gh run list', 'gh run view', 'gh pr list', 'gh pr view', 'gh pr diff', 'gh issue list', 'gh issue view', 'node --version', 'node --test', 'node --check', 'npm --version', 'npm test', 'npm run', 'pnpm --version', 'pnpm test', 'pnpm run', 'yarn --version', 'yarn test', 'tsc', 'eslint', 'prettier --check', 'vitest', 'jest', 'python --version', 'pytest', 'ruff check', 'cargo check', 'cargo test', 'go version', 'go test', 'ls', 'dir', 'pwd', 'which', 'where', 'echo', 'cat', 'head', 'tail', 'wc', 'find', 'rg', 'grep', 'tree'];

function mkField(lbl, ctrl, hint, path, fieldCtx) {
  const showOv = fieldCtx?.getScope?.() === 'project' && Array.isArray(path);
  const isOv = showOv ? fieldCtx.isOverridden(path) : false;
  const labelRow = h('div', { className: 'mx-field-label-row' },
    h('label', { className: 'mx-field-label' }, lbl),
    showOv ? h('span', { className: 'mx-inline-actions' },
      h('span', { className: 'mx-override-tag', dataset: { overridden: String(isOv) } }, isOv ? 'overridden' : 'inherited'),
      isOv ? h('button', { className: 'mx-field-reset-btn', type: 'button', textContent: 'Reset', onClick: () => { void fieldCtx.resetField(path); } }) : null,
    ) : null,
  );
  return h('div', { className: 'mx-field' }, labelRow, ctrl, hint ? h('div', { className: 'mx-field-hint' }, hint) : null);
}

function mkIn(type, val, props, onChange) {
  const inp = h('input', {
    className: `mx-input${type === 'number' || props?.mono ? ' mx-mono mx-tabular' : ''}`,
    type,
    value: val ?? '',
    ...props,
    onInput: () => onChange(type === 'number' ? Number(inp.value) : inp.value),
  });
  return inp;
}

function mkSel(opts, val, onChange, title) {
  const sel = h('select', { className: 'mx-select', title, onChange: () => onChange(sel.value) }, opts.map(([v, l]) => h('option', { value: v }, l)));
  sel.value = val;
  return sel;
}

function mkModelSelect(availableModels, cur, onSelect, includeInherit = false) {
  const grouped = new Map();
  for (const m of availableModels || []) {
    if (!grouped.has(m.provider)) grouped.set(m.provider, []);
    grouped.get(m.provider).push(m);
  }
  const curVal = cur?.provider && cur?.modelId ? `${cur.provider}::${cur.modelId}` : '';
  let foundCur = !curVal;
  const children = [];
  if (includeInherit) children.push(h('option', { value: '' }, '(Use Sub-Agent Default)'));
  for (const [prov, list] of grouped) {
    const grp = h('optgroup', { label: prov.toUpperCase() });
    for (const m of list) {
      const v = `${m.provider}::${m.modelId}`;
      if (v === curVal) foundCur = true;
      grp.append(h('option', { value: v }, `${m.displayName || m.modelId} (${m.modelId})`));
    }
    children.push(grp);
  }
  if (!foundCur && curVal) children.push(h('option', { value: curVal }, `${cur.provider} / ${cur.modelId} (current)`));
  const sel = h('select', {
    className: 'mx-select mx-mono',
    onChange: () => {
      if (!sel.value) { onSelect(null); return; }
      const [provider, ...rest] = sel.value.split('::');
      onSelect({ provider, modelId: rest.join('::') });
    },
  }, children);
  sel.value = curVal;
  return sel;
}

/** Renders Tab 1: Model Orchestration, Vault summary, Role Routing, and Local Runtime URLs. */
export function renderModelsTab(host, draft, setField, ctx, vaultKeys, availableModels = [], fieldCtx = null) {
  const orch = draft.orchestration || {};
  const findAvail = (cfg) => availableModels.find((m) => m.provider === cfg?.provider && m.modelId === cfg?.modelId);
  const mkRoleThinking = (roleKey, cfg) => {
    const info = findAvail(cfg);
    const supports = info ? info.supportsThinking !== false : true;
    const opts = getSupportedThinkingLevels(cfg?.provider, cfg?.modelId, supports);
    const sel = mkSel(opts, cfg?.thinkingLevel || 'auto', (v) => setField(['orchestration', roleKey, 'thinkingLevel'], v));
    applyThinkingOptions(sel, opts, cfg?.thinkingLevel || 'auto', !supports);
    return sel;
  };
  const plannerThinkSel = mkRoleThinking('orchestrator', orch.orchestrator);
  const subAgentThinkSel = mkRoleThinking('subAgent', orch.subAgent);
  const syncRoleThink = (sel, roleKey, modelCfg) => {
    const info = findAvail(modelCfg);
    const supports = info ? info.supportsThinking !== false : true;
    const opts = getSupportedThinkingLevels(modelCfg?.provider, modelCfg?.modelId, supports);
    const clamped = applyThinkingOptions(sel, opts, sel.value || 'auto', !supports);
    setField(['orchestration', roleKey, 'thinkingLevel'], clamped);
  };
  const orchCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Model Orchestration (Planner & Executor)'),
    h('div', { className: 'mx-small' }, '2-tier routing: the active chat model acts as Executor (and default Sub-Agent). Toggle "Orchestrate" in chat to run the Planner before execution.'),
    h('div', { className: 'mx-form-grid' },
      mkField('Planner Model (Orchestrator)', mkModelSelect(availableModels, orch.orchestrator, (v) => { if (!v) return; setField(['orchestration', 'orchestrator'], { ...(draft.orchestration?.orchestrator || {}), ...v }); syncRoleThink(plannerThinkSel, 'orchestrator', v); }), 'Runs a planning pass before the Executor when Orchestrate is enabled.', ['orchestration', 'orchestrator'], fieldCtx),
      mkField('Planner Default Thinking', plannerThinkSel, null, ['orchestration', 'orchestrator', 'thinkingLevel'], fieldCtx),
      mkField('Sub-Agent Model Override (Optional)', mkModelSelect(availableModels, orch.subAgent, (v) => { if (!v) return; setField(['orchestration', 'subAgent'], { ...(draft.orchestration?.subAgent || {}), ...v }); syncRoleThink(subAgentThinkSel, 'subAgent', v); }), 'Optional cheaper/faster model for delegated sub-agents; falls back to Executor when unset.', ['orchestration', 'subAgent'], fieldCtx),
      mkField('Sub-Agent Default Thinking', subAgentThinkSel, null, ['orchestration', 'subAgent', 'thinkingLevel'], fieldCtx),
      mkField('Default Swarm Budget (Tokens)', mkIn('number', orch.defaultSwarmBudgetTokens ?? '', { min: '100', max: '10000000', placeholder: 'Unlimited (unset)', title: 'Total token ceiling shared across all parallel workers in a swarm run' }, (v) => setField(['orchestration', 'defaultSwarmBudgetTokens'], v === '' || Number(v) <= 0 ? null : Math.max(100, Math.min(10000000, Math.round(Number(v)))), { debounce: true })), null, ['orchestration', 'defaultSwarmBudgetTokens'], fieldCtx),
    ),
    h('div', { className: 'mx-small' }, 'Optional Per-Role Overrides (falls back to Sub-Agent Default when unset):'),
    h('div', { className: 'mx-form-grid' },
      ['planner', 'coder', 'reviewer'].map((role) =>
        mkField(`${role[0].toUpperCase()}${role.slice(1)} Override`, mkModelSelect(availableModels, orch.roleOverrides?.[role], (v) => setField(['orchestration', 'roleOverrides', role], v), true), null, ['orchestration', 'roleOverrides', role], fieldCtx),
      ),
    ),
  );

  const byProv = new Map();
  for (const k of vaultKeys || []) byProv.set(k.provider, (byProv.get(k.provider) || 0) + (k.status === 'ACTIVE' ? 1 : 0));
  const vaultCard = h('section', { className: 'mx-settings-card' },
    h('div', { className: 'mx-settings-card-head' },
      h('h3', { className: 'mx-sec-title' }, 'Sealed API Keys (Zero-Trust Vault)'),
      mxButton({ label: 'Manage Keys', variant: 'primary', size: 'sm', onClick: () => { void ctx?.openVaultTab?.('vault'); } }),
    ),
    h('div', { className: 'mx-small' }, 'API secrets are write-only sealed in the AES-256-GCM enclave (Ctrl+7).'),
    h('div', { className: 'mx-scope-chips' },
      PROVIDERS.slice(0, 10).map((p) => {
        const cnt = byProv.get(p) || 0;
        return h('span', { className: 'mx-inline-actions' },
          mxProviderChip(p, { showGateway: false, modelLabel: `${p}: ${cnt > 0 ? `${cnt} active` : 'none'}` }),
        );
      }),
    ),
  );

  const rolesCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Default Role Routing'),
    h('div', { className: 'mx-form-grid' },
      ['planner', 'coder', 'reviewer'].map((role) => {
        const cur = draft.defaultRoles?.[role] || { provider: 'gemini', modelId: 'gemini-2.5-flash' };
        return mkField(`${role[0].toUpperCase()}${role.slice(1)} Default Model`, mkModelSelect(availableModels, cur, (v) => v && setField(['defaultRoles', role], v)), null, ['defaultRoles', role], fieldCtx);
      }),
    ),
  );

  const customCapField = mkField('Global Max Context Cap (Tokens)', mkIn('number', draft.contextWindowCapTokens ?? 200000, { min: '16000', max: '2000000', step: '8000' }, (v) => setField(['contextWindowCapTokens'], Math.max(16000, Math.min(2000000, Math.round(Number(v) || 200000))), { debounce: true })), 'Ceiling across all models (16,000–2,000,000). Models with smaller windows use their own max.', ['contextWindowCapTokens'], fieldCtx);
  customCapField.hidden = (draft.contextWindowCapMode || 'auto') !== 'custom';

  const maxRetriesField = mkField('Max Model API Retries (0-10)', mkIn('number', draft.apiMaxRetries ?? 2, { min: '0', max: '10', step: '1' }, (v) => setField(['apiMaxRetries'], Math.max(0, Math.min(10, Math.round(Number(v) || 0))), { debounce: true })), 'Applies exponential backoff before failing a turn on transient provider errors.', ['apiMaxRetries'], fieldCtx);
  maxRetriesField.hidden = (draft.apiRetryEnabled ?? true) === false;

  const inferenceCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Inference & Native Tools'),
    h('div', { className: 'mx-form-grid' },
      mkField('Default Temperature (0-2)', mkIn('number', draft.defaultTemperature ?? 0.2, { min: '0', max: '2', step: '0.05', title: 'Lower values (0.0–0.3) give more deterministic coding output; higher values increase creativity' }, (v) => setField(['defaultTemperature'], v, { debounce: true })), null, ['defaultTemperature'], fieldCtx),
      mkField('Max Output Tokens', mkIn('number', (draft.maxOutputTokens ?? 0) > 0 ? draft.maxOutputTokens : '', { min: '0', max: '131072', step: '256', placeholder: 'Auto (model default)' }, (v) => setField(['maxOutputTokens'], v === '' || Number(v) <= 0 ? 0 : Math.max(256, Math.min(131072, Math.round(Number(v)))), { debounce: true })), 'Leave blank or 0 for Auto (uses model native output limit without capping).', ['maxOutputTokens'], fieldCtx),
      mkField('Agent Thinking Style', mkSel([['concise', 'Concise (Recommended)'], ['verbose', 'Verbose (Deep Reasoning)']], draft.thinkingVerbosity || 'concise', (v) => setField(['thinkingVerbosity'], v)), 'Concise keeps reasoning brief and action-oriented to save output tokens; Verbose encourages detailed step-by-step analysis.', ['thinkingVerbosity'], fieldCtx),
    ),
    mxSwitch({ label: 'Enable Provider-Native Web Search (Gemini / Anthropic / OpenAI Responses / OpenRouter paid)', checked: draft.nativeWebSearchEnabled ?? false, onChange: (v) => setField(['nativeWebSearchEnabled'], v) }),
  );

  const compactPctInit = Math.max(50, Math.min(95, Math.round(Number(draft.autoCompactTriggerPct ?? 78))));
  const compactValEl = h('span', { className: 'mx-range-val mx-mono mx-tabular' }, `${compactPctInit}%`);
  const compactSlider = h('input', {
    className: 'mx-range', type: 'range', min: '50', max: '95', step: '1', value: String(compactPctInit),
    onInput: () => {
      const next = Math.max(50, Math.min(95, Math.round(Number(compactSlider.value) || 78)));
      compactValEl.textContent = `${next}%`;
      setField(['autoCompactTriggerPct'], next, { debounce: true });
    },
  });

  const contextCacheCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Context Window & Prompt Caching'),
    h('div', { className: 'mx-form-grid' },
      mkField('Context Window Cap', mkSel([['auto', 'Auto Sweet Spot (200k / Pricing Cliff)'], ['full', 'Full Model Window (No Cap)'], ['custom', 'Global Max Token Cap']], draft.contextWindowCapMode || 'auto', (v) => { customCapField.hidden = v !== 'custom'; setField(['contextWindowCapMode'], v); }), 'Controls whether large-context models (>256k) auto-cap at a sweet spot, use their full window, or obey a global max.', ['contextWindowCapMode'], fieldCtx),
      customCapField,
      mkField('Auto-Compaction Threshold (%)', h('div', { className: 'mx-range-row' }, compactSlider, compactValEl), 'Triggers Epoch Compaction when estimated input reaches this percentage of the effective budget (50%–95%).', ['autoCompactTriggerPct'], fieldCtx),
      mkField('Cold-Resume Mode', mkSel([['compact', 'Compact (Default)'], ['ask', 'Ask Before Sending'], ['full', 'Full History']], draft.coldResumeMode || 'compact', (v) => setField(['coldResumeMode'], v)), 'Controls how long chats resume after cache expiry or model switches. Short chats always send full history.', ['coldResumeMode'], fieldCtx),
      mkField('Anthropic & OpenRouter Cache TTL', mkSel([['5m', '5 minutes (Standard · 1.25× write)'], ['1h', '1 hour (Extended · 2× write)']], draft.anthropicCacheTtl || '5m', (v) => setField(['anthropicCacheTtl'], v)), 'Applies to Anthropic direct and Anthropic models via OpenRouter. Cache reads remain 0.1× input price.', ['anthropicCacheTtl'], fieldCtx),
      mkField('OpenAI Cache Retention', mkSel([['in_memory', 'In-Memory (Standard · 5–10m)'], ['24h', '24 hours (Extended · GPT-4.1 / GPT-5)']], draft.openaiCacheRetention || 'in_memory', (v) => setField(['openaiCacheRetention'], v)), 'Keeps KV tensors cached up to 24h on supported GPT-4.1 / GPT-5 models at no extra write fee.', ['openaiCacheRetention'], fieldCtx),
    ),
  );

  const reliabilityCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Reliability, Retries & Failover'),
    mxSwitch({ label: 'Auto-Retry Transient Model API Errors (429 / 5xx / Network)', checked: draft.apiRetryEnabled ?? true, onChange: (v) => { maxRetriesField.hidden = !v; setField(['apiRetryEnabled'], v); } }),
    h('div', { className: 'mx-form-grid' }, maxRetriesField),
    mxSwitch({ label: 'Enable Auto-Fallback & Quota Failover Routing', checked: draft.autoFallbackEnabled ?? true, onChange: (v) => setField(['autoFallbackEnabled'], v) }),
  );

  const localCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Local Runtime Endpoints'),
    h('div', { className: 'mx-form-grid' },
      LOCAL_URLS.map(([k, lbl]) => mkField(lbl, mkIn('url', draft.localRuntimeUrls?.[k] || '', { mono: true }, (v) => setField(['localRuntimeUrls', k], v, { debounce: true })), null, ['localRuntimeUrls', k], fieldCtx)),
    ),
  );

  host.replaceChildren(orchCard, vaultCard, rolesCard, inferenceCard, contextCacheCard, reliabilityCard, localCard);
}

/** Renders Tab 2: Agent Harness, Governance Gates, Sandbox & Approved Shell Prefixes. */
export function renderHarnessTab(host, draft, setField, fieldCtx = null, ctx = null) {
  const gatesCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Execution Governance & Safety Gates'),
    h('div', { className: 'mx-form-grid' },
      mkField('Sandbox Isolation Tier', mkSel([['TIER1_KERNEL', 'TIER1_KERNEL (OS Sandbox)'], ['TIER2_CONTAINER', 'TIER2_CONTAINER (Container)']], draft.sandboxMode || 'TIER1_KERNEL', (v) => setField(['sandboxMode'], v), 'Tier 1 runs in a workspace-scoped OS sandbox; Tier 2 isolates shell execution inside a Docker/Podman container'), null, ['sandboxMode'], fieldCtx),
      mkField('Max Autonomous Tool Steps (0-500)', mkIn('number', draft.maxAgentSteps ?? 50, { min: '0', max: '500' }, (v) => setField(['maxAgentSteps'], v, { debounce: true })), '0 = unlimited (up to 1000 safety cap); default 50.', ['maxAgentSteps'], fieldCtx),
      mkField('Max Sub-Agent Steps (1-250)', mkIn('number', draft.orchestration?.maxSubAgentSteps ?? 50, { min: '1', max: '250' }, (v) => setField(['orchestration', 'maxSubAgentSteps'], Math.max(1, Math.min(250, Number(v) || 50)), { debounce: true })), 'Per-sub-agent LLM step cap; default 50.', ['orchestration', 'maxSubAgentSteps'], fieldCtx),
      mkField('Global Automation (No Open Workspace)', mkSel([['quick_chat', 'Run via Quick Chat (Recommended)'], ['require_workspace', 'Require Open Project Workspace']], draft.globalAutomationNoWorkspaceMode || 'quick_chat', (v) => setField(['globalAutomationNoWorkspaceMode'], v), 'Controls how scheduled or webhook automations run when no project workspace is currently open'), null, ['globalAutomationNoWorkspaceMode'], fieldCtx),
    ),
    mxSwitch({ label: 'Pre-Turn Workspace Checkpoint Snapshots', checked: draft.preTurnCheckpointsEnabled ?? true, onChange: (v) => setField(['preTurnCheckpointsEnabled'], v) }),
    mxSwitch({ label: 'Auto-Clean Worktrees on Project Removal', checked: draft.worktreeAutoCleanup ?? false, onChange: (v) => setField(['worktreeAutoCleanup'], v) }),
    mxSwitch({ label: 'Zero Retention Mode (OpenRouter ZDR & Deny Data Collection)', checked: draft.zeroRetentionMode ?? false, onChange: (v) => setField(['zeroRetentionMode'], v) }),
  );

  const cleanupBtn = mxButton({
    label: 'Clean Up Checkpoints Now',
    iconName: 'trash',
    size: 'sm',
    onClick: async () => {
      if (!ctx?.invokeIpc) return;
      cleanupBtn.disabled = true;
      try {
        const res = await ctx.invokeIpc('checkpoints:cleanup', { scope: 'all' });
        const freedKb = ((res?.reclaimedBytes ?? 0) / 1024).toFixed(1);
        ctx?.showToast?.(`Cleaned ${res?.removedCheckpoints ?? 0} checkpoint(s) & ${res?.removedObjects ?? 0} blob(s) (${freedKb} KB freed) across ${res?.scannedWorkspaces ?? 0} project(s).`);
      } catch (err) {
        ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        cleanupBtn.disabled = false;
      }
    },
  });

  const checkpointCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Checkpoint Storage & Retention'),
    h('div', { className: 'mx-form-grid' },
      mkField('Checkpoint Retention Limit (per project)', mkIn('number', draft.checkpointRetentionCount ?? 50, { min: '0', max: '1000' }, (v) => setField(['checkpointRetentionCount'], v, { debounce: true })), 'Max recent checkpoints kept per workspace (older ones and orphaned blobs are pruned).', ['checkpointRetentionCount'], fieldCtx),
      mkField('Boot Checkpoint Cleanup', mkSel([['auto', 'Auto on Boot (Recommended)'], ['manual', 'Manual Only']], draft.checkpointCleanupMode || 'auto', (v) => setField(['checkpointCleanupMode'], v)), 'Controls whether cross-project checkpoint pruning runs automatically on startup.', ['checkpointCleanupMode'], fieldCtx),
    ),
    h('div', { className: 'mx-inline-actions' }, cleanupBtn),
  );

  const ta = h('textarea', {
    className: 'mx-textarea mx-mono',
    rows: 10,
    value: (draft.approvedShellPrefixes || []).join('\n'),
    placeholder: 'One command prefix per line (e.g. git status)',
    onInput: () => setField(['approvedShellPrefixes'], ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), { debounce: true }),
  });
  const mergeBtn = mxButton({
    label: 'Merge Recommended Prefixes', iconName: 'add', size: 'sm',
    onClick: () => {
      const cur = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const merged = [...cur, ...REC_PREFIXES.filter((p) => !cur.includes(p))];
      ta.value = merged.join('\n'); setField(['approvedShellPrefixes'], merged);
    },
  });

  const shellCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Auto-Approved Shell Command Prefixes (Tier-4 AST)'),
    mkField('Allowed Prefixes (one per line)', ta, 'Commands outside this list require explicit elevation; destructive commands are always blocked.', ['approvedShellPrefixes'], fieldCtx),
    h('div', { className: 'mx-inline-actions' }, mergeBtn),
  );
  host.replaceChildren(renderSandboxStatusCard(fieldCtx?.getSandboxStatus?.(), draft, setField, fieldCtx), gatesCard, renderBrowserSafetyCard(draft, setField, fieldCtx), checkpointCard, shellCard);
}

/** Renders Tab 3: Hardware VRAM Governor, FinOps Budget Caps, and Local Proxy. */
export function renderFinOpsTab(host, draft, setField, fieldCtx = null) {
  const hwCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Hardware & VRAM Admission Governor'),
    h('div', { className: 'mx-form-grid' },
      mkField('Max VRAM Threshold (%)', mkIn('number', draft.maxVramThresholdPct ?? 85, { min: '10', max: '100' }, (v) => setField(['maxVramThresholdPct'], v, { debounce: true })), null, ['maxVramThresholdPct'], fieldCtx),
      mkField('VRAM Overflow Action', mkSel([['QUEUE', 'QUEUE'], ['UNLOAD_IDLE', 'UNLOAD_IDLE'], ['CLOUD_FLASH', 'CLOUD_FLASH']], draft.vramOverflowAction || 'CLOUD_FLASH', (v) => setField(['vramOverflowAction'], v)), null, ['vramOverflowAction'], fieldCtx),
      mkField('Min GPU Residency % (CPU Spill Guard)', mkIn('number', draft.minGpuResidencyPct ?? 80, { min: '20', max: '100' }, (v) => setField(['minGpuResidencyPct'], v, { debounce: true })), null, ['minGpuResidencyPct'], fieldCtx),
      mkField('Telemetry Poll Interval (ms)', mkIn('number', draft.telemetryPollIntervalMs ?? 10000, { min: '1000', max: '120000', step: '1000' }, (v) => setField(['telemetryPollIntervalMs'], v, { debounce: true })), null, ['telemetryPollIntervalMs'], fieldCtx),
    ),
  );

  const finCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'FinOps Global Budget Caps'),
    h('div', { className: 'mx-form-grid' },
      mkField('Daily Spend Cap (USD)', mkIn('number', draft.dailyBudgetUsd ?? 10, { min: '0', step: '0.5' }, (v) => setField(['dailyBudgetUsd'], v, { debounce: true })), null, ['dailyBudgetUsd'], fieldCtx),
      mkField('Monthly Spend Cap (USD)', mkIn('number', draft.monthlyBudgetUsd ?? 100, { min: '0', step: '5' }, (v) => setField(['monthlyBudgetUsd'], v, { debounce: true })), null, ['monthlyBudgetUsd'], fieldCtx),
      mkField('Budget Soft Warning Threshold (%)', mkIn('number', draft.budgetWarningPct ?? 80, { min: '10', max: '100' }, (v) => setField(['budgetWarningPct'], v, { debounce: true })), null, ['budgetWarningPct'], fieldCtx),
    ),
  );

  const proxyCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Local Loopback Proxy'),
    mxSwitch({ label: 'Enable Local Loopback Proxy (127.0.0.1)', checked: draft.localProxyEnabled ?? true, onChange: (v) => setField(['localProxyEnabled'], v) }),
    h('div', { className: 'mx-form-grid' },
      mkField('Local OpenAI-Compat Proxy Port', mkIn('number', draft.localProxyPort ?? 11435, { min: '1024', max: '65535' }, (v) => setField(['localProxyPort'], v, { debounce: true })), null, ['localProxyPort'], fieldCtx),
    ),
  );

  host.replaceChildren(hwCard, finCard, proxyCard);
}
