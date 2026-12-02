'use strict';

// The dedup key (docs/plan.md, "The item"). Deliberately cautious: merging two different pages is worse than
// keeping a duplicate. This is the slice-1 version: only parameters that are tracking everywhere are dropped. Per-site
// rules (x.com/twitter.com, youtu.be, www./m. folding, tracking fragments) arrive with the metadata slice.

const TRACKING_PARAM = /^(?:utm_[a-z0-9_]+|fbclid|gclid|mc_cid|mc_eid)$/i;
const MAX_URL = 4096;

// canonicalUrl(text) → { url, key } for an http(s) URL, or null. `url` is the URL as shared (kept and used to open
// it); `key` is what two shares must agree on to count as the same item.
function canonicalUrl(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > MAX_URL) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || !url.hostname) return null;
  const shared = url.href;
  // URL already lower-cases the host and drops a default port. Parameter order is kept: reordering never merges
  // different resources, but some sites do read it.
  const kept = [...url.searchParams].filter(([name]) => !TRACKING_PARAM.test(name));
  url.search = kept.length ? new URLSearchParams(kept).toString() : '';
  return { url: shared, key: url.href };
}

// The http(s) URLs in shared text, in order, with the punctuation that usually trails them in a sentence removed.
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi;
function urlsInText(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(URL_IN_TEXT)) {
    let candidate = match[0];
    // Trailing ) only when it doesn't close a ( inside the URL (Wikipedia-style links keep theirs).
    while (/[.,;:!?\]'"”’]$/.test(candidate) || (candidate.endsWith(')') && count(candidate, '(') < count(candidate, ')'))) {
      candidate = candidate.slice(0, -1);
    }
    const parsed = canonicalUrl(candidate);
    if (parsed) found.push({ ...parsed, match: candidate });
  }
  return found;
}

function count(text, ch) {
  let n = 0;
  for (const c of text) if (c === ch) n += 1;
  return n;
}

module.exports = { canonicalUrl, urlsInText };
