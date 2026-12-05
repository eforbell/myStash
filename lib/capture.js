'use strict';

// Capturing an item into a member's stash (docs/plan.md, "The item" and "Stashing"). capture() works on the draft
// state inside store.change(), so the item, its owed work and the idempotency key are committed together.
//
//   - A URL that is already in the stash is not added again. An active item is reshared (its heat clock
//     restarts); a Locker item is restored. A URL has at most one item.
//   - Text with exactly one URL is that URL, with the rest kept as the shared text. Other text is a note.
//   - The same Idempotency-Key twice is the same capture: the second answers like the first and changes nothing.
//
// A reshare restarts the heat clock from the heat now, never below the priority's baseline (lib/heat.js); a restore
// from the Locker restarts it at the baseline.

const crypto = require('crypto');

const { canonicalUrl, urlsInText } = require('./canonical');
const { restartFrom } = require('./heat');
const { applyRule } = require('./categories');

const PRIORITIES = new Set(['today', 'week', 'someday']);
const PRIORITY_WORDS = { 'this week': 'week', 'no rush': '', none: '', skip: '' };
const MAX_TEXT = 20000;
const MAX_URL = 4096;
const KEY = /^[A-Za-z0-9_.:-]{8,128}$/;

class CaptureError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const newId = () => crypto.randomBytes(9).toString('base64url');

function stringField(input, name) {
  const value = input[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new CaptureError('bad_input', `${name} must be text`);
  return value.trim();
}

// Checks and normalizes what a client sent: { url?, text?, priority? } → { link, text, priority }.
function normalizeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CaptureError('bad_input', 'send url, text or priority');
  const url = stringField(input, 'url');
  const text = stringField(input, 'text');
  // The words a Shortcut menu shows are accepted as well as the ids: "This week" is week, "No rush" is no priority
  // (and, from the phone, "sort it later": the item waits in To sort; docs/plan.md, "Precedence").
  const said = stringField(input, 'priority').toLowerCase().replace(/\s+/g, ' ');
  const rawPriority = Object.hasOwn(PRIORITY_WORDS, said) ? PRIORITY_WORDS[said] : said;
  if (rawPriority && !PRIORITIES.has(rawPriority)) throw new CaptureError('bad_priority', 'priority must be today, week or someday');
  if (text.length > MAX_TEXT) throw new CaptureError('too_long', `text is limited to ${MAX_TEXT} characters`);
  if (!url && !text) throw new CaptureError('empty', 'there was nothing to stash (send a link or some text)');
  let link = null;
  let rest = text;
  if (url) {
    if (url.length > MAX_URL) throw new CaptureError('too_long', `a url is limited to ${MAX_URL} characters`);
    link = canonicalUrl(url);
    if (!link) throw new CaptureError('bad_url', 'the url must be a plain http or https address');
  } else {
    // The same link more than once (an app that shares a caption plus the URL) is still that one link.
    const found = urlsInText(text);
    if (found.length > 0 && found.every((f) => f.key === found[0].key)) {
      link = found[0];
      // Only the spaces around the removed URL are tidied: line breaks elsewhere stay.
      rest = text.replace(found[0].match, ' ').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
    }
  }
  return { link, text: rest, priority: rawPriority || null };
}

function validKey(key) {
  if (key == null || key === '') return null;
  if (typeof key !== 'string' || !KEY.test(key) || key === '__proto__') throw new CaptureError('bad_key', 'Idempotency-Key must be 8-128 letters, digits or . _ : -');
  return key;
}

// The month a capture counts toward, in the household's timezone: '2026-12'.
function monthOf(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(new Date(ms));
  return `${parts.find((p) => p.type === 'year').value}-${parts.find((p) => p.type === 'month').value}`;
}

function setPriority(item, priority) {
  if (!priority) return;
  item.priority = priority;
  item.prioritySource = 'you';
}

// capture(state, input, options) → { outcome: 'added' | 'reshared' | 'restored', itemId, repeat }.
// Options: now (when this request happens: the key's age and a reshare's time), capturedAt (when the item itself
// was shared, for the backlog import; defaults to now), key, timeZone (for the monthly count), idFactory.
// Mutates state (a store draft). A repeat of a known key returns the first answer with repeat: true and must not
// be committed: the caller returns unchanged() for it.
function capture(state, input, { now = Date.now(), capturedAt = now, key = null, keyTtlMs = 0, timeZone = 'UTC', idFactory = newId } = {}) {
  const idemKey = validKey(key);
  // Own properties only: a key named like an Object.prototype member (toString, constructor) is just a key.
  const seen = idemKey && Object.hasOwn(state.idempotency, idemKey) ? state.idempotency[idemKey] : null;
  // A key with a lifetime (a server-made content key) counts only within it; a client's key, for 30 days.
  // ...and a server-made key whose item has since gone to the Locker isn't a retry: sharing it again restores it.
  const inLocker = (id) => state.items.some((item) => item.id === id && item.state === 'locker');
  const current = seen && typeof seen === 'object' && seen.itemId && !(seen.ttl && (now - seen.at >= seen.ttl || inLocker(seen.itemId)));
  if (current) return { outcome: seen.outcome, itemId: seen.itemId, repeat: true };
  const { link, text, priority } = normalizeInput(input);
  const at = new Date(now).toISOString();
  const sharedAt = new Date(capturedAt).toISOString();
  let result;

  const existing = link ? state.items.find((item) => item.canonicalUrl === link.key) : null;
  if (existing) {
    const restoring = existing.state === 'locker';
    if (restoring) {
      // The same path as the Restore button (counts, undo), loaded here to avoid a require cycle.
      require('./items').unjettison(state, existing, { now, timeZone });
      existing.version -= 1;   // bumped once below
    } else {
      existing.reshares = (existing.reshares || 0) + 1;
      Object.assign(existing, restartFrom(existing, now, priority || existing.priority || 'someday'));
    }
    if (text && !existing.sharedText) existing.sharedText = text;
    setPriority(existing, priority);
    applyRule(state, existing);   // a rule learned since it was first stashed, if nothing has sorted it yet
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
      capturedAt: sharedAt,
      heatEpoch: sharedAt,
      epochHeat: null,
      opens: 0,
      reshares: 0,
      pinned: false,
      state: 'stashed',
      work: link ? { enrich: { attempts: 0, next: at } } : {},
      version: 1,
    };
    applyRule(state, item);   // a site rule you taught by sorting an earlier link from the same site
    state.items.push(item);
    // Monthly, for the page's "This month: … new" line. A restore or reshare is not new.
    const month = monthOf(capturedAt, timeZone);
    const counts = Object.hasOwn(state.counts, month) && state.counts[month] ? state.counts[month] : (state.counts[month] = {});
    counts.added = (counts.added || 0) + 1;
    result = { outcome: 'added', itemId: item.id };
  }
  if (idemKey) {
    const entry = { at: now, outcome: result.outcome, itemId: result.itemId, ...(keyTtlMs ? { ttl: keyTtlMs } : {}) };
    Object.defineProperty(state.idempotency, idemKey, { value: entry, enumerable: true, writable: true, configurable: true });
  }
  return { ...result, repeat: false };
}

module.exports = { capture, normalizeInput, monthOf, CaptureError, PRIORITIES };
