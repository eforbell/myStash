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
  // The parser has already lower-cased the host and dropped a default port. The query is filtered component by
  // component, keeping every other component's spelling and order exactly: `?flag` and `?flag=`, or `%FF` and
  // `%FE`, stay different.
  const components = url.search.replace(/^\?/, '').split('&').filter((c) => c !== '');
  const kept = components.filter((c) => !TRACKING_PARAM.test(decodedName(c)));
  url.search = kept.length ? `?${kept.join('&')}` : '';
  return { url: raw, key: url.href };
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const CLOSERS = { ')': '(', ']': '[' };

function count(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}

// Sentence punctuation after a URL in running text: trailing . , ; : ! ? and quotes, and a closing bracket that
// doesn't close one opened inside the URL (so Wikipedia's Fish_(food) and an IPv6 [2001:db8::1] keep theirs).
function trimTrailing(candidate) {
  let out = candidate;
  for (;;) {
    const last = out.slice(-1);
    if (/[.,;:!?'"”’]/.test(last)) out = out.slice(0, -1);
    else if (CLOSERS[last] && count(out, CLOSERS[last]) < count(out, last)) out = out.slice(0, -1);
    else return out;
  }
}

// The http(s) URLs in shared text, in order. Text that is nothing but one URL is taken exactly as it is.
function urlsInText(text) {
  const whole = String(text ?? '').trim();
  if (/^https?:\/\/\S+$/i.test(whole)) {
    const parsed = canonicalUrl(whole);
    return parsed ? [{ ...parsed, match: whole }] : [];
  }
  const found = [];
  for (const match of whole.matchAll(URL_IN_TEXT)) {
    const candidate = trimTrailing(match[0]);
    const parsed = canonicalUrl(candidate);
    if (parsed) found.push({ ...parsed, match: candidate });
  }
  return found;
}

module.exports = { canonicalUrl, urlsInText };
