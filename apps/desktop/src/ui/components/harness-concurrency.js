/**
 * @fileoverview Streaming Queue/Steer concurrency controls and pasted-image normalization
 * helper extracted to keep `harness-composer.js` strictly under 200 lines.
 */

const EXT_FROM_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' };

/** Normalizes unnamed clipboard image blobs to timestamped filenames. */
export function normalizePastedFile(file, idx) {
  if (file.name && !/^image\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name)) return file;
  const name = `screenshot-${Date.now().toString(36)}${idx ? `-${idx}` : ''}.${EXT_FROM_MIME[file.type] || 'png'}`;
  return typeof File === 'function' ? new File([file], name, { type: file.type || 'image/png' }) : Object.assign(file, { name });
}

/**
 * Builds the Queue / Steer concurrency mode `<select>` and follow-up submit button
 * displayed while a chat turn is actively streaming.
 */
export function buildStreamingConcurrencyControls({ mk, onFollowupSubmit }) {
  const modeSel = mk('select', 'composer-concurrency-sel mono', null, {
    'aria-label': 'Streaming follow-up mode',
    title: 'Choose whether follow-up prompts Queue after or Steer the active turn',
  });
  for (const [val, label] of [['queue', 'Queue ⏳'], ['steer', 'Steer ↳']]) {
    modeSel.appendChild(mk('option', null, label, { value: val }));
  }
  modeSel.value = 'queue';

  const followupBtn = mk('button', 'btn btn-sm btn-primary composer-followup-btn', 'Queue ⏳', {
    type: 'button',
    hidden: true,
    title: 'Send follow-up while current turn is streaming',
  });
  const syncLabel = () => {
    followupBtn.textContent = modeSel.value === 'steer' ? 'Steer ↳' : 'Queue ⏳';
  };
  modeSel.addEventListener('change', syncLabel);
  followupBtn.addEventListener('click', () => { void onFollowupSubmit?.(modeSel.value); });

  return {
    modeSel,
    followupBtn,
    getMode: () => modeSel.value || 'queue',
    sync(streaming, hasContent) {
      modeSel.hidden = !streaming;
      followupBtn.hidden = !streaming;
      followupBtn.disabled = !hasContent;
      syncLabel();
    },
  };
}
