'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createApp, RATE } = require('../server');
const { createStore } = require('../lib/store');
const { createSuiteIdentity } = require('../lib/suite-identity');

const ORIGIN = 'https://stash.example-tailnet.ts.net';
const TAILNET = { SOVEREIGN_AUTH_MODE: 'tailnet', SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/my-stash/app.sock', SOVEREIGN_HOMEBASE_UID: '998', APP_PUBLIC_URL: `${ORIGIN}/stash/` };
const SAM = { userId: 'u-sam', memberId: 'm_sam', login: 'sam@example.com', name: 'Sam', role: 'parent' };
const RILEY = { userId: 'u-riley', memberId: 'm_riley', login: 'riley@example.com', name: 'Riley', role: 'kid' };

function snapshotOf(members) {
  const list = members.map((m) => ({ status: 'active', epoch: 1, apps: ['my-stash'], ...m }));
  return { current: () => ({ ok: true, snapshot: { members: list, byUserId: new Map(list.map((m) => [m.userId, m])) } }) };
}
const as = (m) => ({ 'x-sovereign-user-id': m.userId, 'x-sovereign-login': m.login });
// What MyStash's own page sends for a write, in tailnet mode.
const ownPage = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

// A request with exactly these headers (no fetch-added ones).
function send(base, method, p, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${p}`, { method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function withApp(t, { env = {}, reader, now } = {}, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore({ root, ...(now ? { now } : {}) });
  const suite = createSuiteIdentity(env, { reader });
  const app = createApp({ store, suite, publicUrl: env.APP_PUBLIC_URL || '/', now });
  app.init();
  const server = http.createServer(app.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, headers, body) => send(base, method, p, headers, body);
  return fn({ call, store, root, restart: () => {
    const again = createApp({ store: createStore({ root }), suite, publicUrl: env.APP_PUBLIC_URL || '/', now });
    again.init();
    return again;
  } });
}

const json = (value) => JSON.stringify(value);
const intake = (token, key, body, type = 'application/json') => ['POST', '/api/intake',
  { authorization: `Bearer ${token}`, 'idempotency-key': key, 'content-type': type }, body];

test('local mode: issue a token, stash by token, and list it', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    assert.equal((await call('GET', '/api/health')).json.ok, true);
    const issued = await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}');
    assert.equal(issued.status, 201);
    assert.match(issued.json.token, /^ms1_/);
    assert.equal(issued.json.intakeUrl, '/api/intake');

    const res = await call(...intake(issued.json.token, 'share-0001', json({ url: 'https://example.com/a?utm_source=x', text: 'A caption', priority: 'week' })));
    assert.equal(res.status, 202);
    assert.deepEqual(res.json, { ok: true, open: '/', message: 'Stashed.' }, 'the receipt says nothing about the item');

    const list = await call('GET', '/api/items');
    assert.equal(list.json.items.length, 1);
    assert.deepEqual(Object.keys(list.json.items[0]).sort(), ['band', 'capturedAt', 'category', 'categorySource', 'description', 'heat', 'id', 'kind', 'pinned', 'priority', 'reason', 'reshares', 'sharedText', 'site', 'title', 'url', 'whenChosen']);
    assert.equal(list.json.items[0].url, 'https://example.com/a?utm_source=x');
    assert.equal(list.json.items[0].priority, 'week');
    assert.ok(list.json.token.issuedAt);
  });
});

test('a retried share adds nothing; a new share of the same URL is a reshare, with the same receipt', async (t) => {
  await withApp(t, {}, async ({ call, store }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const body = json({ url: 'https://example.com/a' });
    const first = await call(...intake(token, 'share-0001', body));
    const retry = await call(...intake(token, 'share-0001', body));
    const again = await call(...intake(token, 'share-0002', body));
    assert.deepEqual([first.json, retry.json, again.json], [first.json, first.json, first.json]);
    const state = store.read('local');
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].reshares, 1);
    assert.equal(state.version, 3, 'token, first share, reshare: the retry committed nothing');
  });
});

test('forms work as well as JSON; files are refused until they are supported', async (t) => {
  await withApp(t, {}, async ({ call, store }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const form = new URLSearchParams({ text: 'Read later: https://example.com/form', priority: 'today' }).toString();
    assert.equal((await call(...intake(token, 'share-form1', form, 'application/x-www-form-urlencoded'))).status, 202);

    const multi = new FormData();
    multi.set('url', 'https://example.com/multi');
    const req = new Request('http://x/', { method: 'POST', body: multi });
    const bytes = Buffer.from(await req.arrayBuffer());
    assert.equal((await call(...intake(token, 'share-multi', bytes, req.headers.get('content-type')))).status, 202);

    const withFile = new FormData();
    withFile.set('file', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'a.pdf');
    const fileReq = new Request('http://x/', { method: 'POST', body: withFile });
    const refused = await call(...intake(token, 'share-file1', Buffer.from(await fileReq.arrayBuffer()), fileReq.headers.get('content-type')));
    assert.equal(refused.status, 415);
    assert.equal(refused.json.code, 'no_files_yet');

    const urls = store.read('local').items.map((i) => i.url);
    assert.deepEqual(urls, ['https://example.com/form', 'https://example.com/multi']);
  });
});

test('the token route refuses what it should, with a reason', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const ok = json({ url: 'https://example.com/a' });
    const cases = [
      [['POST', '/api/intake', { 'idempotency-key': 'share-0001', 'content-type': 'application/json' }, ok], 401, 'bad_token'],
      [intake('ms1_' + 'A'.repeat(43), 'share-0001', ok), 401, 'bad_token'],
      [intake('not-a-token', 'share-0001', ok), 401, 'bad_token'],
      [['POST', '/api/intake', { authorization: `Bearer ${token}`, 'idempotency-key': 'share-0001', 'content-type': 'application/json', origin: 'https://evil.example' }, ok], 403, 'not_for_browsers'],
      [intake(token, 'share-0001', json({ url: 'ftp://example.com/' })), 400, 'bad_url'],
      [intake(token, 'share-0001', '{nope'), 400, 'bad_json'],
      [intake(token, 'share-0001', 'url=x', 'text/plain'), 415, 'bad_type'],
      [intake(token, 'bad key', ok), 400, 'bad_key'],
      [intake(token, 'share-0002', json({ text: 'x'.repeat(70 * 1024) })), 413, 'too_large'],
    ];
    for (const [request, status, code] of cases) {
      const res = await call(...request);
      assert.equal(res.status, status, code);
      assert.equal(res.json.code, code);
    }
  });
});

test('a replaced token stops working at once, and after a restart', async (t) => {
  await withApp(t, {}, async ({ call, restart }) => {
    const first = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json.token;
    const refused = await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}');
    assert.equal(refused.status, 409, 'a working token is never replaced by accident');
    assert.equal(refused.json.code, 'token_exists');
    const second = (await call('POST', '/api/token', { 'content-type': 'application/json' }, json({ replace: true }))).json.token;
    const body = json({ url: 'https://example.com/a' });
    assert.equal((await call(...intake(first, 'share-0001', body))).status, 401);
    assert.equal((await call(...intake(second, 'share-0002', body))).status, 202);
    // A fresh app indexes tokens from disk: the new one works, the old one doesn't.
    const again = restart();
    const server = http.createServer(again.handle);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await send(base, ...intake(second, 'share-0003', body))).status, 202);
    assert.equal((await send(base, ...intake(first, 'share-0004', body))).status, 401);
  });
});

test('shares are rate-limited per token', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  await withApp(t, { now: () => clock }, async ({ call }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    for (let i = 0; i < RATE.max; i += 1) {
      assert.equal((await call(...intake(token, `share-${String(i).padStart(4, '0')}`, json({ text: `note ${i}` })))).status, 202);
    }
    const over = await call(...intake(token, 'share-over', json({ text: 'one more' })));
    assert.equal(over.status, 429);
    clock += RATE.windowMs;
    assert.equal((await call(...intake(token, 'share-later', json({ text: 'later' })))).status, 202);
  });
});

test('tailnet mode: each member reaches only their own stash; the token route needs no identity', async (t) => {
  const reader = snapshotOf([SAM, RILEY]);
  await withApp(t, { env: TAILNET, reader }, async ({ call, store }) => {
    const issue = (m) => call('POST', '/api/token', { ...as(m), ...ownPage, 'content-type': 'application/json' }, '{}');
    const samToken = (await issue(SAM)).json.token;
    assert.match(samToken, /^ms1_/);
    // A tagged device or a Shortcut: no identity headers, no origin. The token alone decides.
    assert.equal((await call(...intake(samToken, 'share-0001', json({ url: 'https://example.com/sam' })))).status, 202);
    const rileyAdd = await call('POST', '/api/items', { ...as(RILEY), ...ownPage, 'content-type': 'application/json' }, json({ url: 'https://example.com/riley' }));
    assert.equal(rileyAdd.status, 201);

    const samList = await call('GET', '/api/items', { ...as(SAM), 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' });
    assert.deepEqual(samList.json.items.map((i) => i.url), ['https://example.com/sam']);
    assert.deepEqual(store.read('m_riley').items.map((i) => i.url), ['https://example.com/riley']);
  });
});

test('tailnet mode: the household gate still guards everything but health and the token route', async (t) => {
  const reader = snapshotOf([SAM]);
  await withApp(t, { env: TAILNET, reader }, async ({ call }) => {
    assert.equal((await call('GET', '/api/health')).status, 200);
    // No identity.
    assert.equal((await call('GET', '/api/items', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403);
    // A write from another origin, or with no origin, is refused even for a member.
    const write = (headers) => call('POST', '/api/items', { ...as(SAM), 'content-type': 'application/json', ...headers }, json({ text: 'x' }));
    assert.equal((await write({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403);
    assert.equal((await write({})).status, 403);
    // A navigation to the API is refused.
    assert.equal((await call('GET', '/api/items', { ...as(SAM), 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status, 403);
    // Only the exact token route is exempt.
    assert.equal((await call('GET', '/api/intake', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403);
    assert.equal((await call('POST', '/api/intake/x', { 'content-type': 'application/json' }, '{}')).status, 403);
  });
});

test('two retries of one share arriving together add one item', async (t) => {
  await withApp(t, {}, async ({ call, store }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const body = json({ text: 'only once please' });
    const [a, b] = await Promise.all([call(...intake(token, 'share-same1', body)), call(...intake(token, 'share-same1', body))]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    assert.equal(store.read('local').items.length, 1);
  });
});

test('a share queued behind a token replacement is refused when its turn comes', async (t) => {
  await withApp(t, {}, async ({ call, store }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    let release;
    const held = store.change('local', () => new Promise((resolve) => { release = resolve; }));
    // Replaced directly in the store (so the app's index still knows the old token), queued behind the hold.
    const { issueToken } = require('../lib/tokens');
    const replaced = store.change('local', (draft) => { issueToken(draft); });
    const share = call(...intake(token, 'share-late1', json({ text: 'late' })));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await held;
    await replaced;
    const res = await share;
    assert.equal(res.status, 401);
    assert.equal(store.read('local').items.length, 0);
  });
});

test('more refusals: a navigation, a declared oversize body, a file in any field, an empty Origin', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const ok = json({ url: 'https://example.com/a' });
    const nav = await call('POST', '/api/intake', { authorization: `Bearer ${token}`, 'idempotency-key': 'share-nav01', 'content-type': 'application/json', 'sec-fetch-mode': 'navigate' }, ok);
    assert.equal(nav.json.code, 'not_for_browsers');
    const empty = await call('POST', '/api/intake', { authorization: `Bearer ${token}`, 'idempotency-key': 'share-org01', 'content-type': 'application/json', origin: '' }, ok);
    assert.equal(empty.json.code, 'not_for_browsers');
    const big = 'x'.repeat(70 * 1024);
    const declared = await call('POST', '/api/intake', { authorization: `Bearer ${token}`, 'idempotency-key': 'share-big01', 'content-type': 'application/json', 'content-length': String(big.length) }, big);
    assert.equal(declared.status, 413);
    const form = new FormData();
    form.set('url', 'https://example.com/a');
    form.set('attachment', new Blob(['%PDF'], { type: 'application/pdf' }), 'x.pdf');
    const req = new Request('http://x/', { method: 'POST', body: form });
    const file = await call(...intake(token, 'share-fil01', Buffer.from(await req.arrayBuffer()), req.headers.get('content-type')));
    assert.equal(file.json.code, 'no_files_yet');
  });
});

test('/api/token takes JSON only, and a local-mode write from another site is refused', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    assert.equal((await call('POST', '/api/token', { 'content-type': 'text/plain' }, 'x')).status, 415);
    const cross = await call('POST', '/api/token', { 'content-type': 'application/json', origin: 'https://evil.example' }, '{}');
    assert.equal(cross.status, 403);
    assert.equal(cross.json.code, 'cross_origin');
    assert.equal((await call('HEAD', '/api/health')).status, 200);
    assert.equal((await call('GET', '//[')).status, 400);
  });
});

test('local mode under Home Base keeps the stash closed until household sign-in is on', async (t) => {
  await withApp(t, { env: { SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/my-stash/app.sock' } }, async ({ call, store }) => {
    // A token from before (say, tailnet mode was switched back off) is closed out too.
    const { issueToken } = require('../lib/tokens');
    let oldToken;
    await store.change('m_sam', (draft) => { oldToken = issueToken(draft); });
    const shared = await call(...intake(oldToken, 'share-off01', json({ text: 'x' })));
    assert.equal(shared.status, 403);
    assert.equal(shared.json.code, 'needs_household_sign_in');
    assert.equal((await call('GET', '/api/health')).status, 200);
    for (const [method, p] of [['GET', '/api/items'], ['POST', '/api/token'], ['GET', '/']]) {
      const res = await call(method, p, { 'content-type': 'application/json' }, method === 'POST' ? '{}' : null);
      assert.equal(res.status, 403, `${method} ${p}`);
      if (p.startsWith('/api')) assert.equal(res.json.code, 'needs_household_sign_in');
      else assert.match(res.text, /household sign-in/);
    }
  });
});

test('tailnet mode: a disabled member, or one whose access was removed, can no longer stash by token', async (t) => {
  const members = [{ ...SAM }, { ...RILEY }];
  let list = members.map((m) => ({ status: 'active', epoch: 1, apps: ['my-stash'], ...m }));
  const reader = { current: () => ({ ok: true, snapshot: { members: list, byUserId: new Map(list.map((m) => [m.userId, m])) } }) };
  await withApp(t, { env: TAILNET, reader }, async ({ call }) => {
    const issue = (m) => call('POST', '/api/token', { ...as(m), ...ownPage, 'content-type': 'application/json' }, '{}');
    const samToken = (await issue(SAM)).json.token;
    const rileyToken = (await issue(RILEY)).json.token;
    list = list.map((m) => (m.memberId === SAM.memberId ? { ...m, status: 'disabled' } : { ...m, apps: ['remind-me'] }));
    assert.equal((await call(...intake(samToken, 'share-dis01', json({ text: 'x' })))).status, 401);
    assert.equal((await call(...intake(rileyToken, 'share-acc01', json({ text: 'x' })))).status, 401);
  });
});

test('one unreadable stash keeps only that member out; a bad timezone refuses to start', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const good = createStore({ root });
  const { issueToken } = require('../lib/tokens');
  let token;
  await good.change('sam', (draft) => { token = issueToken(draft); });
  fs.mkdirSync(path.join(root, 'live', 'members', 'riley'), { recursive: true });
  fs.writeFileSync(path.join(root, 'live', 'members', 'riley', 'stash.json'), '{not json');
  const errors = [];
  const origError = console.error;
  console.error = (msg) => errors.push(String(msg));
  t.after(() => { console.error = origError; });
  const app = createApp({ store: createStore({ root }), suite: createSuiteIdentity({}) });
  app.init();
  assert.ok(errors.some((e) => e.includes('riley')), 'the bad stash is reported');
  const server = http.createServer(app.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await send(base, ...intake(token, 'share-good1', json({ text: 'still works' })))).status, 202);

  const { householdTimeZone } = require('../server');
  assert.equal(householdTimeZone('America/Chicago'), 'America/Chicago');
  assert.throws(() => householdTimeZone('Not/AZone'), /HOUSEHOLD_TIMEZONE/);
});

test('the page is served with a strict policy; its files are open, the page itself is gated', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const page = await call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.match(page.headers['content-security-policy'], /default-src 'none'; script-src 'self'/);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.match(page.text, /<script src="app.js"><\/script>/);
    assert.doesNotMatch(page.text, /<script\b(?![^>]*\bsrc=)/, 'no inline script (the policy would block it)');
    assert.doesNotMatch(page.text, /\s(style|on\w+)=/, 'no inline style or handlers');
    assert.doesNotMatch(page.headers['content-security-policy'], /data:/);
    for (const [p, type] of [['/app.js', /javascript/], ['/stash.css', /text\/css/]]) {
      const res = await call('GET', p);
      assert.equal(res.status, 200, p);
      assert.match(res.headers['content-type'], type);
    }
    assert.equal((await call('GET', '/server.js')).status, 404, 'nothing outside public/ is served');
    assert.equal((await call('GET', '/../package.json')).status, 404);
  });
  const reader = snapshotOf([SAM]);
  await withApp(t, { env: TAILNET, reader }, async ({ call }) => {
    const nav = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.equal((await call('GET', '/', nav)).status, 403, 'no identity: the ask page');
    assert.equal((await call('GET', '/', { ...as(SAM), ...nav })).status, 200);
    assert.equal((await call('GET', '/stash.css', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'style' })).status, 200);
  });
});

test('a Shortcut-style key (two 9-digit numbers and a hyphen) is accepted', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const form = new URLSearchParams({ text: 'https://example.com/from-shortcut', priority: '' }).toString();
    assert.equal((await call(...intake(token, '100000000-999999999', form, 'application/x-www-form-urlencoded'))).status, 202);
  });
});

test('the Shortcut sends no key: the same share within 10 minutes is one capture, later a reshare', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  await withApp(t, { now: () => clock }, async ({ call, store }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const share = (body) => call('POST', '/api/intake', { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' }, new URLSearchParams(body).toString());
    const first = await share({ text: 'https://example.com/a', priority: 'This week' });
    assert.equal(first.status, 202);
    assert.equal(first.json.message, 'Stashed.');
    clock += 60 * 1000;
    await share({ text: 'https://example.com/a', priority: 'This week' });
    let item = store.read('local').items[0];
    assert.equal(store.read('local').items.length, 1);
    assert.equal(item.reshares, 0, 'a retry within 10 minutes is the same capture');
    assert.equal(item.priority, 'week', '"This week" from the menu');
    clock += 10 * 60 * 1000;
    await share({ text: 'https://example.com/a', priority: 'No rush' });
    item = store.read('local').items[0];
    assert.equal(item.reshares, 1, 'later, the same link again is a reshare');
    await share({ text: 'a note', priority: 'No rush' });
    assert.equal(store.read('local').items[1].priority, null, '"No rush" is no priority');
    // From the phone, "No rush" means sort it later: the note waits in To sort.
    const listed = (await call('GET', '/api/items')).json.items;
    assert.equal(listed.find((i) => i.kind === 'note').whenChosen, false);
    assert.equal(listed.find((i) => i.kind === 'link').whenChosen, true, '"This week" was a choice');
  });
});

test('every refusal on the token route carries a message the Shortcut can show', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const bad = await call(...intake('ms1_' + 'A'.repeat(43), 'share-0001', json({ text: 'x' })));
    assert.equal(bad.status, 401);
    assert.match(bad.json.message, /Set up the Shortcut again/);
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const wrong = await call(...intake(token, 'share-0002', json({ url: 'ftp://example.com/' })));
    assert.match(wrong.json.message, /^Not stashed: /);
  });
});

test('client keys may not use the server\'s content- prefix', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const { token } = (await call('POST', '/api/token', { 'content-type': 'application/json' }, '{}')).json;
    const res = await call(...intake(token, 'content-abcdefgh', json({ text: 'x' })));
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'bad_key');
  });
});

test('the made Shortcut: share-sheet links and text, a wired menu, a form post with the token, the message shown', () => {
  const { workflow, plist } = require('../scripts/make-shortcut');
  const wf = workflow({ url: 'https://stash.example/stash/api/intake', token: `ms1_${'A'.repeat(43)}` });
  assert.deepEqual(wf.WFWorkflowTypes, ['ActionExtension']);
  assert.ok(wf.WFWorkflowInputContentItemClasses.includes('WFURLContentItem'));
  const [list, choose, post, value, notify] = wf.WFWorkflowActions;
  assert.equal(list.WFWorkflowActionIdentifier, 'is.workflow.actions.list');
  assert.deepEqual(list.WFWorkflowActionParameters.WFItems, ['Today', 'This week', 'Someday', 'No rush'], 'the form proven on an iPhone');
  assert.equal(choose.WFWorkflowActionIdentifier, 'is.workflow.actions.choosefromlist');
  const p = post.WFWorkflowActionParameters;
  assert.equal(post.WFWorkflowActionIdentifier, 'is.workflow.actions.downloadurl');
  assert.equal(p.WFHTTPMethod, 'POST');
  assert.equal(p.WFHTTPBodyType, 'Form');
  assert.equal(p.WFHTTPHeaders.Value.WFDictionaryFieldValueItems[0].WFValue.Value.string, `Bearer ms1_${'A'.repeat(43)}`);
  const fields = Object.fromEntries(p.WFFormValues.Value.WFDictionaryFieldValueItems.map((i) => [i.WFKey.Value.string, i.WFValue.Value.attachmentsByRange['{0, 1}']]));
  assert.deepEqual(fields.text, { Type: 'ExtensionInput' });
  assert.equal(fields.priority.OutputUUID, choose.WFWorkflowActionParameters.UUID);
  assert.equal(value.WFWorkflowActionParameters.WFDictionaryKey, 'message');
  assert.equal(value.WFWorkflowActionParameters.WFInput.Value.OutputUUID, p.UUID);
  assert.equal(notify.WFWorkflowActionParameters.WFNotificationActionBody.Value.attachmentsByRange['{0, 1}'].OutputUUID, value.WFWorkflowActionParameters.UUID);
  assert.match(plist(wf), /^<\?xml[\s\S]*<key>WFWorkflowActions<\/key>/);
});

test('items come hottest first with a reason; jettison, restore, pin and priority work, and count this month', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  await withApp(t, { now: () => clock }, async ({ call }) => {
    const add = (body) => call('POST', '/api/items', { 'content-type': 'application/json' }, json(body));
    await add({ url: 'https://example.com/someday', priority: 'someday' });
    clock += 1000;
    await add({ url: 'https://example.com/today', priority: 'today' });
    clock += 1000;
    await add({ text: 'a note' });
    let list = (await call('GET', '/api/items')).json;
    // Equal heat (someday and the note): the newer one first.
    assert.deepEqual(list.items.map((i) => i.url || i.sharedText), ['https://example.com/today', 'a note', 'https://example.com/someday']);
    assert.equal(list.items[0].band, 'warm');
    assert.match(list.items[0].reason, /^Warm — you said today, just now$/);
    assert.equal(list.items[1].band, 'warm');
    assert.match(list.items[1].reason, /no rush, stashed just now/);
    assert.deepEqual(list.month, { added: 3, done: 0, overboard: 0 });
    assert.deepEqual(list.items.map((i) => i.whenChosen), [true, false, true], 'the note waits in To sort');

    const act = (id, action, body) => call('POST', `/api/items/${id}/${action}`, { 'content-type': 'application/json' }, json(body));
    const [today, note, someday] = list.items;
    // Choosing "No rush" sorts it without changing its heat.
    const rushless = (await act(note.id, 'priority', { priority: null })).json.item;
    assert.equal(rushless.whenChosen, true);
    assert.equal(rushless.priority, null);
    assert.equal(rushless.heat, list.items[1].heat);
    assert.equal((await act(today.id, 'jettison', { how: 'done' })).json.item.how, 'done');
    await act(note.id, 'jettison', { how: 'overboard' });
    list = (await call('GET', '/api/items')).json;
    assert.deepEqual(list.items.map((i) => i.id), [someday.id]);
    assert.deepEqual(list.locker.map((i) => i.id), [note.id, today.id]);
    assert.deepEqual(list.month, { added: 3, done: 1, overboard: 1 });

    await act(note.id, 'restore', {});
    assert.equal((await call('GET', '/api/items')).json.month.overboard, 0, 'an undo takes it back off the count');
    // An undo puts the heat back exactly; a restore days later starts at the baseline.
    await act(today.id, 'restore', {});
    assert.equal((await call('GET', '/api/items')).json.items.find((i) => i.id === today.id).band, 'warm');
    await act(today.id, 'jettison', { how: 'done' });
    clock += 2 * 24 * 60 * 60 * 1000;
    const later = (await act(today.id, 'restore', {})).json.item;
    assert.equal(later.heat, 0.7, 'restarted at today\'s baseline');
    clock -= 2 * 24 * 60 * 60 * 1000;
    const pinned = (await act(someday.id, 'pin', { pinned: true })).json.item;
    assert.equal(pinned.pinned, true);
    const raised = (await act(someday.id, 'priority', { priority: 'today' })).json.item;
    assert.equal(raised.priority, 'today');
    assert.equal(raised.band, 'warm');

    assert.equal((await act('nosuchitem', 'pin', { pinned: true })).status, 404);
    assert.equal((await act(someday.id, 'jettison', { how: 'maybe' })).json.code, 'bad_how');
    assert.equal((await act(someday.id, 'priority', { priority: 'soon' })).json.code, 'bad_priority');
    assert.equal((await call('POST', `/api/items/${someday.id}/pin`, { 'content-type': 'text/plain' }, 'x')).status, 415);

    // The Locker keeps items 30 days.
    clock += 31 * 24 * 60 * 60 * 1000;
    list = (await call('GET', '/api/items')).json;
    assert.deepEqual(list.locker, [], 'purged after 30 days');
  });
});

test('review fixes: priority restarts only on a real change; Locker items refused; expired restores refused; band agrees with heat', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  await withApp(t, { now: () => clock }, async ({ call, store }) => {
    await call('POST', '/api/items', { 'content-type': 'application/json' }, json({ url: 'https://example.com/old', priority: 'someday' }));
    const id = store.read('local').items[0].id;
    const act = (action, body) => call('POST', `/api/items/${id}/${action}`, { 'content-type': 'application/json' }, json(body));
    clock += 70 * 24 * 60 * 60 * 1000;
    const before = store.read('local').items[0].heatEpoch;
    await act('priority', { priority: null });          // someday → no rush: the same clock
    await act('priority', { priority: 'someday' });     // and back: still the same clock
    assert.equal(store.read('local').items[0].heatEpoch, before, 'no restart without a change of effective priority');
    assert.equal((await act('priority', {})).json.code, 'bad_priority', 'an empty body never clears a priority');
    await act('jettison', { how: 'done' });
    assert.equal((await act('pin', { pinned: true })).status, 409);
    assert.equal((await act('priority', { priority: 'today' })).json.code, 'in_locker');
    clock += 31 * 24 * 60 * 60 * 1000;
    assert.equal((await act('restore', {})).status, 404, 'gone after 30 days, even before a list purges it');
  });
  const { heatOf } = require('../lib/heat');
  // At the edge the band follows the rounded heat.
  const at = Date.parse('2026-12-01T00:00:00Z');
  const week = { priority: 'week', capturedAt: new Date(at).toISOString(), heatEpoch: new Date(at).toISOString(), epochHeat: null };
  const toEdge = ((0.75 - 0.5) / 0.5) * 7 * 24 * 60 * 60 * 1000;
  const h = heatOf(week, at + toEdge - 1);
  assert.equal(h.heat >= 0.75, h.band === 'hot', `heat ${h.heat} and band ${h.band} agree`);
});

test('undo across a month end takes the jettison off the month it was counted in; a reshare restore does too', async (t) => {
  const { capture } = require('../lib/capture');
  const items = require('../lib/items');
  const s = { format: 1, memberId: 'sam', version: 0, items: [], idempotency: {}, pendingCancels: [], token: null, settings: {}, counts: {} };
  const t1 = Date.parse('2026-11-30T23:50:00Z');
  capture(s, { url: 'https://example.com/a' }, { now: t1 });
  items.jettison(s, s.items[0].id, 'done', { now: t1 });
  assert.equal(s.counts['2026-11'].done, 1);
  items.restore(s, s.items[0].id, { now: t1 + 20 * 60 * 1000 });   // 00:10 on December 1
  assert.equal(s.counts['2026-11'].done, 0);
  items.jettison(s, s.items[0].id, 'overboard', { now: t1 + 30 * 60 * 1000 });
  capture(s, { url: 'https://example.com/a' }, { now: t1 + 40 * 60 * 1000 });
  assert.equal(s.items[0].state, 'stashed');
  assert.equal(s.counts['2026-12'].overboard, 0, 'a restore by resharing takes it off the count too');
  assert.equal(s.items[0].heatBefore, undefined);
});

test('categories: list with the items, sort an item (teaching its site), add, edit, merge', async (t) => {
  await withApp(t, {}, async ({ call }) => {
    const post = (path, body) => call('POST', path, { 'content-type': 'application/json' }, json(body));
    await post('/api/items', { url: 'https://example-shop.com/a' });
    await post('/api/items', { url: 'https://example-shop.com/b' });
    let list = (await call('GET', '/api/items')).json;
    assert.equal(list.categories.length, 13);
    assert.deepEqual(list.items.map((i) => [i.category, i.categorySource]), [['unsorted', 'none'], ['unsorted', 'none']]);

    const sorted = (await post(`/api/items/${list.items[0].id}/category`, { category: 'shopping' })).json;
    assert.deepEqual([sorted.item.category, sorted.item.categorySource, sorted.site, sorted.alsoSorted], ['shopping', 'you', 'example-shop.com', 1]);
    list = (await call('GET', '/api/items')).json;
    assert.deepEqual(list.items.map((i) => i.category), ['shopping', 'shopping']);
    assert.equal((await post(`/api/items/${list.items[0].id}/category`, { category: 'nope' })).json.code, 'bad_category');
    assert.equal((await post(`/api/items/${list.items[0].id}/category`, {})).json.code, 'bad_category');

    const added = await post('/api/categories', { name: 'Gifts', description: 'Ideas for presents' });
    assert.equal(added.status, 201);
    const gifts = added.json.category;
    assert.match(gifts.id, /^c_[0-9a-f]{12}$/);
    assert.equal(added.json.categories.length, 14);
    assert.equal((await post('/api/categories', { name: 'gifts' })).status, 409);
    assert.equal((await post(`/api/categories/${gifts.id}/edit`, { name: 'Presents', hidden: true })).json.category.name, 'Presents');
    assert.equal((await post('/api/categories/unsorted/edit', { name: 'x' })).status, 404);
    assert.equal((await call('POST', '/api/categories', { 'content-type': 'application/json' }, '[1]')).status, 400);
    assert.equal((await call('POST', `/api/categories/${gifts.id}/edit`, { 'content-type': 'application/json' }, 'null')).status, 400);
    assert.equal((await post('/api/categories', { name: 'Big', description: 'x'.repeat(3000) })).status, 413);

    const merged = (await post('/api/categories/shopping/merge', { into: gifts.id })).json;
    assert.equal(merged.moved, 2);
    assert.equal(merged.categories.some((c) => c.id === 'shopping'), false);
    list = (await call('GET', '/api/items')).json;
    assert.deepEqual(list.items.map((i) => i.category), [gifts.id, gifts.id]);
    assert.equal((await post('/api/categories/shopping/merge', { into: gifts.id })).status, 404);
    assert.equal((await post(`/api/categories/${gifts.id}/merge`, { into: 'unsorted' })).json.moved, 2);
  });
});
