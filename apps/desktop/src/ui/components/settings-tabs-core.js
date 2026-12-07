/** @fileoverview Full-View Settings tabs 1–3: Providers & Models, Agent Harness & Safety, Hardware & FinOps. */

const PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
const LOCAL_URLS = [['ollama', 'Ollama Base URL'], ['lm-studio', 'LM Studio URL'], ['llama-cpp', 'llama.cpp Server URL'], ['vllm', 'vLLM Server URL']];
const THINKING_OPTS = [['auto', 'Auto'], ['off', 'Off'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];

const el = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
  if (css) Object.assign(n.style, css);
  return n;
};
const field = (lbl, ctrl, hint) => {
  const w = el('div'); w.append(el('label', 'field-label', lbl), ctrl);
  if (hint) w.append(el('div', 'muted', hint, null, { fontSize: '10.5px', marginTop: '3px' }));
  return w;
};
const mkIn = (type, val, props, onChange) => {
  const i = el('input', `input${type === 'number' || props?.mono ? ' mono' : ''}`, null, { type, value: val ?? '', ...props });
  i.addEventListener('input', () => onChange(type === 'number' ? Number(i.value) : i.value));
  return i;
};
const mkSel = (opts, val, onChange) => {
  const s = el('select', 'select');
  for (const [v, l] of opts) s.append(el('option', null, l, { value: v }));
  s.value = val; s.addEventListener('change', () => onChange(s.value));
  return s;
};
const mkToggle = (lbl, checked, onChange) => {
  const row = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
  const cb = el('input', null, null, { type: 'checkbox', checked: Boolean(checked) });
  cb.addEventListener('change', () => onChange(cb.checked));
  row.append(el('span', null, lbl), cb);
  return row;
};
const mkModelSelect = (availableModels, cur, onSelect, includeInherit = false) => {
  const s = el('select', 'select mono');
  if (includeInherit) s.append(el('option', null, '(Use Sub-Agent Default)', { value: '' }));
  const grouped = new Map();
  for (const m of availableModels || []) {
    if (!grouped.has(m.provider)) grouped.set(m.provider, []);
    grouped.get(m.provider).push(m);
  }
  const curVal = cur?.provider && cur?.modelId ? `${cur.provider}::${cur.modelId}` : '';
  let foundCur = !curVal;
  for (const [prov, list] of grouped) {
    const grp = el('optgroup', null, null, { label: prov.toUpperCase() });
    for (const m of list) {
      const v = `${m.provider}::${m.modelId}`;
      if (v === curVal) foundCur = true;
      grp.append(el('option', null, `${m.displayName || m.modelId} (${m.modelId})`, { value: v }));
    }
    s.append(grp);
  }
  if (!foundCur && curVal) s.append(el('option', null, `${cur.provider} / ${cur.modelId} (current)`, { value: curVal }));
  s.value = curVal;
  s.addEventListener('change', () => {
    if (!s.value) { onSelect(null); return; }
    const [provider, ...rest] = s.value.split('::');
    onSelect({ provider, modelId: rest.join('::') });
  });
  return s;
};

/** Renders Tab 1: Model Orchestration, Vault summary, Role Routing, and Local Runtime URLs. */
export function renderModelsTab(host, draft, setField, ctx, vaultKeys, availableModels = []) {
  const orch = draft.orchestration || {};
  const orchCard = el('div', 'card card-glow view-stack', null, null, { minHeight: '0' });
  orchCard.append(el('h3', 'card-title', 'Model Orchestration (Parent & Sub-Agent Delegation)'));
  const orchGrid = el('div', 'form-grid');
  orchGrid.append(
    field('Orchestrator Model (Parent)', mkModelSelect(availableModels, orch.orchestrator, (v) => v && setField(['orchestration', 'orchestrator'], { ...(draft.orchestration?.orchestrator || {}), ...v }))),
    field('Orchestrator Default Thinking', mkSel(THINKING_OPTS, orch.orchestrator?.thinkingLevel || 'auto', (v) => setField(['orchestration', 'orchestrator', 'thinkingLevel'], v))),
    field('Sub-Agent Model (Default Child)', mkModelSelect(availableModels, orch.subAgent, (v) => v && setField(['orchestration', 'subAgent'], { ...(draft.orchestration?.subAgent || {}), ...v }))),
    field('Sub-Agent Default Thinking', mkSel(THINKING_OPTS, orch.subAgent?.thinkingLevel || 'auto', (v) => setField(['orchestration', 'subAgent', 'thinkingLevel'], v))),
    field('Max Sub-Agent Steps (1–20)', mkIn('number', orch.maxSubAgentSteps ?? 6, { min: '1', max: '20' }, (v) => setField(['orchestration', 'maxSubAgentSteps'], Math.max(1, Math.min(20, Number(v) || 6))))),
    field('Default Swarm Budget (Tokens)', mkIn('number', orch.defaultSwarmBudgetTokens ?? '', { min: '100', max: '10000000', placeholder: 'Unlimited (unset)' }, (v) => setField(['orchestration', 'defaultSwarmBudgetTokens'], v === '' || Number(v) <= 0 ? null : Math.max(100, Math.min(10000000, Math.round(Number(v))))))),
  );
  const ovGrid = el('div', 'form-grid');
  for (const [role, lbl] of [['planner', 'Planner Override'], ['coder', 'Coder Override'], ['reviewer', 'Reviewer Override']]) {
    ovGrid.append(field(lbl, mkModelSelect(availableModels, orch.roleOverrides?.[role], (v) => setField(['orchestration', 'roleOverrides', role], v), true)));
  }
  orchCard.append(orchGrid, el('div', 'muted', 'Optional Per-Role Overrides (falls back to Sub-Agent Default when unset):', null, { fontSize: '11px' }), ovGrid);

  const vaultCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  const vh = el('div', 'card-header', null, null, { marginBottom: '2px' });
  const openVault = el('button', 'btn btn-sm btn-primary', 'Manage Keys in Vault →', { type: 'button' });
  openVault.addEventListener('click', () => { void ctx?.switchView?.('vault'); });
  vh.append(el('h3', 'card-title', 'Sealed API Keys (Managed in Zero-Trust Vault)'), openVault);
  const byProv = new Map();
  for (const k of vaultKeys || []) byProv.set(k.provider, (byProv.get(k.provider) || 0) + (k.status === 'ACTIVE' ? 1 : 0));
  const chips = el('div', 'wb-chip-row');
  for (const p of ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras']) {
    const cnt = byProv.get(p) || 0;
    chips.append(el('span', `badge ${cnt > 0 ? 'badge-openai' : 'badge-danger'} mono`, `${p}: ${cnt > 0 ? `${cnt} active` : 'no key'}`));
  }
  vaultCard.append(vh, el('div', 'muted', 'API secrets are write-only sealed in the AES-256-GCM enclave (Ctrl+4).', null, { fontSize: '11.5px' }), chips);

  const rolesCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  rolesCard.append(el('h3', 'card-title', 'Default Role Routing'));
  const rolesGrid = el('div', 'form-grid');
  for (const role of ['planner', 'coder', 'reviewer']) {
    const cur = draft.defaultRoles?.[role] || { provider: 'gemini', modelId: 'gemini-2.5-flash' };
    rolesGrid.append(field(`${role[0].toUpperCase()}${role.slice(1)} Default Model`, mkModelSelect(availableModels, cur, (v) => v && setField(['defaultRoles', role], v))));
  }
  rolesCard.append(rolesGrid);

  const genCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  genCard.append(el('h3', 'card-title', 'Inference & Local Runtime Endpoints'));
  const gGrid = el('div', 'form-grid');
  gGrid.append(
    field('Default Temperature (0–2)', mkIn('number', draft.defaultTemperature ?? 0.2, { min: '0', max: '2', step: '0.05' }, (v) => setField(['defaultTemperature'], v))),
    field('Max Output Tokens', mkIn('number', draft.maxOutputTokens ?? 8192, { min: '256', max: '131072', step: '256' }, (v) => setField(['maxOutputTokens'], v))),
  );
  const urlGrid = el('div', 'form-grid');
  for (const [k, lbl] of LOCAL_URLS) {
    urlGrid.append(field(lbl, mkIn('url', draft.localRuntimeUrls?.[k] || '', { mono: true }, (v) => setField(['localRuntimeUrls', k], v))));
  }
  genCard.append(gGrid, mkToggle('Enable Auto-Fallback & Quota Failover Routing', draft.autoFallbackEnabled ?? true, (v) => setField(['autoFallbackEnabled'], v)), urlGrid);
  host.replaceChildren(orchCard, vaultCard, rolesCard, genCard);
}

/** Renders Tab 2: Agent Harness, Governance Gates, Sandbox & Approved Shell Prefixes. */
export function renderHarnessTab(host, draft, setField) {
  const gatesCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  gatesCard.append(el('h3', 'card-title', 'Execution Governance & Safety Gates'));
  const grid = el('div', 'form-grid');
  grid.append(
    field('Sandbox Isolation Tier', mkSel([['TIER1_KERNEL', 'TIER1_KERNEL (OS Sandbox)'], ['TIER2_CONTAINER', 'TIER2_CONTAINER (Container)']], draft.sandboxMode || 'TIER1_KERNEL', (v) => setField(['sandboxMode'], v))),
    field('Step 0 Confidence Threshold (%)', mkIn('number', draft.confidenceThresholdPct ?? 95, { min: '50', max: '100' }, (v) => setField(['confidenceThresholdPct'], v))),
    field('Max Autonomous Tool Steps', mkIn('number', draft.maxAgentSteps ?? 25, { min: '1', max: '100' }, (v) => setField(['maxAgentSteps'], v))),
    field('Global Automation (No Open Workspace)', mkSel([['impromptu', 'Run via Impromptu Conversation (Recommended)'], ['require_workspace', 'Require Open Project Workspace']], draft.globalAutomationNoWorkspaceMode || 'impromptu', (v) => setField(['globalAutomationNoWorkspaceMode'], v))),
  );
  gatesCard.append(
    grid,
    mkToggle('Mandatory Step 0 Confidence Gate', draft.confidenceGateEnabled ?? true, (v) => setField(['confidenceGateEnabled'], v)),
    mkToggle('3-Strike Anti-Loop Dead-End Guard', draft.threeStrikeEnabled ?? true, (v) => setField(['threeStrikeEnabled'], v)),
    mkToggle('Plan Rigidity Enforcement Lock', draft.planRigidityEnabled ?? true, (v) => setField(['planRigidityEnabled'], v)),
    mkToggle('Pre-Turn Workspace Checkpoint Snapshots', draft.preTurnCheckpointsEnabled ?? true, (v) => setField(['preTurnCheckpointsEnabled'], v)),
    mkToggle('Auto-Clean Worktrees on Project Removal', draft.worktreeAutoCleanup ?? false, (v) => setField(['worktreeAutoCleanup'], v)),
    mkToggle('Zero Retention Mode (Disable Extra Telemetry)', draft.zeroRetentionMode ?? false, (v) => setField(['zeroRetentionMode'], v)),
  );

  const shellCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  shellCard.append(el('h3', 'card-title', 'Auto-Approved Shell Command Prefixes (Tier-4 AST)'));
  const ta = el('textarea', 'textarea mono', null, { rows: 10, value: (draft.approvedShellPrefixes || []).join('\n'), placeholder: 'One command prefix per line (e.g. git status)' });
  ta.addEventListener('input', () => setField(['approvedShellPrefixes'], ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  const recPrefixes = ['git status', 'git diff', 'git log', 'git show', 'git branch', 'git rev-parse', 'git remote -v', 'git tag', 'git ls-files', 'gh run list', 'gh run view', 'gh pr list', 'gh pr view', 'gh pr diff', 'gh issue list', 'gh issue view', 'node --version', 'node --test', 'node --check', 'npm --version', 'npm test', 'npm run', 'pnpm --version', 'pnpm test', 'pnpm run', 'yarn --version', 'yarn test', 'tsc', 'eslint', 'prettier --check', 'vitest', 'jest', 'python --version', 'pytest', 'ruff check', 'cargo check', 'cargo test', 'go version', 'go test', 'ls', 'dir', 'pwd', 'which', 'where', 'echo', 'cat', 'head', 'tail', 'wc', 'find', 'rg', 'grep', 'tree'];
  const mergeBtn = el('button', 'btn btn-sm', '+ Merge Recommended Prefixes', { type: 'button' }, { alignSelf: 'flex-start' });
  mergeBtn.addEventListener('click', () => {
    const cur = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const merged = [...cur, ...recPrefixes.filter((p) => !cur.includes(p))];
    ta.value = merged.join('\n');
    setField(['approvedShellPrefixes'], merged);
  });
  shellCard.append(field('Allowed Prefixes (one per line)', ta, 'Commands outside this list require explicit elevation; destructive commands are always blocked.'), mergeBtn);
  host.replaceChildren(gatesCard, shellCard);
}

/** Renders Tab 3: Hardware VRAM Governor, FinOps Budget Caps, and Local Proxy. */
export function renderFinOpsTab(host, draft, setField) {
  const hwCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  hwCard.append(el('h3', 'card-title', 'Hardware & VRAM Admission Governor'));
  const hwGrid = el('div', 'form-grid');
  hwGrid.append(
    field('Max VRAM Threshold (%)', mkIn('number', draft.maxVramThresholdPct ?? 85, { min: '10', max: '100' }, (v) => setField(['maxVramThresholdPct'], v))),
    field('VRAM Overflow Action', mkSel([['QUEUE', 'QUEUE'], ['UNLOAD_IDLE', 'UNLOAD_IDLE'], ['CLOUD_FLASH', 'CLOUD_FLASH']], draft.vramOverflowAction || 'CLOUD_FLASH', (v) => setField(['vramOverflowAction'], v))),
    field('Min GPU Residency % (CPU Spill Guard)', mkIn('number', draft.minGpuResidencyPct ?? 80, { min: '20', max: '100' }, (v) => setField(['minGpuResidencyPct'], v))),
    field('Telemetry Poll Interval (ms)', mkIn('number', draft.telemetryPollIntervalMs ?? 10000, { min: '1000', max: '120000', step: '1000' }, (v) => setField(['telemetryPollIntervalMs'], v))),
  );
  hwCard.append(hwGrid);

  const finCard = el('div', 'card view-stack', null, null, { minHeight: '0' });
  finCard.append(el('h3', 'card-title', 'FinOps Global Budget Caps & Local Proxy'));
  const finGrid = el('div', 'form-grid');
  finGrid.append(
    field('Daily Spend Cap (USD)', mkIn('number', draft.dailyBudgetUsd ?? 10, { min: '0', step: '0.5' }, (v) => setField(['dailyBudgetUsd'], v))),
    field('Monthly Spend Cap (USD)', mkIn('number', draft.monthlyBudgetUsd ?? 100, { min: '0', step: '5' }, (v) => setField(['monthlyBudgetUsd'], v))),
    field('Budget Soft Warning Threshold (%)', mkIn('number', draft.budgetWarningPct ?? 80, { min: '10', max: '100' }, (v) => setField(['budgetWarningPct'], v))),
    field('Local OpenAI-Compat Proxy Port', mkIn('number', draft.localProxyPort ?? 11435, { min: '1024', max: '65535' }, (v) => setField(['localProxyPort'], v))),
  );
  finCard.append(finGrid, mkToggle('Enable Local Loopback Proxy (127.0.0.1)', draft.localProxyEnabled ?? true, (v) => setField(['localProxyEnabled'], v)));
  host.replaceChildren(hwCard, finCard);
}
