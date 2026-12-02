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

// An apostrophe can be part of a URL (`?q=can't`); one that closes a quote is trimmed off the end.
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"`]+/gi;
const CLOSERS = { ')': '(', ']': '[' };

function count(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}

// Sentence punctuation after a URL in running text: trailing . , ; : ! ? and quotes, and a closing bracket that
// doesn't close one opened inside the URL (so Wikipedia's Fish_(food) and an IPv6 [2001:db8::1] keep theirs).
// Bracket counts are taken once and updated as characters come off, so a long run of brackets stays linear.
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
  const pattern = new RegExp(URL_IN_TEXT.source, 'gi');
  for (let match = pattern.exec(whole); match; match = pattern.exec(whole)) {
    let raw = match[0];
    // A URL opened by a single quote ends at the first quote that closes it: one followed by the end, a space or a
    // separator. Apostrophes inside it (`can't`) are followed by letters, so they stay. Scanning resumes right
    // after the cut, so 'https://a','https://b' gives both URLs.
    if (whole[match.index - 1] === "'" || whole[match.index - 1] === '‘') {
      const closing = /['’](?=$|[\s,;)\]])/.exec(raw);
      if (closing) {
        raw = raw.slice(0, closing.index);
        pattern.lastIndex = match.index + raw.length + 1;
      }
    }
    const candidate = trimTrailing(raw);
    const parsed = canonicalUrl(candidate);
    if (parsed) found.push({ ...parsed, match: candidate });
  }
  return found;
}

module.exports = { canonicalUrl, urlsInText };
