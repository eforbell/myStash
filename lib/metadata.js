'use strict';

// Reading what a shared page says about itself (docs/plan.md, "Links"): oEmbed where the site has it (X posts,
// YouTube), otherwise Open Graph and Twitter Card tags, then <title> and the description meta. Only the head of the
// page is read, with plain parsing (no scripts run, nothing else fetched). Every value is capped and stored as text.

const TITLE_MAX = 300;
const DESCRIPTION_MAX = 500;
const SITE_MAX = 100;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) { const n = parseInt(lower.slice(2), 16); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole; }
    if (lower.startsWith('#')) { const n = parseInt(lower.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole; }
    return Object.hasOwn(ENTITIES, lower) ? ENTITIES[lower] : whole;
  });
}

// Every scan here is bounded: hostile HTML (unclosed tags, endless attribute names) must never make a regex
// backtrack across a whole page, because this runs in the server's one thread.
const HEAD_MAX = 512 * 1024;
const TAG_MAX = 4096;

// Plain text: entities decoded, tags dropped, whitespace collapsed, control and direction-changing characters
// gone (a title can't pretend to say something else), lone surrogates gone, capped without splitting a character.
function clean(value, max) {
  if (value == null) return null;
  const text = decodeEntities(String(value).slice(0, max * 8).replace(/<[^<>]{0,1024}>/g, ' '))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : text;
}

function attributes(tag) {
  const attrs = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]{0,63})\s{0,8}=\s{0,8}("([^"]{0,4096})"|'([^']{0,4096})'|([^\s"'>]{1,4096}))/g)) {
    attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

function decode(buffer, label) {
  try { return new TextDecoder(label).decode(buffer); } catch { return new TextDecoder('utf-8').decode(buffer); }
}

// From HTML: { title, description, site, image } (each may be null). The charset is taken from the page's own
// meta when the response didn't say; only utf-8 and latin1 are decoded, anything else as utf-8.
function fromHtml(buffer, contentType = '') {
  const bytes = buffer.subarray(0, HEAD_MAX);
  const declared = /charset=([\w-]{1,40})/i.exec(contentType);
  const meta = /<meta[^<>]{0,512}charset=["']?([\w-]{1,40})/i.exec(bytes.subarray(0, 4096).toString('latin1'));
  const text = decode(bytes, ((declared && declared[1]) || (meta && meta[1]) || 'utf-8').toLowerCase());
  const lower = text.toLowerCase();
  const end = lower.indexOf('</head');
  const head = end < 0 ? text : text.slice(0, end);
  const headLower = end < 0 ? lower : lower.slice(0, end);
  const props = {};
  // The next '>' is remembered, so many tags waiting on one far-away '>' don't each search for it again.
  let close = -1;
  for (let at = headLower.indexOf('<meta'); at >= 0; at = headLower.indexOf('<meta', at + 5)) {
    if (close < at) close = headLower.indexOf('>', at);
    if (close < 0) break;   // no '>' anywhere after: nothing further can be a tag
    if (close - at > TAG_MAX) continue;
    const a = attributes(head.slice(at, close + 1));
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content != null && !Object.hasOwn(props, key)) props[key] = a.content;
  }
  let titleText = null;
  const open = headLower.indexOf('<title');
  if (open >= 0) {
    const start = headLower.indexOf('>', open);
    const stop = start < 0 ? -1 : headLower.indexOf('</title', start);
    if (start >= 0 && stop > start && stop - start <= TAG_MAX) titleText = head.slice(start + 1, stop);
  }
  return {
    title: clean(props['og:title'] || props['twitter:title'] || titleText, TITLE_MAX),
    description: clean(props['og:description'] || props['twitter:description'] || props.description, DESCRIPTION_MAX),
    site: clean(props['og:site_name'] || props['application-name'], SITE_MAX),
    image: /^https?:\/\//i.test(props['og:image'] || '') ? props['og:image'].slice(0, 2048) : null,
  };
}

// Sites whose pages need a login or JavaScript, so their public oEmbed endpoint is asked instead.
function oembedFor(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^(www|mobile|m)\./, '');
  if ((host === 'x.com' || host === 'twitter.com') && /\/status(es)?\/\d+/.test(u.pathname)) {
    return { kind: 'post', endpoint: `https://publish.x.com/oembed?omit_script=1&dnt=1&url=${encodeURIComponent(url)}` };
  }
  if (host === 'youtube.com' || host === 'youtu.be' || host === 'music.youtube.com') {
    return { kind: 'video', endpoint: `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}` };
  }
  return null;
}

// From an oEmbed JSON answer: a post's text (from its blockquote) or a video's title, and the author.
function fromOembed(json, kind) {
  if (!json || typeof json !== 'object') return null;
  if (kind === 'post') {
    const quote = /<p[^<>]{0,256}>([^]{0,4096}?)<\/p>/i.exec(String(json.html || '').slice(0, 16384));
    const text = quote ? clean(quote[1].replace(/<br\s*\/?>/gi, ' '), DESCRIPTION_MAX) : null;
    const author = clean(json.author_name, SITE_MAX);
    if (!text && !author) return null;
    return {
      title: text ? clean(`${author ? `${author}: ` : ''}${text}`, TITLE_MAX) : clean(`Post by ${author}`, TITLE_MAX),
      description: text,
      site: 'X',
      image: null,
    };
  }
  const title = clean(json.title, TITLE_MAX);
  if (!title) return null;
  return { title, description: json.author_name ? clean(`by ${json.author_name}`, DESCRIPTION_MAX) : null, site: clean(json.provider_name || 'YouTube', SITE_MAX), image: null };
}

module.exports = { fromHtml, fromOembed, oembedFor, clean, decodeEntities, TITLE_MAX, DESCRIPTION_MAX };
