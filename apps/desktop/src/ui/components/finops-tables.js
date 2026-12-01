/** @fileoverview FinOps breakdown table builders for Provider, Model, Project, Impromptu & Feature Epics. */

const el = (tag, cls, text, styles, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const fmtUsd = (n) => `$${Number(n || 0).toFixed(4)}`;
const isLegacyRow = (r) => (
  Number(r?.inputTokens || 0) + Number(r?.outputTokens || 0)
  + Number(r?.cachedReadTokens || 0) + Number(r?.reasoningTokens || 0) === 0
  && Number(r?.totalTokens || 0) > 0
);
const inTotal = (r) => Number(r?.inputTokens || 0) + Number(r?.cachedReadTokens || 0);
const outTotal = (r) => Number(r?.outputTokens || 0) + Number(r?.reasoningTokens || 0);
const provBadge = (p, map) => el('span', `badge ${map?.[p] || ''} mono`, p || '-');

/** Formats an Input or Output token + cost table cell, returning `'—'` for legacy backfilled rows. */
export function fmtInOutCell(tokens, subCount, subLabel, costUsd, isLegacy) {
  if (isLegacy) return '—';
  const base = `${Number(tokens || 0).toLocaleString()} (${fmtUsd(costUsd)})`;
  return Number(subCount || 0) > 0 && subLabel
    ? `${base} (${Number(subCount).toLocaleString()} ${subLabel})`
    : base;
}

/** Builds a scrollable data table card supporting string or DOM Node cell values. */
export function buildTableCard(title, badgeText, emptyText, headers, rows) {
  const [card, head] = [el('div', 'card'), el('div', 'card-header')];
  head.append(el('h3', 'card-title', title), el('span', 'badge mono', badgeText));
  card.append(head);
  if (!rows?.length) {
    card.append(el('div', 'empty-state', emptyText));
    return card;
  }
  const [tbl, thead, tbody, hr] = [el('table', 'data-table'), el('thead'), el('tbody'), el('tr')];
  for (const h of headers) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  for (const cols of rows) {
    const tr = el('tr');
    for (const val of cols) {
      if (val instanceof Node) {
        if (val.nodeName === 'TD') tr.appendChild(val);
        else { const td = el('td', 'mono'); td.appendChild(val); tr.appendChild(td); }
      } else {
        tr.appendChild(el('td', 'mono', val));
      }
    }
    tbody.appendChild(tr);
  }
  tbl.append(thead, tbody);
  const scroller = el('div', 'table-scroll');
  scroller.appendChild(tbl);
  card.appendChild(scroller);
  return card;
}

/** Builds the Usage & Spend by Provider breakdown table card. */
export function buildProviderUsageCard(providerBreakdown, providerBadgeMap) {
  const list = Array.isArray(providerBreakdown) ? providerBreakdown : [];
  return buildTableCard(
    'Usage & Spend by Provider',
    `${list.length} providers`,
    'No provider usage recorded in this window.',
    ['Provider', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Today Spend', 'Window Spend'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        provBadge(r.provider, providerBadgeMap),
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.dailySpendUsd),
        fmtUsd(r.monthlySpendUsd ?? r.totalSpendUsd),
      ];
    }),
  );
}

/** Builds the Usage & Spend by Model breakdown table card. */
export function buildModelUsageCard(modelBreakdown, providerBadgeMap, onEditRate) {
  const list = Array.isArray(modelBreakdown) ? modelBreakdown : [];
  const headers = ['Model', 'Provider', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Total Spend', ...(onEditRate ? ['Rate'] : [])];
  return buildTableCard(
    'Usage & Spend by Model',
    `${list.length} models`,
    'No model usage recorded in this window.',
    headers,
    list.map((r) => {
      const leg = isLegacyRow(r);
      const cols = [
        r.modelId || '-',
        provBadge(r.provider, providerBadgeMap),
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
      ];
      if (onEditRate) {
        const btn = el('button', 'btn btn-xs btn-ghost', 'Edit Rate', null, { type: 'button' });
        btn.addEventListener('click', () => onEditRate(r));
        cols.push(btn);
      }
      return cols;
    }),
  );
}

/** Builds the Usage & Spend by Project breakdown table card. */
export function buildProjectUsageCard(projectBreakdown) {
  const list = Array.isArray(projectBreakdown) ? projectBreakdown : [];
  return buildTableCard(
    'Usage & Spend by Project',
    `${list.length} projects`,
    'No project-attributed usage recorded in this window.',
    ['Project', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Total Spend', 'Dead-End'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        r.projectName || r.projectId || r.workspaceDir || 'Default',
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
        fmtUsd(r.deadEndUsd),
      ];
    }),
  );
}

/** Builds the Impromptu Usage by Chat & Model breakdown table card. */
export function buildImpromptuUsageCard(impromptuBreakdown, totals, providerBadgeMap) {
  const list = Array.isArray(impromptuBreakdown) ? impromptuBreakdown : [];
  const badge = `${list.length} chats · ${fmtUsd(totals?.impromptuSpendUsd)}`;
  return buildTableCard(
    'Impromptu Usage by Chat & Model',
    badge,
    'No impromptu chat usage recorded in this window.',
    ['Chat', 'Provider', 'Model', 'Turns', 'Input (Cost)', 'Output (Cost)', 'Total Tokens', 'Spend'],
    list.map((r) => {
      const leg = isLegacyRow(r);
      return [
        r.conversationTitle || r.conversationId || 'Untitled',
        provBadge(r.provider, providerBadgeMap),
        r.modelId || '-',
        Number(r.turns || 0).toLocaleString(),
        fmtInOutCell(inTotal(r), r.cachedReadTokens, 'cached', r.inputCostUsd, leg),
        fmtInOutCell(outTotal(r), r.reasoningTokens, 'rsn', r.outputCostUsd, leg),
        Number(r.totalTokens || 0).toLocaleString(),
        fmtUsd(r.totalSpendUsd),
      ];
    }),
  );
}
