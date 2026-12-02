'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { capture, normalizeInput } = require('../lib/capture');
const { createStore, unchanged } = require('../lib/store');
const { issueToken, tokenMatches, hashToken, wellFormed } = require('../lib/tokens');

const T0 = Date.parse('2026-12-02T12:00:00Z');

function fresh() {
  return { format: 1, memberId: 'sam', version: 0, items: [], idempotency: {}, pendingCancels: [], token: null, settings: {}, counts: {} };
}

let seq = 0;
const ids = () => `item${++seq}`;

test('a URL becomes a link item with its dedup key, owed enrichment and the priority given', () => {
  const s = fresh();
  const r = capture(s, { url: ' https://Example.com/a?utm_source=x ', text: 'A caption', priority: 'Week' }, { now: T0, key: 'key-0001', idFactory: ids });
  assert.equal(r.outcome, 'added');
  assert.equal(r.repeat, false);
  const item = s.items[0];
  assert.equal(item.id, r.itemId);
  assert.equal(item.kind, 'link');
  assert.equal(item.url, 'https://Example.com/a?utm_source=x');
  assert.equal(item.canonicalUrl, 'https://example.com/a');
  assert.equal(item.sharedText, 'A caption');
  assert.equal(item.priority, 'week');
  assert.equal(item.prioritySource, 'you');
  assert.equal(item.category, 'unsorted');
  assert.equal(item.state, 'stashed');
  assert.deepEqual(item.work, { enrich: { attempts: 0, next: '2026-12-02T12:00:00.000Z' } });
  assert.equal(item.heatEpoch, '2026-12-02T12:00:00.000Z');
  assert.deepEqual(s.idempotency['key-0001'], { at: T0, outcome: 'added', itemId: item.id });
  assert.equal(s.counts.added, 1);
});

test('the same URL again is a reshare, not a second item', () => {
  const s = fresh();
  capture(s, { url: 'https://example.com/a' }, { now: T0, idFactory: ids });
  const r = capture(s, { url: 'https://example.com/a?fbclid=z', priority: 'today' }, { now: T0 + 60000, idFactory: ids });
  assert.equal(r.outcome, 'reshared');
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].reshares, 1);
  assert.equal(s.items[0].priority, 'today');
  assert.equal(s.items[0].heatEpoch, '2026-12-02T12:01:00.000Z');
  assert.equal(s.items[0].version, 2);
  assert.equal(s.counts.added, 1);
});

test('the same URL as a Locker item restores it', () => {
  const s = fresh();
  capture(s, { url: 'https://example.com/a' }, { now: T0, idFactory: ids });
  Object.assign(s.items[0], { state: 'locker', jettisonedAt: 'x', how: 'overboard' });
  const r = capture(s, { url: 'https://example.com/a' }, { now: T0 + 1000, idFactory: ids });
  assert.equal(r.outcome, 'restored');
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].state, 'stashed');
  assert.equal(s.items[0].jettisonedAt, undefined);
  assert.equal(s.items[0].how, undefined);
});

test('the same key twice is one capture: the repeat answers the same and changes nothing', () => {
  const s = fresh();
  const first = capture(s, { url: 'https://example.com/a' }, { now: T0, key: 'retry-abc1', idFactory: ids });
  const before = JSON.stringify(s);
  const again = capture(s, { url: 'https://example.com/a' }, { now: T0 + 5000, key: 'retry-abc1', idFactory: ids });
  assert.deepEqual(again, { outcome: first.outcome, itemId: first.itemId, repeat: true });
  assert.equal(JSON.stringify(s), before);
  // A repeat with a different body is still the same capture: the key decides.
  assert.equal(capture(s, { text: 'something else' }, { now: T0, key: 'retry-abc1', idFactory: ids }).repeat, true);
});

test('text with exactly one URL is that URL; other text is a note', () => {
  const s = fresh();
  capture(s, { text: 'Worth a read: https://example.com/story.' }, { now: T0, idFactory: ids });
  assert.equal(s.items[0].kind, 'link');
  assert.equal(s.items[0].url, 'https://example.com/story');
  assert.equal(s.items[0].sharedText, 'Worth a read: .');
  capture(s, { text: 'Remember to call the plumber' }, { now: T0, idFactory: ids });
  assert.equal(s.items[1].kind, 'note');
  assert.equal(s.items[1].url, null);
  assert.deepEqual(s.items[1].work, {});
  capture(s, { text: 'https://example.com/a and https://example.com/b' }, { now: T0, idFactory: ids });
  assert.equal(s.items[2].kind, 'note', 'two URLs: kept as a note, nothing guessed');
});

test('notes are never deduplicated', () => {
  const s = fresh();
  capture(s, { text: 'same words' }, { now: T0, idFactory: ids });
  capture(s, { text: 'same words' }, { now: T0, idFactory: ids });
  assert.equal(s.items.length, 2);
});

test('bad input is refused with a reason', () => {
  const s = fresh();
  const cases = [
    [{}, 'empty'],
    [{ url: '  ', text: '' }, 'empty'],
    [{ url: 'ftp://example.com/x' }, 'bad_url'],
    [{ url: 'javascript:alert(1)' }, 'bad_url'],
    [{ url: 'https://example.com/', priority: 'soon' }, 'bad_priority'],
    [{ text: 'x'.repeat(20001) }, 'too_long'],
  ];
  for (const [input, code] of cases) assert.throws(() => capture(s, input, { now: T0 }), { code }, JSON.stringify(input).slice(0, 40));
  for (const key of ['short', 'has space here', 'x'.repeat(129), 42]) {
    assert.throws(() => capture(s, { text: 'note' }, { now: T0, key }), { code: 'bad_key' }, String(key));
  }
  assert.equal(s.items.length, 0);
  assert.deepEqual(normalizeInput({ text: 'hi', priority: '' }), { link: null, text: 'hi', priority: null });
});

test('captured through the store: a repeat commits nothing, and the key survives a restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-capture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore({ root, now: () => T0 });
  const first = await store.change('sam', (draft) => {
    const r = capture(draft, { url: 'https://example.com/a' }, { now: T0, key: 'retry-0001' });
    return r.repeat ? unchanged(r) : r;
  });
  assert.equal(store.read('sam').version, 1);
  const again = await createStore({ root, now: () => T0 }).change('sam', (draft) => {
    const r = capture(draft, { url: 'https://example.com/a' }, { now: T0, key: 'retry-0001' });
    return r.repeat ? unchanged(r) : r;
  });
  assert.equal(again.itemId, first.itemId);
  assert.equal(again.repeat, true);
  assert.equal(createStore({ root }).read('sam').version, 1);
});

test('a token is shown once, stored only as a hash, and replaced by a new one', () => {
  const s = fresh();
  const token = issueToken(s, { now: T0 });
  assert.ok(wellFormed(token));
  assert.equal(s.token.hash, hashToken(token));
  assert.ok(!JSON.stringify(s).includes(token), 'the token itself is never stored');
  assert.equal(tokenMatches(s, token), true);
  const next = issueToken(s, { now: T0 + 1 });
  assert.notEqual(next, token);
  assert.equal(tokenMatches(s, token), false, 'the replaced token no longer works');
  assert.equal(tokenMatches(s, next), true);
  for (const bad of ['', 'ms1_short', `${next}x`, null, 42]) assert.equal(tokenMatches(s, bad), false);
  assert.equal(tokenMatches(fresh(), next), false, 'a member with no token matches nothing');
});
