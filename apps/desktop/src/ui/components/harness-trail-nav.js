/**
 * @fileoverview Chat trail navigation: Jump-to-Bottom button (visible only when scrolled away)
 * and a compact vertical bullet bar mapping each user turn + response tail.
 */

const mk = (tag, cls, text, props) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
};

const trunc = (s, n = 44) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};

function getTurnStatus(userTurnEl) {
  let sib = userTurnEl.nextElementSibling;
  while (sib && !sib.classList.contains('is-user')) {
    if (sib.classList.contains('is-assistant')) {
      const badge = sib.querySelector('.harness-turn-meta .badge:nth-child(3)');
      const txt = String(badge?.textContent || '').trim().toUpperCase();
      if (txt) return txt;
    }
    sib = sib.nextElementSibling;
  }
  return 'COMPLETED';
}

function bulletStatusClass(status) {
  if (status === 'STREAMING' || status === 'RUNNING') return 'is-streaming';
  if (status === 'FAILED' || status === 'ABORTED' || status === 'PAUSED_GATE') return 'is-error';
  return 'is-done';
}

function getUserSnippet(userTurnEl) {
  for (const ch of userTurnEl.children) {
    if (!ch.classList.contains('harness-turn-meta') && !ch.classList.contains('wb-chip-row')) {
      return trunc(ch.textContent || '', 48);
    }
  }
  return 'Turn';
}

/**
 * Wraps `trailEl` with a Jump-to-Bottom button and a vertical Turn Bullet Bar.
 * @param {HTMLElement} trailEl Scrollable `.harness-trail` element.
 */
export function createHarnessTrailNav(trailEl) {
  const wrap = mk('div', 'harness-trail-wrap');
  const rail = mk('nav', 'harness-bullet-rail', null, { 'aria-label': 'Conversation turn navigation' });
  const jumpBtn = mk('button', 'harness-jump-bottom is-hidden', '↓ Bottom', {
    type: 'button',
    title: 'Jump to bottom of chat',
    'aria-label': 'Jump to bottom of chat',
  });

  wrap.append(trailEl, rail, jumpBtn);

  let entries = [];
  let rafId = null;
  let lastSig = '';

  const isNearBottom = () => {
    const gap = trailEl.scrollHeight - trailEl.scrollTop - trailEl.clientHeight;
    return gap <= 36;
  };

  const updateJumpVisibility = () => {
    const hasOverflow = trailEl.scrollHeight - trailEl.clientHeight > 36;
    jumpBtn.classList.toggle('is-hidden', !hasOverflow || isNearBottom());
  };

  const updateActiveBullet = () => {
    if (!entries.length) return;
    const viewTop = trailEl.scrollTop + 28;
    let activeIdx = 0;
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].el.offsetTop <= viewTop) activeIdx = i;
    }
    if (isNearBottom()) activeIdx = entries.length - 1;
    for (let i = 0; i < entries.length; i += 1) {
      entries[i].btn.classList.toggle('is-active', i === activeIdx);
    }
  };

  const sync = () => {
    const userTurns = Array.from(trailEl.querySelectorAll('article.harness-turn.is-user'));
    if (userTurns.length === 0) {
      entries = [];
      lastSig = '';
      rail.replaceChildren();
      rail.classList.add('is-hidden');
      updateJumpVisibility();
      return;
    }
    rail.classList.remove('is-hidden');
    const infos = userTurns.map((turnEl) => ({ status: getTurnStatus(turnEl), snippet: getUserSnippet(turnEl) }));
    const sig = infos.map((i) => `${i.status}\u0000${i.snippet}`).join('\u0001');
    // Streaming fires sync() every frame; skip the DOM rebuild when nothing user-visible changed.
    if (sig === lastSig && entries.length === userTurns.length && entries.every((e, i) => e.el === userTurns[i])) {
      updateJumpVisibility();
      updateActiveBullet();
      return;
    }
    lastSig = sig;
    const frag = document.createDocumentFragment();
    entries = userTurns.map((turnEl, idx) => {
      const { status, snippet } = infos[idx];
      const label = `Turn ${idx + 1}: ${snippet}`;
      const btn = mk('button', `harness-bullet-btn ${bulletStatusClass(status)}`, null, {
        type: 'button',
        title: label,
        'aria-label': label,
      });
      const dot = mk('span', 'harness-bullet-dot');
      const tip = mk('span', 'harness-bullet-tip mono', label);
      btn.append(dot, tip);
      btn.addEventListener('click', () => {
        if (typeof turnEl.scrollIntoView === 'function') {
          turnEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          trailEl.scrollTop = turnEl.offsetTop;
        }
      });
      frag.append(btn);
      return { el: turnEl, btn };
    });
    rail.replaceChildren(frag);
    updateJumpVisibility();
    updateActiveBullet();
  };

  const scrollToBottom = (smooth = true) => {
    if (typeof trailEl.scrollTo === 'function') {
      trailEl.scrollTo({ top: trailEl.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    } else {
      trailEl.scrollTop = trailEl.scrollHeight;
    }
    updateJumpVisibility();
    updateActiveBullet();
  };

  const onScroll = () => {
    if (rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    const run = () => { rafId = null; updateJumpVisibility(); updateActiveBullet(); };
    if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(run);
    else run();
  };

  jumpBtn.addEventListener('click', () => scrollToBottom(true));
  trailEl.addEventListener('scroll', onScroll, { passive: true });
  sync();

  return {
    el: wrap,
    sync,
    isNearBottom,
    scrollToBottom,
    dispose: () => {
      trailEl.removeEventListener('scroll', onScroll);
      if (rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    },
  };
}
