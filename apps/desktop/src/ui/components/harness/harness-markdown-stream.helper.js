/** @fileoverview Incremental streaming Markdown renderer caching closed top-level blocks. */
import { h } from '../core/dom.js';

function splitClosedMarkdownPrefix(raw) {
  let fence = null, lastSplit = 0, i = 0;
  const len = raw.length;
  while (i < len) {
    const nl = raw.indexOf('\n', i);
    const lineEnd = nl === -1 ? len : nl;
    const line = raw.slice(i, lineEnd).trimStart();
    const fm = line.match(/^(`{3,}|~{3,})/);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = null;
    } else if (!fence && line.length === 0 && nl !== -1 && i > lastSplit) {
      const prev = raw.slice(lastSplit, i);
      if (prev.trim().length > 0 && !/^[|]/.test(raw.slice(nl + 1).trimStart())) {
        lastSplit = nl + 1;
      }
    }
    if (nl === -1) break;
    i = nl + 1;
  }
  return { prefix: raw.slice(0, lastSplit), tail: raw.slice(lastSplit) };
}

/**
 * Creates an incremental Markdown renderer inside `mdHost` that only re-parses
 * the trailing active block on streaming deltas.
 */
export function createIncrementalMarkdownRenderer(mdHost, renderFn) {
  let committedPrefix = '';
  let activeBlockNode = null;

  const reset = () => {
    committedPrefix = '';
    activeBlockNode = null;
  };

  const render = (raw) => {
    if (!raw) {
      reset();
      mdHost.replaceChildren(h('span'));
      return;
    }
    if (!raw.startsWith(committedPrefix)) {
      reset();
      mdHost.replaceChildren();
    }
    const { prefix, tail } = splitClosedMarkdownPrefix(raw);
    if (prefix.length > committedPrefix.length) {
      const newlyClosed = prefix.slice(committedPrefix.length);
      committedPrefix = prefix;
      const rendered = renderFn(newlyClosed);
      if (activeBlockNode && activeBlockNode.parentNode === mdHost) activeBlockNode.remove();
      activeBlockNode = null;
      if (rendered) mdHost.append(rendered);
    }
    const nextTail = tail ? renderFn(tail) : null;
    if (activeBlockNode && activeBlockNode.parentNode === mdHost) {
      if (nextTail) {
        activeBlockNode.replaceWith(nextTail);
        activeBlockNode = nextTail;
      } else {
        activeBlockNode.remove();
        activeBlockNode = null;
      }
    } else if (nextTail) {
      activeBlockNode = nextTail;
      mdHost.append(nextTail);
    }
  };

  return { render, reset, getCommittedLength: () => committedPrefix.length };
}
