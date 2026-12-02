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

// Plain text: entities decoded, tags dropped, whitespace collapsed, control characters gone, capped.
function clean(value, max) {
  if (value == null) return null;
  const text = decodeEntities(String(value).replace(/<[^>]*>/g, ' '))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function attributes(tag) {
  const attrs = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

// From HTML: { title, description, site, image } (each may be null). The charset is taken from the page's own
// meta when the response didn't say; only utf-8 and latin1 are decoded, anything else as utf-8.
function fromHtml(buffer, contentType = '') {
  const declared = /charset=([\w-]+)/i.exec(contentType);
  let text = buffer.toString('latin1');
  const meta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(text.slice(0, 4096));
  const charset = ((declared && declared[1]) || (meta && meta[1]) || 'utf-8').toLowerCase();
  if (!/^(iso-8859-1|latin1|windows-1252)$/.test(charset)) text = buffer.toString('utf8');
  const head = (/<head[\s>][\s\S]*?<\/head>/i.exec(text) || [text.slice(0, 200000)])[0];
  const props = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content != null && !Object.hasOwn(props, key)) props[key] = a.content;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  return {
    title: clean(props['og:title'] || props['twitter:title'] || (titleTag && titleTag[1]), TITLE_MAX),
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
    const quote = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(String(json.html || ''));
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
