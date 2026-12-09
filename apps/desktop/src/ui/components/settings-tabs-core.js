/** @fileoverview Settings tabs 1-3: Models & Providers, Agent & Safety, Hardware & Budget. */
import { h } from './dom.js';
import { mxButton, mxProviderChip, mxSwitch } from './mx-primitives.js';

const PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
const LOCAL_URLS = [['ollama', 'Ollama Base URL'], ['lm-studio', 'LM Studio URL'], ['llama-cpp', 'llama.cpp Server URL'], ['vllm', 'vLLM Server URL']];
const THINKING_OPTS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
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

function mkSel(opts, val, onChange) {
  const sel = h('select', {
    className: 'mx-select',
    onChange: () => onChange(sel.value),
  }, opts.map(([v, l]) => h('option', { value: v }, l)));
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
  const orchCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Model Orchestration (Parent & Sub-Agent Delegation)'),
    h('div', { className: 'mx-form-grid' },
      mkField('Orchestrator Model (Parent)', mkModelSelect(availableModels, orch.orchestrator, (v) => v && setField(['orchestration', 'orchestrator'], { ...(draft.orchestration?.orchestrator || {}), ...v })), null, ['orchestration', 'orchestrator'], fieldCtx),
      mkField('Orchestrator Default Thinking', mkSel(THINKING_OPTS, orch.orchestrator?.thinkingLevel || 'auto', (v) => setField(['orchestration', 'orchestrator', 'thinkingLevel'], v)), null, ['orchestration', 'orchestrator', 'thinkingLevel'], fieldCtx),
      mkField('Sub-Agent Model (Default Child)', mkModelSelect(availableModels, orch.subAgent, (v) => v && setField(['orchestration', 'subAgent'], { ...(draft.orchestration?.subAgent || {}), ...v })), null, ['orchestration', 'subAgent'], fieldCtx),
      mkField('Sub-Agent Default Thinking', mkSel(THINKING_OPTS, orch.subAgent?.thinkingLevel || 'auto', (v) => setField(['orchestration', 'subAgent', 'thinkingLevel'], v)), null, ['orchestration', 'subAgent', 'thinkingLevel'], fieldCtx),
      mkField('Max Sub-Agent Steps (1-20)', mkIn('number', orch.maxSubAgentSteps ?? 6, { min: '1', max: '20' }, (v) => setField(['orchestration', 'maxSubAgentSteps'], Math.max(1, Math.min(20, Number(v) || 6)), { debounce: true })), null, ['orchestration', 'maxSubAgentSteps'], fieldCtx),
      mkField('Default Swarm Budget (Tokens)', mkIn('number', orch.defaultSwarmBudgetTokens ?? '', { min: '100', max: '10000000', placeholder: 'Unlimited (unset)' }, (v) => setField(['orchestration', 'defaultSwarmBudgetTokens'], v === '' || Number(v) <= 0 ? null : Math.max(100, Math.min(10000000, Math.round(Number(v)))), { debounce: true })), null, ['orchestration', 'defaultSwarmBudgetTokens'], fieldCtx),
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

  const genCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Inference & Local Runtime Endpoints'),
    h('div', { className: 'mx-form-grid' },
      mkField('Default Temperature (0-2)', mkIn('number', draft.defaultTemperature ?? 0.2, { min: '0', max: '2', step: '0.05' }, (v) => setField(['defaultTemperature'], v, { debounce: true })), null, ['defaultTemperature'], fieldCtx),
      mkField('Max Output Tokens', mkIn('number', draft.maxOutputTokens ?? 8192, { min: '256', max: '131072', step: '256' }, (v) => setField(['maxOutputTokens'], v, { debounce: true })), null, ['maxOutputTokens'], fieldCtx),
    ),
    mxSwitch({ label: 'Enable Auto-Fallback & Quota Failover Routing', checked: draft.autoFallbackEnabled ?? true, onChange: (v) => setField(['autoFallbackEnabled'], v) }),
    h('div', { className: 'mx-form-grid' },
      LOCAL_URLS.map(([k, lbl]) => mkField(lbl, mkIn('url', draft.localRuntimeUrls?.[k] || '', { mono: true }, (v) => setField(['localRuntimeUrls', k], v, { debounce: true })), null, ['localRuntimeUrls', k], fieldCtx)),
    ),
  );

  host.replaceChildren(orchCard, vaultCard, rolesCard, genCard);
}

/** Renders Tab 2: Agent Harness, Governance Gates, Sandbox & Approved Shell Prefixes. */
export function renderHarnessTab(host, draft, setField, fieldCtx = null) {
  const gatesCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Execution Governance & Safety Gates'),
    h('div', { className: 'mx-form-grid' },
      mkField('Sandbox Isolation Tier', mkSel([['TIER1_KERNEL', 'TIER1_KERNEL (OS Sandbox)'], ['TIER2_CONTAINER', 'TIER2_CONTAINER (Container)']], draft.sandboxMode || 'TIER1_KERNEL', (v) => setField(['sandboxMode'], v)), null, ['sandboxMode'], fieldCtx),
      mkField('Max Autonomous Tool Steps', mkIn('number', draft.maxAgentSteps ?? 25, { min: '1', max: '100' }, (v) => setField(['maxAgentSteps'], v, { debounce: true })), null, ['maxAgentSteps'], fieldCtx),
      mkField('Global Automation (No Open Workspace)', mkSel([['impromptu', 'Run via Impromptu Conversation (Recommended)'], ['require_workspace', 'Require Open Project Workspace']], draft.globalAutomationNoWorkspaceMode || 'impromptu', (v) => setField(['globalAutomationNoWorkspaceMode'], v)), null, ['globalAutomationNoWorkspaceMode'], fieldCtx),
    ),
    mxSwitch({ label: 'Clarify Before Editing (Ambiguous Requests)', checked: draft.confidenceGateEnabled ?? true, onChange: (v) => setField(['confidenceGateEnabled'], v) }),
    mxSwitch({ label: 'Pre-Turn Workspace Checkpoint Snapshots', checked: draft.preTurnCheckpointsEnabled ?? true, onChange: (v) => setField(['preTurnCheckpointsEnabled'], v) }),
    mxSwitch({ label: 'Auto-Clean Worktrees on Project Removal', checked: draft.worktreeAutoCleanup ?? false, onChange: (v) => setField(['worktreeAutoCleanup'], v) }),
    mxSwitch({ label: 'Zero Retention Mode (Disable Extra Telemetry)', checked: draft.zeroRetentionMode ?? false, onChange: (v) => setField(['zeroRetentionMode'], v) }),
  );

  const ta = h('textarea', {
    className: 'mx-textarea mx-mono',
    rows: 10,
    value: (draft.approvedShellPrefixes || []).join('\n'),
    placeholder: 'One command prefix per line (e.g. git status)',
    onInput: () => setField(['approvedShellPrefixes'], ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), { debounce: true }),
  });
  const mergeBtn = mxButton({
    label: 'Merge Recommended Prefixes',
    iconName: 'add',
    size: 'sm',
    onClick: () => {
      const cur = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const merged = [...cur, ...REC_PREFIXES.filter((p) => !cur.includes(p))];
      ta.value = merged.join('\n');
      setField(['approvedShellPrefixes'], merged);
    },
  });

  const shellCard = h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Auto-Approved Shell Command Prefixes (Tier-4 AST)'),
    mkField('Allowed Prefixes (one per line)', ta, 'Commands outside this list require explicit elevation; destructive commands are always blocked.', ['approvedShellPrefixes'], fieldCtx),
    h('div', { className: 'mx-inline-actions' }, mergeBtn),
  );
  host.replaceChildren(gatesCard, shellCard);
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
    h('h3', { className: 'mx-sec-title' }, 'FinOps Global Budget Caps & Local Proxy'),
    h('div', { className: 'mx-form-grid' },
      mkField('Daily Spend Cap (USD)', mkIn('number', draft.dailyBudgetUsd ?? 10, { min: '0', step: '0.5' }, (v) => setField(['dailyBudgetUsd'], v, { debounce: true })), null, ['dailyBudgetUsd'], fieldCtx),
      mkField('Monthly Spend Cap (USD)', mkIn('number', draft.monthlyBudgetUsd ?? 100, { min: '0', step: '5' }, (v) => setField(['monthlyBudgetUsd'], v, { debounce: true })), null, ['monthlyBudgetUsd'], fieldCtx),
      mkField('Budget Soft Warning Threshold (%)', mkIn('number', draft.budgetWarningPct ?? 80, { min: '10', max: '100' }, (v) => setField(['budgetWarningPct'], v, { debounce: true })), null, ['budgetWarningPct'], fieldCtx),
      mkField('Local OpenAI-Compat Proxy Port', mkIn('number', draft.localProxyPort ?? 11435, { min: '1024', max: '65535' }, (v) => setField(['localProxyPort'], v, { debounce: true })), null, ['localProxyPort'], fieldCtx),
    ),
    mxSwitch({ label: 'Enable Local Loopback Proxy (127.0.0.1)', checked: draft.localProxyEnabled ?? true, onChange: (v) => setField(['localProxyEnabled'], v) }),
  );

  host.replaceChildren(hwCard, finCard);
}
