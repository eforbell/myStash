'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const categories = require('../lib/categories');
const items = require('../lib/items');
const { capture } = require('../lib/capture');

const T0 = Date.parse('2026-12-05T12:00:00Z');
const fresh = () => ({ format: 1, memberId: 'sam', version: 0, items: [], idempotency: {}, pendingCancels: [], token: null, settings: {}, counts: {} });
let n = 0;
const ids = () => `item${String(++n).padStart(4, '0')}`;
const byId = (s, id) => s.items.find((i) => i.id === id);
const add = (s, url, extra = {}) => byId(s, capture(s, { url, ...extra }, { now: T0, idFactory: ids }).itemId);

test('the defaults until you change something; nothing is stored for them', () => {
  const s = fresh();
  assert.equal(categories.list(s).length, 13);
  assert.deepEqual(categories.list(s)[0], { id: 'read', name: 'Read later', description: 'Articles and essays to read in full', hidden: false });
  assert.equal(s.settings.categories, undefined);
  assert.equal(categories.exists(s, 'unsorted'), true);
  assert.equal(categories.exists(s, 'money'), true);
  assert.equal(categories.exists(s, 'nope'), false);
  assert.equal(categories.exists(s, 'toString'), false);
});

test('add, rename, reword and hide; names stay unique and one line; URLs lose their query', () => {
  const s = fresh();
  const garden = categories.add(s, { name: '  Garden\n', description: 'Plants https://example.com/a?token=secret#x and soil' }, { idFactory: () => 'c_garden' });
  assert.deepEqual(garden, { id: 'c_garden', name: 'Garden', description: 'Plants https://example.com/a and soil', hidden: false });
  assert.equal(categories.list(s).length, 14);
  assert.throws(() => categories.add(s, { name: 'garden' }), { code: 'name_taken' });
  assert.throws(() => categories.add(s, { name: 'Unsorted' }), { code: 'name_taken' });
  assert.throws(() => categories.add(s, { name: '' }), { code: 'bad_category' });
  assert.throws(() => categories.add(s, { name: 'x'.repeat(41) }), { code: 'too_long' });
  assert.throws(() => categories.add(s, { name: 7 }), { code: 'bad_category' });
  const renamed = categories.edit(s, 'money', { name: 'Finance' });
  assert.equal(renamed.name, 'Finance');
  assert.equal(renamed.description, 'Investing, markets, personal finance, taxes', 'left out, left alone');
  assert.equal(categories.edit(s, 'money', { name: 'FINANCE' }).name, 'FINANCE', 'its own name in another case is fine');
  assert.throws(() => categories.edit(s, 'money', { name: 'Garden' }), { code: 'name_taken' });
  assert.equal(categories.edit(s, 'fun', { hidden: true }).hidden, true);
  assert.throws(() => categories.edit(s, 'fun', { hidden: 'yes' }), { code: 'bad_category' });
  assert.throws(() => categories.edit(s, 'unsorted', { name: 'Misc' }), { code: 'no_category' });
  assert.throws(() => categories.edit(s, 'nope', {}), { code: 'no_category' });
});

test('at most 30 categories', () => {
  const s = fresh();
  for (let i = 0; i < 17; i += 1) categories.add(s, { name: `Extra ${i}` });
  assert.equal(categories.list(s).length, 30);
  assert.throws(() => categories.add(s, { name: 'One more' }), { code: 'too_many' });
});

test('sorting a link teaches its site; the next link and the unsorted ones from that site follow', () => {
  const s = fresh();
  const a = add(s, 'https://www.example-bank.com/rates');
  const b = add(s, 'https://example-bank.com/savings');
  const mine = add(s, 'https://example-bank.com/mine');
  items.setCategory(s, mine.id, 'learn');                 // you already sorted this one
  const other = add(s, 'https://elsewhere.example/x');
  const { item, site, alsoSorted } = items.setCategory(s, a.id, 'money', { now: T0 });
  assert.equal(site, 'example-bank.com', 'www. folded');
  assert.equal(item.categorySource, 'you');
  assert.equal(alsoSorted, 1, 'b, sorted by the older rule (learn), follows the new one');
  assert.deepEqual([b.category, b.categorySource], ['money', 'rule']);
  assert.deepEqual([mine.category, mine.categorySource], ['learn', 'you'], 'yours is never overwritten');
  assert.deepEqual([other.category, other.categorySource], ['unsorted', 'none']);
  const next = add(s, 'https://m.example-bank.com/cd');
  assert.deepEqual([next.category, next.categorySource], ['money', 'rule'], 'applied at capture');
  // Unsorted on purpose forgets the rule, and stays yours.
  const back = items.setCategory(s, next.id, 'unsorted').item;
  assert.deepEqual([back.category, back.categorySource], ['unsorted', 'you']);
  assert.equal(add(s, 'https://example-bank.com/loans').category, 'unsorted');
});

test('broad sites never learn a rule; a Substack or Medium publication can', () => {
  const s = fresh();
  for (const url of ['https://x.com/someone/status/1', 'https://m.youtube.com/watch?v=abc', 'https://old.reddit.com/r/x', 'https://medium.com/p/1', 'https://substack.com/home/post/1']) {
    const item = add(s, url);
    assert.equal(items.setCategory(s, item.id, 'fun').site, null, url);
  }
  assert.equal(s.settings.siteRules || undefined, undefined);
  assert.equal(add(s, 'https://x.com/someone/status/2').category, 'unsorted');
  const pub = add(s, 'https://someauthor.substack.com/p/one');
  assert.equal(items.setCategory(s, pub.id, 'ideas').site, 'someauthor.substack.com');
  assert.equal(add(s, 'https://someauthor.substack.com/p/two').category, 'ideas');
});

test('notes have no site; Locker items are refused; unknown categories are refused', () => {
  const s = fresh();
  const note = byId(s, capture(s, { text: 'a thought' }, { now: T0, idFactory: ids }).itemId);
  assert.deepEqual(items.setCategory(s, note.id, 'ideas').site, null);
  assert.equal(note.category, 'ideas');
  const link = add(s, 'https://example.com/a');
  assert.throws(() => items.setCategory(s, link.id, 'nope'), { code: 'bad_category' });
  assert.throws(() => items.setCategory(s, link.id, '__proto__'), { code: 'bad_category' });
  items.jettison(s, link.id, 'done', { now: T0 });
  assert.throws(() => items.setCategory(s, link.id, 'money'), { code: 'in_locker' });
});

test('a rule for a hidden category sorts nothing new', () => {
  const s = fresh();
  items.setCategory(s, add(s, 'https://example.com/a').id, 'fun');
  categories.edit(s, 'fun', { hidden: true });
  assert.equal(add(s, 'https://example.com/b').category, 'unsorted');
});

test('a reshare of an unsorted item picks up a rule learned since', () => {
  const s = fresh();
  const first = add(s, 'https://example.com/a');
  s.items.push({ ...first, id: 'shadow00', canonicalUrl: 'https://example.com/z', url: 'https://example.com/z', categorySource: 'model', category: 'fun' });
  items.setCategory(s, add(s, 'https://example.com/b').id, 'learn');
  assert.equal(first.category, 'learn', 'sorted by the rule at once');
  first.category = 'unsorted'; first.categorySource = 'none';
  capture(s, { url: 'https://example.com/a' }, { now: T0 + 1000 });
  assert.deepEqual([first.category, first.categorySource], ['learn', 'rule']);
  assert.deepEqual([byId(s, 'shadow00').category, byId(s, 'shadow00').categorySource], ['learn', 'rule'], 'a rule outranks the model');
});

test('merge moves items (the Locker too) and rules, then removes the category; into Unsorted removes it outright', () => {
  const s = fresh();
  const a = add(s, 'https://a.example/1');
  const b = add(s, 'https://b.example/1');
  items.setCategory(s, a.id, 'watch');
  items.setCategory(s, b.id, 'watch');
  items.jettison(s, b.id, 'done', { now: T0 });
  assert.deepEqual(categories.merge(s, 'watch', 'learn'), { moved: 2 });
  assert.equal(categories.exists(s, 'watch'), false);
  assert.deepEqual([a.category, b.category], ['learn', 'learn']);
  assert.equal(add(s, 'https://a.example/2').category, 'learn', 'the rule moved too');
  assert.throws(() => categories.merge(s, 'learn', 'learn'), { code: 'bad_target' });
  assert.throws(() => categories.merge(s, 'learn', 'nope'), { code: 'bad_target' });
  assert.throws(() => categories.merge(s, 'unsorted', 'learn'), { code: 'no_category' });
  assert.deepEqual(categories.merge(s, 'learn', 'unsorted'), { moved: 3 });
  assert.deepEqual([a.category, a.categorySource], ['unsorted', 'none'], 'unsorted again, free to be sorted');
  assert.equal(add(s, 'https://a.example/3').category, 'unsorted', 'its rules went with it');
});

test('review fixes: malformed saved rules and categories are skipped; Restore and reshare sort alike; URL credentials go', () => {
  const s = fresh();
  s.settings.siteRules = [null, { site: 7 }, 'x', { site: 'example.com', category: 'money' }];
  s.settings.categories = [null, { id: '__proto__', name: 'x', description: '' }, { id: 'money', name: 'Money', description: '' }];
  assert.deepEqual(categories.list(s).map((c) => c.id), ['money']);
  assert.equal(add(s, 'https://example.com/a').category, 'money', 'capture still works, using the good rule');
  categories.add(s, { name: 'Extra' });
  assert.equal(s.settings.categories.length, 2, 'the first edit writes back only the good ones');

  const t = fresh();
  const away = add(t, 'https://example.org/away');
  items.jettison(t, away.id, 'overboard', { now: T0 });
  items.setCategory(t, add(t, 'https://example.org/b').id, 'learn');
  items.restore(t, away.id, { now: T0 + 1000 });
  assert.deepEqual([away.category, away.categorySource], ['learn', 'rule'], 'Restore sorts it like a reshare would');

  assert.equal(categories.add(fresh(), { name: 'Help', description: 'see https://user:pw@example.com/a?b=c' }).description, 'see https://example.com/a');
  assert.throws(() => categories.add(s, { name: 'extra' }), /called "Extra"/, 'the clash names the existing category');
});

test('review fixes: re-choosing teaches nothing; app shares and shorteners are broad; counts only what moved; host forms agree', () => {
  const s = fresh();
  const a = add(s, 'https://ex.example/a');
  const b = add(s, 'https://ex.example/b');
  const d = add(s, 'https://ex.example/d');
  items.setCategory(s, a.id, 'read');
  items.setCategory(s, b.id, 'money');
  assert.equal(d.category, 'money');
  assert.deepEqual(items.setCategory(s, a.id, 'read'), { item: a, site: null, alsoSorted: 0 });
  assert.equal(d.category, 'money', 'the newer rule stands');

  for (const host of ['open.substack.com', 'link.medium.com', 'tinyurl.com', 'amzn.to', 'share.google']) assert.equal(categories.isBroad(host), true, host);
  assert.equal(categories.isBroad('someone.substack.com'), false);

  const t = fresh();
  const m = add(t, 'https://shop.example/m');
  m.category = 'shopping'; m.categorySource = 'model';
  add(t, 'https://shop.example/n');
  assert.equal(items.setCategory(t, add(t, 'https://shop.example/o').id, 'shopping').alsoSorted, 1, 'only n moved; m was already there');
  assert.equal(m.categorySource, 'rule');

  const site = (url) => categories.siteOf({ kind: 'link', url });
  assert.equal(site('https://www.m.example.com/a'), 'example.com');
  assert.equal(site('https://m.example.com/a'), 'example.com');
  assert.equal(site('https://www.example/a'), null);
  assert.equal(site('https://192.0.2.7/a'), '192.0.2.7');
});
