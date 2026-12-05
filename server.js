'use strict';

// MyStash server (docs/plan.md): health, the token route the Shortcut and the CLI post to, the page and its API
// (the Heat list, item actions, stash tokens), background enrichment and published snapshots for backups.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { capture, CaptureError, monthOf } = require('./lib/capture');
const categories = require('./lib/categories');
const { heatOf } = require('./lib/heat');
const items = require('./lib/items');
const { createPublisher } = require('./lib/publish');
const { createFetcher } = require('./lib/fetch');
const { createEnricher } = require('./lib/worker');
const { describe, listen } = require('./lib/listen');
const { createStore, unchanged } = require('./lib/store');
const { LOCAL_MEMBER, createSuiteIdentity } = require('./lib/suite-identity');
const { hashToken, issueToken, tokenMatches, wellFormed } = require('./lib/tokens');

const PUBLIC_DIR = path.join(__dirname, 'public');
// The page's files, by request path. Nothing else is served from disk.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/stash.css': ['stash.css', 'text/css; charset=utf-8'],
};
// The page runs only its own script and style, talks only to MyStash, and is never framed.
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const MAX_BODY = 64 * 1024;           // slice 1: links and text only; files (and a bigger cap) arrive with slice 9
// A share with no Idempotency-Key (the iOS Shortcut sends none) gets a key made from what was shared: the same share
// again within this window is the same capture (a retry), and after it, a reshare.
const CONTENT_KEY_TTL_MS = 10 * 60 * 1000;
const RATE = { windowMs: 60 * 1000, max: 30 };

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// Reads the whole body, refusing it past limit. A refused body is drained, not kept, so the 413 still arrives.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new HttpError(413, 'too_large', 'That is too big to stash.'));
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (tooLarge) return;
      if (size > limit) { tooLarge = true; chunks.length = 0; reject(new HttpError(413, 'too_large', 'That is too big to stash.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks)); });
    req.on('error', () => reject(new HttpError(400, 'broken', 'The request broke off.')));
  });
}

const JSON_TYPE = /^application\/json\b/;
const FORM_TYPE = /^(application\/x-www-form-urlencoded|multipart\/form-data)\b/;

// What a capture request carries: { url, text, priority }, as JSON, a urlencoded form or a multipart form. The
// type is checked before any of the body is read.
async function readCapture(req, { formsAllowed = true } = {}) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!JSON_TYPE.test(type) && !(formsAllowed && FORM_TYPE.test(type))) {
    req.resume();
    throw new HttpError(415, 'bad_type', formsAllowed ? 'Send JSON or a form.' : 'Send JSON.');
  }
  const body = await readBody(req, MAX_BODY);
  if (JSON_TYPE.test(type)) {
    let data;
    try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { throw new HttpError(400, 'bad_json', 'That is not valid JSON.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'bad_json', 'Send a JSON object.');
    return { url: data.url, text: data.text, priority: data.priority };
  }
  {
    let form;
    try {
      form = await new Request('http://stash.invalid/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
    } catch {
      throw new HttpError(400, 'bad_form', 'That form could not be read.');
    }
    for (const value of form.values()) {
      if (typeof value !== 'string') throw new HttpError(415, 'no_files_yet', "Files can't be stashed yet: share a link or text.");
    }
    const field = (name) => form.get(name) ?? undefined;
    return { url: field('url'), text: field('text'), priority: field('priority') };
  }
}

// Every error carries `message` too: the Shortcut shows that one field, whatever happened.
function errorResponse(res, error) {
  if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message, code: error.code, message: error.message });
  if (error instanceof CaptureError) return sendJson(res, 400, { error: error.message, code: error.code, message: `Not stashed: ${error.message}.` });
  if (error instanceof items.ItemError || error instanceof categories.CategoryError) return sendJson(res, error.status, { error: error.message, code: error.code, message: error.message });
  // Store failures, and raw filesystem errors (EACCES, EIO, ENOSPC…) from reading a stash.
  if (error && (['unavailable', 'uncertain', 'write_failed', 'corrupt'].includes(error.code) || /^E[A-Z]+$/.test(String(error.code || '')))) {
    const text = "Your stash can't be saved right now. Try again in a minute.";
    return sendJson(res, 503, { error: text, code: 'unavailable', message: text });
  }
  console.error(error);
  return sendJson(res, 500, { error: 'Something went wrong.', code: 'internal', message: 'Something went wrong.' });
}

function sendStatic(req, res, file, type) {
  let body;
  try { body = fs.readFileSync(path.join(PUBLIC_DIR, file)); } catch { return sendJson(res, 404, { error: 'Not found.', code: 'not_found' }); }
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': 'no-store',
    'content-security-policy': PAGE_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return undefined;
}

// The fields of an item the page needs (nothing internal: no work queue, no epochs), with its heat now.
function publicItem(item, at) {
  const fields = {
    id: item.id, kind: item.kind, url: item.url, sharedText: item.sharedText, title: item.title,
    description: item.description || null, site: item.site || null,
    category: item.category, categorySource: item.categorySource || 'none', priority: item.priority, capturedAt: item.capturedAt, reshares: item.reshares,
    pinned: Boolean(item.pinned),
    // Whether you have said when (today, this week, someday or no rush). Items you haven't wait in "To sort".
    whenChosen: item.prioritySource === 'you' || item.prioritySource === 'accepted',
  };
  if (item.state === 'locker') return { ...fields, how: item.how, jettisonedAt: item.jettisonedAt };
  return { ...fields, ...heatOf(item, at) };
}

const ITEM_ACTION = /^\/api\/items\/([A-Za-z0-9_-]{6,32})\/(jettison|restore|pin|priority|category)$/;
const CATEGORY_ACTION = /^\/api\/categories\/([a-z0-9_]{1,24})\/(edit|merge)$/;

// createApp({ store, suite, publicUrl, now }) → { init, handle }. init() loads every member and indexes their
// tokens; handle(req, res) is the request handler.
// onTokenChange(), if given, is told after a token is issued or replaced (a snapshot is published at once).
// onCaptured(), if given, is told after a capture commits (the enricher looks for new work).
function createApp({ store, suite, publicUrl = '/', timeZone = 'UTC', now = () => Date.now(), onTokenChange = null, onCaptured = null }) {
  const tokenIndex = new Map();      // token hash → memberId
  const rate = new Map();            // token hash → { start, count }
  const base = new URL(publicUrl, 'http://stash.invalid/');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const intakeUrl = new URL('api/intake', base).href.replace('http://stash.invalid', '');

  // Indexes every member's token. One unreadable stash costs only that member (their token gets 401 and their
  // pages a 503 from the store), never the whole app. In tailnet mode the development member 'local' is skipped.
  function init() {
    const members = store.loadAll({
      onError: (memberId, error) => console.error(`MyStash: ${memberId}'s stash can't be read, so their token is off until it can: ${error.message}`),
    });
    for (const memberId of members) {
      if (suite.tailnet && memberId === LOCAL_MEMBER) continue;
      try {
        const state = store.read(memberId);
        if (state.token && state.token.hash) tokenIndex.set(state.token.hash, memberId);
      } catch (error) {
        console.error(`MyStash: ${memberId}'s stash can't be read, so their token is off until it can: ${error.message}`);
      }
    }
  }

  function limited(hash) {
    const at = now();
    const entry = rate.get(hash);
    if (!entry || at - entry.start >= RATE.windowMs) {
      rate.set(hash, { start: at, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE.max;
  }

  // The token route (docs/plan.md, "Intake auth"): answered before the household gate, by token alone. Add-only,
  // and every success is the same receipt: no item id, nothing about whether the URL was already there.
  async function intake(req, res) {
    // Local mode under Home Base keeps the stash closed (lib/suite-identity.js), and that includes old tokens.
    if (suite.underHomeBase) {
      req.resume();
      throw new HttpError(403, 'needs_household_sign_in', 'MyStash needs household sign-in. Whoever runs Home Base can turn it on.');
    }
    if ('origin' in req.headers || req.headers['sec-fetch-mode'] === 'navigate') {
      throw new HttpError(403, 'not_for_browsers', "This address is for the Shortcut and the stash command, not browsers.");
    }
    const auth = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''));
    const token = auth ? auth[1] : null;
    const hash = wellFormed(token) ? hashToken(token) : null;
    const memberId = hash ? tokenIndex.get(hash) : null;
    if (!memberId) {
      req.resume();
      throw new HttpError(401, 'bad_token', 'That stash token is not valid. Set up the Shortcut again from MyStash.');
    }
    // A member who has been disabled, or whose access to MyStash was removed, can't stash with an old token.
    const status = suite.memberStatus(memberId);
    if (status !== 'yes') {
      req.resume();
      if (status === 'unknown') throw new HttpError(503, 'directory', "MyStash can't check the household directory right now. Try again in a minute.");
      throw new HttpError(401, 'bad_token', 'That stash token is not valid. Set up the Shortcut again from MyStash.');
    }
    if (limited(hash)) {
      req.resume();
      throw new HttpError(429, 'slow_down', 'Too many shares at once. Try again in a minute.');
    }
    const input = await readCapture(req);
    const given = req.headers['idempotency-key'];
    if (given && String(given).startsWith('content-')) {
      throw new HttpError(400, 'bad_key', 'Idempotency-Key may not start with "content-": those are made by the server.');
    }
    const key = given || `content-${crypto.createHash('sha256').update(JSON.stringify([input.url ?? null, input.text ?? null, input.priority ?? null])).digest('base64url').slice(0, 32)}`;
    await store.change(memberId, (draft) => {
      if (!tokenMatches(draft, token)) throw new HttpError(401, 'bad_token', 'That stash token is not valid. Set up the Shortcut again from MyStash.');
      const result = capture(draft, input, { now: now(), key, keyTtlMs: given ? 0 : CONTENT_KEY_TTL_MS, timeZone });
      return result.repeat ? unchanged(result) : result;
    });
    if (onCaptured) onCaptured();
    sendJson(res, 202, { ok: true, open: publicUrl, message: 'Stashed.' });
  }

  async function addItem(req, res, memberId) {
    const input = await readCapture(req, { formsAllowed: false });
    const key = req.headers['idempotency-key'] || null;
    const result = await store.change(memberId, (draft) => {
      const r = capture(draft, input, { now: now(), key, timeZone });
      return r.repeat ? unchanged(r) : r;
    });
    if (onCaptured) onCaptured();
    sendJson(res, 201, { outcome: result.outcome, itemId: result.itemId });
  }

  async function replaceToken(req, res, memberId) {
    // JSON only, like every write from the page: a form post from another site can't replace a token.
    if (!JSON_TYPE.test(String(req.headers['content-type'] || '').toLowerCase())) {
      req.resume();
      throw new HttpError(415, 'bad_type', 'Send JSON.');
    }
    // Replacing a working token stops the member's Shortcut, so it is done only when asked for in so many words.
    let body = {};
    try { body = JSON.parse((await readBody(req, 1024)).toString('utf8') || '{}') || {}; } catch {
      throw new HttpError(400, 'bad_json', 'That is not valid JSON.');
    }
    const { token, oldHash, newHash } = await store.change(memberId, (draft) => {
      if (draft.token && body.replace !== true) {
        throw new HttpError(409, 'token_exists', 'You already have a stash token. Replacing it stops your current Shortcut.');
      }
      const old = draft.token ? draft.token.hash : null;
      const issued = issueToken(draft, { now: now() });
      return { token: issued, oldHash: old, newHash: draft.token.hash };
    });
    if (oldHash) tokenIndex.delete(oldHash);
    tokenIndex.set(newHash, memberId);
    if (onTokenChange) onTokenChange();
    sendJson(res, 201, { token, intakeUrl });
  }

  // The stash, hottest first, plus the Locker (newest first) and this month's counts. Locker items past 30 days
  // are purged on the way.
  async function listItems(res, memberId) {
    const at = now();
    if (items.hasExpired(store.read(memberId), at)) await store.change(memberId, (draft) => { items.purgeLocker(draft, at); });
    const state = store.read(memberId);
    const active = state.items.filter((item) => item.state !== 'locker').map((item) => publicItem(item, at))
      .sort((a, b) => b.heat - a.heat || (a.capturedAt < b.capturedAt ? 1 : -1));
    const inLocker = state.items.filter((item) => item.state === 'locker');
    const locker = inLocker.map((item) => publicItem(item, at)).sort((a, b) => (a.jettisonedAt < b.jettisonedAt ? 1 : -1)).slice(0, 50);
    const month = state.counts[monthOf(at, timeZone)] || {};
    sendJson(res, 200, {
      items: active,
      locker,
      lockerTotal: inLocker.length,
      month: { added: month.added || 0, done: month.done || 0, overboard: month.overboard || 0 },
      categories: categories.list(state),
      token: state.token ? { issuedAt: state.token.issuedAt } : null,
    });
  }

  // A small JSON body from the page.
  async function readJson(req, limit = 1024) {
    if (!JSON_TYPE.test(String(req.headers['content-type'] || '').toLowerCase())) {
      req.resume();
      throw new HttpError(415, 'bad_type', 'Send JSON.');
    }
    const text = (await readBody(req, limit)).toString('utf8');   // too large is its own error, not bad JSON
    let body;
    try { body = JSON.parse(text || '{}'); } catch {
      throw new HttpError(400, 'bad_json', 'That is not valid JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Send a JSON object.');
    return body;
  }

  // POST /api/items/:id/(jettison|restore|pin|priority|category), JSON. Answers with the item as the page shows it;
  // a category also says which site it taught and how many other items it sorted.
  async function itemAction(req, res, memberId, id, action) {
    const body = await readJson(req);
    const at = now();
    if (action === 'category') {
      const done = await store.change(memberId, (draft) => items.setCategory(draft, id, body.category, { now: at }));
      return sendJson(res, 200, { item: publicItem(done.item, at), site: done.site, alsoSorted: done.alsoSorted });
    }
    const item = await store.change(memberId, (draft) => {
      if (action === 'jettison') return items.jettison(draft, id, body.how, { now: at, timeZone });
      if (action === 'restore') return items.restore(draft, id, { now: at, timeZone });
      if (action === 'pin') return items.pin(draft, id, body.pinned);
      if (!Object.hasOwn(body, 'priority')) throw new HttpError(400, 'bad_priority', 'Send the priority (or null for none).');
      return items.setPriority(draft, id, body.priority, { now: at });
    });
    sendJson(res, 200, { item: publicItem(item, at) });
  }

  // POST /api/categories (add), POST /api/categories/:id/edit (rename, reword, hide), …/merge ({into}: move its
  // items and rules, then remove it; into "unsorted" removes it outright). Each answers with the whole list.
  async function categoryAction(req, res, memberId, id, action) {
    const body = await readJson(req, 2048);
    let result = {};
    const state = await store.change(memberId, (draft) => {
      if (!id) result = { category: categories.add(draft, body) };
      else if (action === 'edit') result = { category: categories.edit(draft, id, body) };
      else result = categories.merge(draft, id, body.into);
      return draft;
    });
    sendJson(res, id ? 200 : 201, { ...result, categories: categories.list(state) });
  }

  async function route(req, res) {
    let pathname;
    try { ({ pathname } = new URL(req.url, 'http://stash.invalid')); } catch {
      req.resume();
      throw new HttpError(400, 'bad_request', 'That address could not be read.');
    }
    if (req.method === 'POST' && pathname === '/api/intake') return intake(req, res);
    const who = suite.gate(req, res, pathname);
    if (!who) return undefined;
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && pathname === '/api/health') return sendJson(res, 200, { ok: true });
    if (reading && STATIC[pathname]) return sendStatic(req, res, ...STATIC[pathname]);
    if (!who.memberId) return sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
    if (req.method === 'GET' && pathname === '/api/items') return listItems(res, who.memberId);
    const action = req.method === 'POST' ? ITEM_ACTION.exec(pathname) : null;
    if (action) return itemAction(req, res, who.memberId, action[1], action[2]);
    if (req.method === 'POST' && pathname === '/api/items') return addItem(req, res, who.memberId);
    if (req.method === 'POST' && pathname === '/api/categories') return categoryAction(req, res, who.memberId, null, 'add');
    const categoryMatch = req.method === 'POST' ? CATEGORY_ACTION.exec(pathname) : null;
    if (categoryMatch) return categoryAction(req, res, who.memberId, categoryMatch[1], categoryMatch[2]);
    if (req.method === 'POST' && pathname === '/api/token') return replaceToken(req, res, who.memberId);
    return sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
  }

  function handle(req, res) {
    route(req, res).catch((error) => {
      if (!res.headersSent) errorResponse(res, error);
      else res.destroy();
    });
  }

  return { init, handle };
}

// Apps load their own .env under Home Base (the executor never exports it into the unit).
function loadEnvFile(file = '.env') {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

// HOUSEHOLD_TIMEZONE must be a real zone: monthly counts are kept in it, and a bad one would fail every new item.
function householdTimeZone(value) {
  const zone = String(value || '').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); } catch {
    throw new Error(`HOUSEHOLD_TIMEZONE must be a time zone such as America/Chicago, not '${zone}'`);
  }
  return zone;
}

function main() {
  loadEnvFile(path.join(__dirname, '.env'));
  const env = process.env;
  const root = path.resolve(env.MY_STASH_DATA || __dirname);
  const suite = createSuiteIdentity(env);
  const timeZone = householdTimeZone(env.HOUSEHOLD_TIMEZONE);
  let publisher = null;
  const store = createStore({ root, onCommit: () => publisher && publisher.noteChange() });
  publisher = createPublisher({ root, store });
  // Before anything loads: was history/ restored from a backup? (docs/plan.md, "Backups")
  const start = publisher.checkAtStartup();
  if (start.outcome === 'restored') console.log(`MyStash: restored from backup ${start.from}; stash tokens were cleared, so members set up their Shortcut again`);
  // HOUSEHOLD_FETCH_DENY: extra address ranges (comma-separated CIDRs) MyStash must never fetch from.
  const safeFetch = createFetcher({ denyCidrs: String(env.HOUSEHOLD_FETCH_DENY || '').split(',').map((s) => s.trim()).filter(Boolean) });
  const enricher = createEnricher({ store, safeFetch });
  const app = createApp({ store, suite, publicUrl: env.APP_PUBLIC_URL || '/', timeZone, onTokenChange: () => publisher.publishNow(), onCaptured: () => enricher.kick() });
  app.init();
  enricher.start();
  // A first snapshot at once on a fresh install. After a normal restart, changes made just before the stop may not
  // be published yet, so one is scheduled. (A restore has already adopted the restored snapshot as ours.)
  if (start.outcome === 'none') publisher.publishNow();
  else if (start.outcome === 'ours') publisher.noteChange();
  publisher.startHourly();
  const server = http.createServer(app.handle);
  listen(server, { env, defaultPort: 3015 }, (target) => {
    console.log(`MyStash listening on ${describe(target)} (${suite.mode} identity)`);
  });
  return server;
}

if (require.main === module) main();

module.exports = { createApp, readCapture, householdTimeZone, MAX_BODY, RATE };
