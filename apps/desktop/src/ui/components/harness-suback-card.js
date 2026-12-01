/** @fileoverview Collapsible Control-Plane card renderer for internal sub-agent acks and `[HANDOFF_LINKED]` notices. */

const ACK_PREFIX_RE = /^\s*\[(SUBAGENT_COMPLETION_ACK|SUBAGENT_BATCH_COMPLETE)\]/;
const HANDOFF_PREFIX_RE = /^\s*\[HANDOFF_LINKED\]/;
const LEGACY_SYS_RE = /^\s*(?:Sub-agent\s+`[^`]+`\s+\([^)]+\)\s+reported\s+\*\*(?:COMPLETED|ABORTED|FAILED|CANCELLED)\*\*|All\s+\d+\s+sub-agents?\s+in\s+batch\s+`[^`]+`\s+completed)/;

const mk = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

/** Returns true if a turn's text is an internal sub-agent completion or batch-consolidation prompt. */
export function isSubAgentAckContent(text) {
  return ACK_PREFIX_RE.test(String(text || ''));
}

/** Returns true if a system turn is a `[HANDOFF_LINKED]` chronological context marker. */
export function isHandoffLinkedContent(text) {
  return HANDOFF_PREFIX_RE.test(String(text || ''));
}

/** Returns true if a legacy standalone `system` banner is immediately superseded by a sub-agent ack card. */
export function isRedundantSubAgentSystemMsg(text, nextEntry) {
  return Boolean(
    nextEntry?.role === 'user'
    && isSubAgentAckContent(nextEntry.content)
    && LEGACY_SYS_RE.test(String(text || '')),
  );
}

/** Builds a compact, collapsed-by-default Control-Plane card for a sub-agent ack or `[HANDOFF_LINKED]` notice. */
export function buildSubAgentAckCard(content, renderMarkdown) {
  const raw = String(content || '').trim();
  const isHandoff = HANDOFF_PREFIX_RE.test(raw);
  const isBatch = raw.startsWith('[SUBAGENT_BATCH_COMPLETE]');
  const firstLine = (raw.split(/\r?\n/)[0] || '').replace(ACK_PREFIX_RE, '').replace(HANDOFF_PREFIX_RE, '').trim();
  const statusMatch = firstLine.match(/\*\*(COMPLETED|ABORTED|FAILED|CANCELLED)\*\*/i);
  const status = isHandoff ? (/replaced/i.test(firstLine) ? 'OVERWRITE' : 'MERGED') : (statusMatch ? statusMatch[1].toUpperCase() : (isBatch ? 'BATCH' : 'ACK'));
  const statusCls = (status === 'COMPLETED' || status === 'MERGED') ? 'badge badge-openai'
    : (status === 'FAILED' || status === 'ABORTED' || status === 'CANCELLED') ? 'badge badge-danger'
    : 'badge badge-gold';
  const cleanSummary = firstLine.replace(/[`*]/g, '').trim() || (isHandoff ? 'Parent context linked' : (isBatch ? 'Sub-agent batch completed' : 'Sub-agent completed'));

  const det = mk('details', 'harness-suback-card');
  const sum = mk('summary', 'harness-suback-head');
  const left = mk('div', 'harness-suback-left');
  left.append(
    mk('span', 'badge badge-gemini mono', isHandoff ? 'HANDOFF' : (isBatch ? 'SUB-AGENT BATCH' : 'SUB-AGENT')),
    mk('span', `${statusCls} mono`, status),
    mk('span', 'harness-suback-summary mono', cleanSummary),
  );
  const right = mk('div', 'harness-suback-right');
  right.append(mk('span', 'muted mono', 'CONTROL PLANE'), mk('span', 'step-chevron', '▸'));
  sum.append(left, right);

  const body = mk('div', 'harness-suback-body');
  body.append(typeof renderMarkdown === 'function' ? renderMarkdown(raw) : mk('pre', 'md-pre', raw));
  det.append(sum, body);
  return det;
}
