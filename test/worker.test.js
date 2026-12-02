'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createEnricher } = require('../lib/worker');
const { createStore } = require('../lib/store');
const { capture } = require('../lib/capture');

function setup(t, pages, { clock = { t: Date.parse('2026-12-02T12:00:00Z') } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore({ root, now: () => clock.t });
  const fetched = [];
  const safeFetch = async (url) => {
    fetched.push(url);
    const page = pages[url];
    if (!page) { const e = new Error('unreachable'); e.code = 'unreachable'; throw e; }
    return { url, status: page.status || 200, contentType: page.type || 'text/html', body: Buffer.from(page.body || '') };
  };
  const enricher = createEnricher({ store, safeFetch, now: () => clock.t, log: { error: () => {} } });
  t.after(() => enricher.stop());
  const share = (member, url) => store.change(member, (draft) => capture(draft, { url }, { now: clock.t }));
  return { store, enricher, share, fetched, clock };
}

test('a shared link gets its title, description and site, and its work is done', async (t) => {
  const { store, enricher, share } = setup(t, {
    'https://example.com/a': { body: '<head><meta property="og:title" content="A good read"><meta property="og:description" content="Worth it"><meta property="og:site_name" content="Example"></head>' },
  });
  await share('sam', 'https://example.com/a');
  enricher.scan();
  await enricher.idle();
  const item = store.read('sam').items[0];
  assert.equal(item.title, 'A good read');
  assert.equal(item.description, 'Worth it');
  assert.equal(item.site, 'Example');
  assert.equal(item.enrichment, 'done');
  assert.equal(item.work.enrich, undefined);
});

test('X posts are read through oEmbed, not the page', async (t) => {
  const post = 'https://x.com/someone/status/123';
  const endpoint = `https://publish.x.com/oembed?omit_script=1&dnt=1&url=${encodeURIComponent(post)}`;
  const { store, enricher, share, fetched } = setup(t, {
    [endpoint]: { type: 'application/json', body: JSON.stringify({ html: '<blockquote><p>Shipping today</p></blockquote>', author_name: 'Someone' }) },
  });
  await share('sam', post);
  enricher.scan();
  await enricher.idle();
  assert.deepEqual(fetched, [endpoint]);
  assert.equal(store.read('sam').items[0].title, 'Someone: Shipping today');
});

test('a page that gives nothing is retried after a minute, then an hour, then left partial', async (t) => {
  const clock = { t: Date.parse('2026-12-02T12:00:00Z') };
  const { store, enricher, share, fetched } = setup(t, {}, { clock });
  await share('sam', 'https://example.com/dead');
  const step = async (ms) => { clock.t += ms; enricher.scan(); await enricher.idle(); };
  await step(0);
  assert.equal(store.read('sam').items[0].work.enrich.attempts, 1);
  await step(30 * 1000);
  assert.equal(fetched.length, 1, 'not before the minute is up');
  await step(31 * 1000);
  assert.equal(store.read('sam').items[0].work.enrich.attempts, 2);
  await step(60 * 60 * 1000);
  const item = store.read('sam').items[0];
  assert.equal(item.enrichment, 'partial');
  assert.equal(item.work.enrich, undefined);
  assert.equal(item.title, null, 'it keeps what came with the share');
  assert.equal(fetched.length, 3);
});

test('a Locker item, or one that changed meanwhile, is left alone', async (t) => {
  const { store, enricher, share, fetched } = setup(t, { 'https://example.com/b': { body: '<title>B</title>' } });
  await share('sam', 'https://example.com/b');
  await store.change('sam', (draft) => { draft.items[0].state = 'locker'; });
  enricher.scan();
  await enricher.idle();
  assert.deepEqual(fetched, []);
  assert.equal(store.read('sam').items[0].title, null);
});

test('one fetch at a time per member, and work survives a restart', async (t) => {
  const clock = { t: Date.parse('2026-12-02T12:00:00Z') };
  const pages = { 'https://example.com/1': { body: '<title>One</title>' }, 'https://example.com/2': { body: '<title>Two</title>' } };
  const { store, share } = setup(t, pages, { clock });
  await share('sam', 'https://example.com/1');
  await share('sam', 'https://example.com/2');
  let active = 0;
  let most = 0;
  const slowFetch = async (url) => {
    active += 1; most = Math.max(most, active);
    await new Promise((r) => setTimeout(r, 20));
    active -= 1;
    return { url, status: 200, contentType: 'text/html', body: Buffer.from(pages[url].body) };
  };
  // A fresh enricher (as after a restart) finds the work on the items themselves.
  const enricher = createEnricher({ store, safeFetch: slowFetch, now: () => clock.t, log: { error: () => {} } });
  enricher.scan();
  while (store.read('sam').items.some((i) => i.work.enrich)) { await enricher.idle(); enricher.scan(); await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(most, 1);
  assert.deepEqual(store.read('sam').items.map((i) => i.title), ['One', 'Two']);
});

test('a refused address is given up at once, and a stuck fetch frees its slot', async (t) => {
  const clock = { t: Date.parse('2026-12-02T12:00:00Z') };
  const { store, enricher, share } = setup(t, {}, { clock });
  await share('sam', 'http://192.168.1.1/admin');
  // The fake fetch says "unreachable" for unknown pages; make this one a refusal.
  const refused = createEnricher({ store, safeFetch: async () => { const e = new Error('inside'); e.code = 'refused_address'; throw e; }, now: () => clock.t, log: { error: () => {} } });
  refused.scan();
  await refused.idle();
  assert.equal(store.read('sam').items[0].enrichment, 'partial');
  enricher.stop();

  await share('riley', 'https://example.com/slow');
  const stuck = createEnricher({ store, safeFetch: () => new Promise(() => {}), now: () => clock.t, watchdogMs: 50, log: { error: () => {} } });
  stuck.scan();
  await new Promise((r) => setTimeout(r, 150));
  await stuck.idle();
  assert.ok(true, 'the slot was freed: idle() returned');
});
