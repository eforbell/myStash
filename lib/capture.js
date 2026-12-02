'use strict';

// Capturing an item into a member's stash (docs/plan.md, "The item" and "Stashing"). capture() works on the draft
// state inside store.change(), so the item, its owed work and the idempotency key are committed together.
//
//   - A URL that is already in the stash is not added again. An active item is reshared (its heat clock
//     restarts); a Locker item is restored. A URL has at most one item.
//   - Text with exactly one URL is that URL, with the rest kept as the shared text. Other text is a note.
//   - The same Idempotency-Key twice is the same capture: the second answers like the first and changes nothing.
//
// Until the heat slice, a reshare or restore restarts the clock at the priority's baseline (epochHeat null).

const crypto = require('crypto');

const { canonicalUrl, urlsInText } = require('./canonical');

const PRIORITIES = new Set(['today', 'week', 'someday']);
const MAX_TEXT = 20000;
const KEY = /^[A-Za-z0-9_.:-]{8,128}$/;

class CaptureError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const newId = () => crypto.randomBytes(9).toString('base64url');

// Checks and normalizes what a client sent: { url?, text?, priority? } → { url?, text, priority }.
function normalizeInput(input = {}) {
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const rawPriority = typeof input.priority === 'string' ? input.priority.trim().toLowerCase() : '';
  if (rawPriority && !PRIORITIES.has(rawPriority)) throw new CaptureError('bad_priority', 'priority must be today, week or someday');
  if (text.length > MAX_TEXT) throw new CaptureError('too_long', `text is limited to ${MAX_TEXT} characters`);
  if (!url && !text) throw new CaptureError('empty', 'nothing to stash: send a url or some text');
  let link = null;
  let rest = text;
  if (url) {
    link = canonicalUrl(url);
    if (!link) throw new CaptureError('bad_url', 'the url must be a plain http or https address');
  } else {
    const found = urlsInText(text);
    if (found.length === 1) {
      link = found[0];
      rest = text.replace(found[0].match, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  return { link, text: rest, priority: rawPriority || null };
}

function validKey(key) {
  if (key == null || key === '') return null;
  if (typeof key !== 'string' || !KEY.test(key)) throw new CaptureError('bad_key', 'Idempotency-Key must be 8-128 letters, digits or . _ : -');
  return key;
}

function restartClock(item, at) {
  item.heatEpoch = at;
  item.epochHeat = null;
}

function setPriority(item, priority) {
  if (!priority) return;
  item.priority = priority;
  item.prioritySource = 'you';
}

// capture(state, input, { now, key }) → { outcome: 'added' | 'reshared' | 'restored', itemId, repeat }.
// Mutates state (a store draft). A repeat of a known key returns the first answer with repeat: true and must not
// be committed: the caller returns unchanged() for it.
function capture(state, input, { now = Date.now(), key = null, idFactory = newId } = {}) {
  const idemKey = validKey(key);
  if (idemKey && state.idempotency[idemKey]) {
    const first = state.idempotency[idemKey];
    return { outcome: first.outcome, itemId: first.itemId, repeat: true };
  }
  const { link, text, priority } = normalizeInput(input);
  const at = new Date(now).toISOString();
  let result;

  const existing = link ? state.items.find((item) => item.canonicalUrl === link.key) : null;
  if (existing) {
    const restoring = existing.state === 'locker';
    if (restoring) {
      existing.state = 'stashed';
      delete existing.jettisonedAt;
      delete existing.how;
    } else {
      existing.reshares = (existing.reshares || 0) + 1;
      existing.lastResharedAt = at;
    }
    if (text && !existing.sharedText) existing.sharedText = text;
    setPriority(existing, priority);
    restartClock(existing, at);
    existing.version = (existing.version || 0) + 1;
    result = { outcome: restoring ? 'restored' : 'reshared', itemId: existing.id };
  } else {
    const item = {
      id: idFactory(),
      kind: link ? 'link' : 'note',
      url: link ? link.url : null,
      canonicalUrl: link ? link.key : null,
      sharedText: text || null,
      title: null,
      category: 'unsorted',
      categorySource: 'none',
      priority: priority,
      prioritySource: priority ? 'you' : 'none',
      capturedAt: at,
      heatEpoch: at,
      epochHeat: null,
      opens: 0,
      reshares: 0,
      pinned: false,
      state: 'stashed',
      work: link ? { enrich: { attempts: 0, next: at } } : {},
      version: 1,
    };
    state.items.push(item);
    state.counts.added = (state.counts.added || 0) + 1;
    result = { outcome: 'added', itemId: item.id };
  }
  if (idemKey) state.idempotency[idemKey] = { at: now, outcome: result.outcome, itemId: result.itemId };
  return { ...result, repeat: false };
}

module.exports = { capture, normalizeInput, CaptureError, PRIORITIES };
