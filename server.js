'use strict';

// MyStash server, slice 1c (docs/plan.md, "Build slices"): health, the token route the Shortcut and the CLI post
// to, the browser's own add and list, and stash-token issuing. Enrichment, heat and the page come in later slices.

const fs = require('fs');
const http = require('http');
const path = require('path');

const { capture, CaptureError } = require('./lib/capture');
const { listen } = require('./lib/listen');
const { createStore, unchanged } = require('./lib/store');
const { createSuiteIdentity } = require('./lib/suite-identity');
const { hashToken, issueToken, tokenMatches, wellFormed } = require('./lib/tokens');

const MAX_BODY = 64 * 1024;           // slice 1: links and text only; files (and a bigger cap) arrive with slice 9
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

// What a capture request carries: { url, text, priority }, as JSON, a urlencoded form or a multipart form.
async function readCapture(req) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  const body = await readBody(req, MAX_BODY);
  if (/^application\/json\b/.test(type)) {
    let data;
    try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { throw new HttpError(400, 'bad_json', 'That is not valid JSON.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'bad_json', 'Send a JSON object.');
    return { url: data.url, text: data.text, priority: data.priority };
  }
  if (/^(application\/x-www-form-urlencoded|multipart\/form-data)\b/.test(type)) {
    let form;
    try {
      form = await new Request('http://stash.invalid/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
    } catch {
      throw new HttpError(400, 'bad_form', 'That form could not be read.');
    }
    const field = (name) => {
      const value = form.get(name);
      if (value !== null && typeof value !== 'string') throw new HttpError(415, 'no_files_yet', "Files can't be stashed yet: share a link or text.");
      return value ?? undefined;
    };
    return { url: field('url'), text: field('text'), priority: field('priority') };
  }
  throw new HttpError(415, 'bad_type', 'Send JSON or a form.');
}

function errorResponse(res, error) {
  if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message, code: error.code });
  if (error instanceof CaptureError) return sendJson(res, 400, { error: error.message, code: error.code });
  if (error && ['unavailable', 'uncertain', 'write_failed', 'corrupt'].includes(error.code)) {
    return sendJson(res, 503, { error: "Your stash can't be saved right now. Try again in a minute.", code: 'unavailable' });
  }
  console.error(error);
  return sendJson(res, 500, { error: 'Something went wrong.', code: 'internal' });
}

// The fields of an item the page needs (nothing internal: no work queue, no epochs).
function publicItem(item) {
  return {
    id: item.id, kind: item.kind, url: item.url, sharedText: item.sharedText, title: item.title,
    category: item.category, priority: item.priority, capturedAt: item.capturedAt, reshares: item.reshares,
  };
}

// createApp({ store, suite, publicUrl, now }) → { init, handle }. init() loads every member and indexes their
// tokens; handle(req, res) is the request handler.
function createApp({ store, suite, publicUrl = '/', now = () => Date.now() }) {
  const tokenIndex = new Map();      // token hash → memberId
  const rate = new Map();            // token hash → { start, count }
  const intakeUrl = new URL('api/intake', new URL(publicUrl, 'http://stash.invalid/')).href.replace('http://stash.invalid', '');

  function init() {
    for (const memberId of store.loadAll()) {
      const state = store.read(memberId);
      if (state.token && state.token.hash) tokenIndex.set(state.token.hash, memberId);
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
    if (req.headers.origin || req.headers['sec-fetch-mode'] === 'navigate') {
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
    if (limited(hash)) {
      req.resume();
      throw new HttpError(429, 'slow_down', 'Too many shares at once. Try again in a minute.');
    }
    const key = req.headers['idempotency-key'];
    if (!key) {
      req.resume();
      throw new HttpError(400, 'key_required', 'Send an Idempotency-Key header with each share.');
    }
    const input = await readCapture(req);
    await store.change(memberId, (draft) => {
      if (!tokenMatches(draft, token)) throw new HttpError(401, 'bad_token', 'That stash token is not valid. Set up the Shortcut again from MyStash.');
      const result = capture(draft, input, { now: now(), key });
      return result.repeat ? unchanged(result) : result;
    });
    sendJson(res, 202, { ok: true, open: publicUrl });
  }

  async function addItem(req, res, memberId) {
    const type = String(req.headers['content-type'] || '').toLowerCase();
    if (!/^application\/json\b/.test(type)) throw new HttpError(415, 'bad_type', 'Send JSON.');
    const input = await readCapture(req);
    const key = req.headers['idempotency-key'] || null;
    const result = await store.change(memberId, (draft) => {
      const r = capture(draft, input, { now: now(), key });
      return r.repeat ? unchanged(r) : r;
    });
    sendJson(res, 201, { outcome: result.outcome, itemId: result.itemId });
  }

  async function replaceToken(res, memberId) {
    const { token, oldHash, newHash } = await store.change(memberId, (draft) => {
      const old = draft.token ? draft.token.hash : null;
      const issued = issueToken(draft, { now: now() });
      return { token: issued, oldHash: old, newHash: draft.token.hash };
    });
    if (oldHash) tokenIndex.delete(oldHash);
    tokenIndex.set(newHash, memberId);
    sendJson(res, 201, { token, intakeUrl });
  }

  function listItems(res, memberId) {
    const state = store.read(memberId);
    const items = state.items.filter((item) => item.state !== 'locker')
      .sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0))
      .map(publicItem);
    sendJson(res, 200, { items, token: state.token ? { issuedAt: state.token.issuedAt } : null });
  }

  async function route(req, res) {
    const { pathname } = new URL(req.url, 'http://stash.invalid');
    if (req.method === 'POST' && pathname === '/api/intake') return intake(req, res);
    const who = suite.gate(req, res, pathname);
    if (!who) return undefined;
    if (req.method === 'GET' && pathname === '/api/health') return sendJson(res, 200, { ok: true });
    if (!who.memberId) return sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
    if (req.method === 'GET' && pathname === '/api/items') return listItems(res, who.memberId);
    if (req.method === 'POST' && pathname === '/api/items') return addItem(req, res, who.memberId);
    if (req.method === 'POST' && pathname === '/api/token') return replaceToken(res, who.memberId);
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

function main(env = process.env) {
  loadEnvFile(path.join(__dirname, '.env'));
  const root = path.resolve(env.MY_STASH_DATA || __dirname);
  const store = createStore({ root });
  const suite = createSuiteIdentity(env);
  const app = createApp({ store, suite, publicUrl: env.APP_PUBLIC_URL || '/' });
  app.init();
  const server = http.createServer(app.handle);
  listen(server, { env, defaultPort: 3015 }, (target) => {
    const where = target.socket ? `unix:${target.socket}` : `http://${target.host}:${target.port}`;
    console.log(`MyStash listening on ${where} (${suite.mode} identity)`);
  });
  return server;
}

if (require.main === module) main();

module.exports = { createApp, readCapture, MAX_BODY, RATE };
