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

// Where a URL can start in running text. Its end is found by scanning forward (see urlsInText).
const URL_START = /\bhttps?:\/\//gi;
// Characters that always end a URL in running text.
const HARD_END = /[\s<>"`]/;
const CLOSERS = { ')': '(', ']': '[' };

function count(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}

// Sentence punctuation after a URL in running text: trailing . , ; : ! ? and quotes, and a closing bracket that
// doesn't close one opened inside the URL (so Wikipedia's Fish_(food) and an IPv6 [2001:db8::1] keep theirs).
// Bracket counts are taken once and updated as characters come off, so a long run of brackets stays linear.
// Whether a quote at `at - 1` closes a quoted URL: followed by the end, a space or a separator, or by sentence
// punctuation that is itself followed by the end or a space ('https://x'. or 'https://x'?).
function closesQuote(text, at) {
  if (at >= text.length || /[\s,;)\]]/.test(text[at])) return true;
  return /[.!?:]/.test(text[at]) && (at + 1 >= text.length || /\s/.test(text[at + 1]));
}

function trimTrailing(candidate) {
  const counts = { '(': count(candidate, '('), ')': count(candidate, ')'), '[': count(candidate, '['), ']': count(candidate, ']') };
  let end = candidate.length;
  for (;;) {
    const last = candidate[end - 1];
    if (last !== undefined && /[.,;:!?'"”’]/.test(last)) end -= 1;
    else if (CLOSERS[last] && counts[CLOSERS[last]] < counts[last]) { counts[last] -= 1; end -= 1; }
    else return candidate.slice(0, end);
  }
}

// The http(s) URLs in shared text, in order. Text that is nothing but one valid URL (with none of the characters
// that end a URL in running text) is taken exactly as it is; anything else goes through extraction.
const STANDALONE = /^https?:\/\/[^\s<>"`]+$/i;
function urlsInText(text) {
  const whole = String(text ?? '').trim();
  if (STANDALONE.test(whole)) {
    const parsed = canonicalUrl(whole);
    if (parsed) return [{ ...parsed, match: whole }];
  }
  const found = [];
  const starts = new RegExp(URL_START.source, 'gi');
  for (let match = starts.exec(whole); match; match = starts.exec(whole)) {
    // One forward scan per URL, so the whole text is read once. A URL opened by a single quote ends at the quote
    // that closes it: outside any bracket the URL opened, and followed by the end, a space or a separator.
    // Apostrophes inside it (`can't`) are followed by letters, and quotes inside its own brackets
    // (`('Milk','Cheese')`) are at depth > 0, so both stay.
    const quoted = whole[match.index - 1] === "'" || whole[match.index - 1] === '‘';
    // Each bracket type has its own depth, so a `]` never closes a `(`. A scan never goes past MAX_URL characters
    // (no longer URL is accepted anyway), which keeps the whole text linear and stops one URL swallowing the rest.
    const depth = { '(': 0, '[': 0 };
    const limit = Math.min(whole.length, match.index + MAX_URL + 1);
    let firstQuote = -1;
    let end = match.index;
    let closed = false;
    let runEnd = 0;
    for (; end < limit; end += 1) {
      const c = whole[end];
      if (HARD_END.test(c)) break;
      if (c === '(' || c === '[') depth[c] += 1;
      else if (c === ')' && depth['('] > 0) depth['('] -= 1;
      else if (c === ']' && depth['['] > 0) depth['['] -= 1;
      else if (quoted && (c === "'" || c === '’') && closesQuote(whole, end + 1)) {
        if (firstQuote < 0) firstQuote = end;
        if (depth['('] === 0 && depth['['] === 0) { closed = true; break; }
      }
    }
    // Still going at the cap: read on to the run's real end (once; scanning resumes after it). If what remains once
    // trailing punctuation is trimmed fits, it was punctuation; otherwise the URL is too long and is skipped whole,
    // never cut down into a shorter URL that would be accepted.
    if (end === limit && end < whole.length && !HARD_END.test(whole[end]) && !(quoted && !closed && firstQuote >= 0)) {
      while (end < whole.length && !HARD_END.test(whole[end])) end += 1;
      runEnd = end;
      starts.lastIndex = end;
      const trimmed = trimTrailing(whole.slice(match.index, end));
      if (trimmed.length > MAX_URL) continue;
      end = match.index + trimmed.length;
    }
    // A quoted URL with an unmatched bracket never reaches depth 0: it ends at the first quote that could close it.
    if (quoted && !closed && firstQuote >= 0) end = firstQuote;
    starts.lastIndex = Math.max(end, runEnd, match.index + match[0].length);
    const candidate = trimTrailing(whole.slice(match.index, end));
    const parsed = canonicalUrl(candidate);
    if (parsed) found.push({ ...parsed, match: candidate });
  }
  return found;
}

module.exports = { canonicalUrl, urlsInText };
