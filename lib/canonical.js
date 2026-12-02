'use strict';

// The dedup key (docs/plan.md, "The item"). Deliberately cautious: merging two different pages is worse than
// keeping a duplicate. This is the slice-1 version: only parameters that are tracking everywhere are dropped. Per-site
// rules (x.com/twitter.com, youtu.be, www./m. folding, tracking fragments) arrive with the metadata slice.

const TRACKING_PARAM = /^(?:utm_[a-z0-9_]+|fbclid|gclid|mc_cid|mc_eid)$/i;
const MAX_URL = 4096;

function decodedName(component) {
  const name = component.split('=', 1)[0].replace(/\+/g, ' ');
  try { return decodeURIComponent(name); } catch { return name; }
}

// canonicalUrl(text) → { url, key } for an http(s) URL, or null. `url` is the URL exactly as shared (kept and used
// to open it); `key` is what two shares must agree on to count as the same item.
function canonicalUrl(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > MAX_URL) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || !url.hostname) return null;
  // Origin and path come from the parser: it lower-cases the host, drops a default port and resolves dot segments.
  // The query and fragment come from the text **as typed**, because the parser re-encodes some characters
  // (`can't` becomes `can%27t`). The query is filtered component by component, keeping every other component's
  // spelling and order exactly: `?flag` and `?flag=`, or `%FF` and `%FE`, stay different. In a valid URL the first
  // `?` before any `#` starts the query.
  const hash = raw.indexOf('#');
  const beforeHash = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = hash < 0 ? '' : raw.slice(hash);
  const question = beforeHash.indexOf('?');
  const query = question < 0 ? '' : beforeHash.slice(question + 1);
  const kept = query.split('&').filter((c) => c !== '' && !TRACKING_PARAM.test(decodedName(c)));
  const key = `${url.origin}${url.pathname}${kept.length ? `?${kept.join('&')}` : ''}${fragment}`;
  return { url: raw, key };
}

// Finding URLs in shared text. The rules are few and positional, on purpose: each URL is read once, never
// shortened into a different URL, and an oversized one is rejected, never cut down.
//
//   1. Split the text into pieces at whitespace and at characters that never belong to a URL here (< > " `).
//      A piece that is itself a quoted list ('https://a','https://b': it starts with a quote) is split at each
//      quote-separator-quote that starts another URL, and only outside every bracket, so a list inside a URL's
//      own query (?q=('https://a','https://b')) is never split.
//   2. In each piece, the URL runs from `http(s)://` to the end of the piece. Whatever sits just before it
//      (quotes, brackets) are its wrappers.
//   3. From the end, trim: sentence punctuation (. , ; : ! ?), quote marks, and a closing bracket that doesn't
//      pair with one inside the URL (pairing is positional, so a stray `)` earlier doesn't matter).
//   4. Anything longer than MAX_URL before trimming is rejected whole.
//
// Text that is nothing but one URL is taken exactly as it is (sentence punctuation included): the person shared
// just that link.

const MAX_TEXT = 256 * 1024;
const PIECE = /[^\s<>"`]+/g;
const URL_START = /https?:\/\//i;
const SENTENCE = /[.,;:!?]/;
const QUOTE = /['’‘”“]/;
const OPEN = { ')': '(', ']': '[' };

// For each closing bracket in text, whether it pairs with an opener before it (per bracket type, clamped at 0).
function pairedClosers(text) {
  const depth = { '(': 0, '[': 0 };
  const paired = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(' || c === '[') depth[c] += 1;
    else if (OPEN[c] && depth[OPEN[c]] > 0) { depth[OPEN[c]] -= 1; paired[i] = 1; }
  }
  return paired;
}

function trimTrailing(candidate) {
  const paired = pairedClosers(candidate);
  let end = candidate.length;
  for (;;) {
    const last = candidate[end - 1];
    if (last === undefined) return '';
    if (SENTENCE.test(last) || QUOTE.test(last) || (OPEN[last] && !paired[end - 1])) end -= 1;
    else return candidate.slice(0, end);
  }
}

function urlFromPiece(piece) {
  const start = piece.search(URL_START);
  if (start < 0) return null;
  const candidate = piece.slice(start);
  if (candidate.length > MAX_URL) return null;
  const trimmed = trimTrailing(candidate);
  const parsed = canonicalUrl(trimmed);
  return parsed ? { ...parsed, match: trimmed } : null;
}

// Splits a piece that starts with a quote into its quoted list items, at depth-0 quote-separator-quote boundaries
// that start another URL. Any other piece is one item. When a boundary sits inside a bracket that never closes,
// the piece is ambiguous (an unmatched `(` in one item, or a list inside one URL?) and is rejected: no items.
function listItems(piece) {
  if (!/^['‘]https?:\/\//i.test(piece)) return [piece];
  const items = [];
  const depth = { '(': 0, '[': 0 };
  let inner = 0;
  let from = 0;
  for (let i = 0; i < piece.length; i += 1) {
    const c = piece[i];
    if (c === '(' || c === '[') depth[c] += 1;
    else if (OPEN[c] && depth[OPEN[c]] > 0) depth[OPEN[c]] -= 1;
    else if ((c === ',' || c === ';') && /['’]/.test(piece[i - 1] || '') && /^['‘]https?:\/\//i.test(piece.slice(i + 1, i + 10))) {
      if (depth['('] === 0 && depth['['] === 0) {
        items.push(piece.slice(from, i));
        from = i + 1;
      } else {
        inner += 1;
      }
    }
  }
  if (inner > 0 && (depth['('] > 0 || depth['['] > 0)) return [];
  items.push(piece.slice(from));
  return items;
}

// The http(s) URLs in shared text, in order.
function urlsInText(text) {
  const raw = String(text ?? '');
  if (raw.length > MAX_TEXT) return [];
  const whole = raw.trim();
  if (!whole) return [];
  if (/^https?:\/\/[^\s<>"`]+$/i.test(whole)) {
    if (whole.length > MAX_URL) return [];
    const parsed = canonicalUrl(whole);
    if (parsed) return [{ ...parsed, match: whole }];
  }
  const found = [];
  for (const [piece] of whole.matchAll(PIECE)) {
    for (const part of listItems(piece)) {
      const url = urlFromPiece(part);
      if (url) found.push(url);
    }
  }
  return found;
}

module.exports = { canonicalUrl, urlsInText };
