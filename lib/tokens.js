'use strict';

// Stash tokens (docs/plan.md, "Intake auth"). Each member has at most one. The stash keeps only its SHA-256 hash,
// so a token is shown once, when it is issued, and can be replaced but never shown again. A token can only add to
// its member's stash (the intake route); it reads nothing.

const crypto = require('crypto');

const PREFIX = 'ms1_';
const TOKEN = /^ms1_[A-Za-z0-9_-]{43}$/;

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// issueToken(state, { now }) → the new token. Replaces any earlier one in state (a store draft).
function issueToken(state, { now = Date.now() } = {}) {
  const token = PREFIX + crypto.randomBytes(32).toString('base64url');
  state.token = { hash: hashToken(token), issuedAt: new Date(now).toISOString() };
  return token;
}

// Whether a presented token is well-formed (cheap check before any lookup).
const wellFormed = (token) => typeof token === 'string' && TOKEN.test(token);

// Whether a presented token is this member's current one. Compares hashes in constant time.
function tokenMatches(state, token) {
  if (!wellFormed(token) || !state.token || typeof state.token.hash !== 'string') return false;
  const presented = Buffer.from(hashToken(token), 'hex');
  const stored = Buffer.from(state.token.hash, 'hex');
  return stored.length === presented.length && crypto.timingSafeEqual(stored, presented);
}

module.exports = { issueToken, tokenMatches, hashToken, wellFormed };
