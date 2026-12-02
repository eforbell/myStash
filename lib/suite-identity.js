'use strict';

// Suite identity (docs/plan.md, "Intake auth"; Home Base Feature-10). SOVEREIGN_AUTH_MODE picks how MyStash knows
// who is asking: 'local' (development, and every install's start) treats everyone as one member, 'local';
// 'tailnet' takes the household member nginx names, looked up in the directory snapshot Home Base publishes.
//
// Every member with access gets their own private stash, kids included, and every write is to the asker's own
// stash, so there is no parent-only route. MyStash holds private PDFs and reading history, so it runs on its own
// hostname with resource isolation on, like Pulse and Helm.
//
// The token route (POST /api/intake) never reaches this gate: server.js answers it first, by token alone.

const { createIdentity, createRequestGuard, createSnapshotReader, guardHttp } = require('sovereign-auth');

const APP_ID = 'my-stash';
const LOCAL_MEMBER = 'local';

// Requests that need no member: Home Base's health probe (it comes over the socket without identity headers) and
// the page's static files (scripts, styles, icons: never data). The page itself and the API go through the gate.
const OPEN_PATHS = new Set(['/api/health']);
const ASSET_PATH = /^\/[\w.-]+\.(?:css|js|svg|png|ico|webmanifest)$/;

// SOVEREIGN_HOMEBASE_UID: the owner Home Base gives its directory snapshot. Never root.
function homeBaseUid(value) {
  const text = String(value ?? '').trim();
  const uid = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : NaN;
  if (!(uid < 4294967295)) throw new Error(`SOVEREIGN_HOMEBASE_UID must be the Home Base user's uid, not '${text}'`);
  return uid;
}

// The origin every write must come from in tailnet mode: the address Home Base publishes the app at.
function publicOrigin(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { url = null; }
  if (!url || url.protocol !== 'https:') throw new Error(`tailnet mode needs APP_PUBLIC_URL, the app's https address, not '${value ?? ''}'`);
  return url.origin;
}

const REFUSALS = {
  directory: {
    status: 503,
    title: "MyStash can't check who you are right now",
    text: "It couldn't read the household directory from Home Base. Try again in a minute, and if this keeps happening, tell whoever runs Home Base.",
  },
  not_member: {
    status: 403,
    title: "MyStash doesn't know you yet",
    text: 'Ask whoever runs Home Base to give you access to MyStash.',
  },
  // Local mode is for development. Under Home Base (on its socket) it would make everyone on the tailnet one
  // member, so nothing but health answers until household sign-in is on.
  needs_sign_in: {
    status: 403,
    title: 'MyStash needs household sign-in',
    text: 'Whoever runs Home Base: turn on household sign-in for MyStash on the Network page. Until then MyStash keeps your stash closed.',
  },
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function askPage({ title, text }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MyStash</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
    font: 16px/1.5 system-ui, -apple-system, sans-serif; background: #faf8f4; color: #1a1a18; }
  main { max-width: 28rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
  p { margin: 0; color: #5c5a52; }
  @media (prefers-color-scheme: dark) { body { background: #141310; color: #eae6da; } p { color: #a8a399; } }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body>
</html>
`;
}

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const isApiPath = (pathname) => /^\/api(?:\/|$)/i.test(pathname);

// createSuiteIdentity(env) checks the configuration once, at startup: an unknown mode, or tailnet mode off the app's
// socket or without Home Base's uid and the public address, refuses to start (it never starts open by mistake).
// gate(req, res, pathname) returns { memberId, name } for a member, { open: true } for an open path, or null after
// answering the request itself.
function createSuiteIdentity(env = process.env, { reader } = {}) {
  const mode = env.SOVEREIGN_AUTH_MODE === undefined ? 'local' : env.SOVEREIGN_AUTH_MODE;
  const tailnet = String(mode).trim() === 'tailnet';
  const snapshotReader = tailnet ? reader || createSnapshotReader({ homeBaseUid: homeBaseUid(env.SOVEREIGN_HOMEBASE_UID) }) : null;
  const identity = createIdentity({ appId: APP_ID, mode, listen: env.SOVEREIGN_LISTEN, reader: snapshotReader });
  // In tailnet mode a member's identity rides on every request, like a cookie, so a write is accepted only as JSON
  // from MyStash's own origin, and resource isolation refuses cross-site reads (wire contract, section 4.2).
  const guardRequest = tailnet
    ? guardHttp(createRequestGuard({ origin: publicOrigin(env.APP_PUBLIC_URL), isolate: true }), { mode: 'enforce' })
    : () => true;
  const underHomeBase = !tailnet && env.SOVEREIGN_LISTEN !== undefined;

  function refuse(res, pathname, refusal, code) {
    if (isApiPath(pathname)) send(res, refusal.status, 'application/json; charset=utf-8', JSON.stringify({ error: refusal.title, code }));
    else send(res, refusal.status, 'text/html; charset=utf-8', askPage(refusal));
    return null;
  }

  // Local development: a write must come from the same host it is sent to (when the browser says where it came
  // from), so another site can't drive a stash on a developer's machine.
  function localWriteAllowed(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try { return new URL(origin).host === String(req.headers.host || ''); } catch { return false; }
  }

  function gate(req, res, pathname) {
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && OPEN_PATHS.has(pathname)) return { open: true };
    if (underHomeBase) return refuse(res, pathname, REFUSALS.needs_sign_in, 'needs_household_sign_in');
    if (!tailnet) {
      if (reading && ASSET_PATH.test(pathname)) return { open: true };
      if (!reading && !localWriteAllowed(req)) {
        send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: 'Writes come from this address only.', code: 'cross_origin' }));
        return null;
      }
      return { memberId: LOCAL_MEMBER, name: 'You', local: true };
    }
    if (reading && ASSET_PATH.test(pathname)) return { open: true };
    if (!guardRequest(req, res)) return null;
    const isApi = isApiPath(pathname);
    // The API is for MyStash's own page, which never links to it: a navigation to it is refused.
    if (isApi && req.headers['sec-fetch-mode'] === 'navigate') {
      send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: "This address is only for MyStash's own page.", code: 'not_a_page' }));
      return null;
    }
    const { member, reason } = identity.identify(req.headers);
    if (!member) return refuse(res, pathname, REFUSALS[reason === 'no_snapshot' ? 'directory' : 'not_member'], reason);
    return { memberId: member.memberId, name: member.name };
  }

  // For the token route: may this member still use MyStash? 'yes', 'no' (disabled, or access removed), or
  // 'unknown' (the directory can't be read). Local mode has no directory: 'yes'.
  function memberStatus(memberId) {
    if (!tailnet) return 'yes';
    const state = snapshotReader.current();
    if (!state || !state.ok) return 'unknown';
    const member = state.snapshot.members.find((m) => m.memberId === memberId);
    return member && member.status === 'active' && member.apps.includes(APP_ID) ? 'yes' : 'no';
  }

  return { mode: identity.mode, tailnet, underHomeBase, identity, gate, memberStatus };
}

module.exports = { APP_ID, LOCAL_MEMBER, createSuiteIdentity, homeBaseUid, publicOrigin };
