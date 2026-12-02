'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { canonicalUrl, urlsInText } = require('../lib/canonical');

test('tracking parameters are dropped from the key, and the shared URL is kept as it was', () => {
  const shared = 'https://Example.com:443/story?id=7&utm_source=x&utm_Medium=y&fbclid=abc&gclid=1&mc_cid=2&mc_eid=3#part-2';
  assert.deepEqual(canonicalUrl(`  ${shared}\n`), { url: shared, key: 'https://example.com/story?id=7#part-2' });
});

test('two shares of one page agree on the key; different pages do not', () => {
  const a = canonicalUrl('https://example.com/a?utm_campaign=z');
  const b = canonicalUrl('https://EXAMPLE.com/a');
  assert.equal(a.key, b.key);
  // Cautious: other parameters, fragments, www. and paths all keep pages apart in slice 1.
  for (const other of ['https://example.com/a?ref=z', 'https://example.com/a#x', 'https://www.example.com/a', 'https://example.com/a/', 'http://example.com/a']) {
    assert.notEqual(canonicalUrl(other).key, a.key, other);
  }
});

test('parameter order is kept', () => {
  assert.equal(canonicalUrl('https://example.com/?b=2&utm_x=1&a=1').key, 'https://example.com/?b=2&a=1');
});

test('only plain http(s) URLs are accepted', () => {
  for (const bad of ['', '   ', 'example.com', 'ftp://example.com/x', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd',
    'https://user:pass@example.com/', `https://example.com/${'a'.repeat(5000)}`, null, undefined]) {
    assert.equal(canonicalUrl(bad), null, String(bad).slice(0, 40));
  }
});

test('URLs are found in shared text, without the punctuation that ends a sentence', () => {
  const text = 'Read this (https://example.com/a?utm_source=t). Also “https://en.wikipedia.org/wiki/Fish_(food)”, ok!';
  assert.deepEqual(urlsInText(text).map((u) => u.key), [
    'https://example.com/a',
    'https://en.wikipedia.org/wiki/Fish_(food)',
  ]);
  assert.deepEqual(urlsInText('no links here'), []);
  assert.deepEqual(urlsInText('ftp://x.example and javascript:void(0)'), []);
});

test('every other query component keeps its exact spelling', () => {
  const key = (u) => canonicalUrl(u).key;
  assert.notEqual(key('https://example.com/?flag'), key('https://example.com/?flag='));
  assert.notEqual(key('https://example.com/?q=%FF'), key('https://example.com/?q=%FE'));
  assert.equal(key('https://example.com/?a=1+2&b=%20x&utm_source=z'), 'https://example.com/?a=1+2&b=%20x');
  // Tracking names are recognized however they are spelled, and an undecodable name is kept.
  assert.equal(key('https://example.com/?utm%5Fsource=z&%E0=1'), 'https://example.com/?%E0=1');
  assert.equal(key('https://example.com/?&&a=1&&'), 'https://example.com/?a=1');
});

test('brackets and standalone URLs are kept whole', () => {
  assert.deepEqual(urlsInText('see https://[2001:db8::1]/x and https://[2001:db8::2]').map((u) => u.match),
    ['https://[2001:db8::1]/x', 'https://[2001:db8::2]']);
  assert.deepEqual(urlsInText('  https://example.com/wow!  ').map((u) => u.match), ['https://example.com/wow!']);
  assert.deepEqual(urlsInText('wow: https://example.com/wow!').map((u) => u.match), ['https://example.com/wow']);
  assert.deepEqual(urlsInText('[https://example.com/a]').map((u) => u.match), ['https://example.com/a']);
});

test('the query and fragment are keyed as typed, not as the parser re-encodes them', () => {
  const key = (u) => canonicalUrl(u).key;
  assert.notEqual(key("https://example.com/?q=can't"), key('https://example.com/?q=can%27t'));
  assert.equal(key("https://Example.com/a/../b?q=can't&utm_source=x#Top"), "https://example.com/b?q=can't#Top");
  assert.equal(key('https://example.com/p#frag?not=query'), 'https://example.com/p#frag?not=query');
});

test('markup never becomes part of a standalone URL', () => {
  assert.deepEqual(urlsInText('https://example.com/guide</p>').map((u) => u.match), ['https://example.com/guide']);
  assert.deepEqual(urlsInText('https://example.com</p>').map((u) => u.match), ['https://example.com']);
});

test('a run longer than the limit is rejected quickly, never trimmed into a URL', () => {
  const text = `see https://example.com/${']'.repeat(20000)} and https://example.com/b`;
  const started = process.hrtime.bigint();
  assert.deepEqual(urlsInText(text).map((u) => u.match), ['https://example.com/b']);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 50, 'under 50 ms');
});

test('apostrophes inside a URL are kept; one closing a quote is not', () => {
  assert.deepEqual(urlsInText("https://example.com/?q=can't").map((u) => u.match), ["https://example.com/?q=can't"]);
  assert.deepEqual(urlsInText("https://example.com/rock'n'roll").map((u) => u.match), ["https://example.com/rock'n'roll"]);
  assert.deepEqual(urlsInText("he said 'https://example.com/?q=can't' twice").map((u) => u.match), ["https://example.com/?q=can't"]);
  assert.deepEqual(urlsInText("https://example.com/?q=can't</p>").map((u) => u.match), ["https://example.com/?q=can't"]);
});

test('single-quoted URLs end at their closing quote; a quoted list without spaces is ambiguous', () => {
  assert.deepEqual(urlsInText("'https://example.com/a', 'https://example.com/b'").map((u) => u.match),
    ['https://example.com/a', 'https://example.com/b']);
  assert.deepEqual(urlsInText("'https://example.com/a','https://example.com/b'"), []);
  assert.deepEqual(urlsInText("‘https://example.com/?q=can't’ and 'https://example.com/c'.").map((u) => u.match),
    ["https://example.com/?q=can't", 'https://example.com/c']);
});

test("quotes inside a quoted URL's own brackets don't end it", () => {
  const url = "https://example.com/Products?$filter=Name%20in%20('Milk','Cheese')";
  assert.deepEqual(urlsInText(`'${url}'`).map((u) => u.match), [url]);
  assert.deepEqual(urlsInText(`see '${url}', then 'https://example.com/b'`).map((u) => u.match), [url, 'https://example.com/b']);
});

test('a long list of quoted URLs is read in linear time', () => {
  const spaced = Array.from({ length: 4000 }, (_, i) => `'https://example.com/${i}'`).join(', ');
  const tight = Array.from({ length: 4000 }, (_, i) => `'https://example.com/${i}'`).join(',');
  const started = process.hrtime.bigint();
  const found = urlsInText(spaced);
  assert.equal(found.length, 4000);
  assert.equal(found[3999].match, 'https://example.com/3999');
  assert.deepEqual(urlsInText(tight), [], 'no spaces: ambiguous');
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 100, 'both in under 100 ms');
});

test('a quoted list whose boundaries hide inside an unclosed bracket is rejected, never guessed', () => {
  assert.deepEqual(urlsInText("'https://example.com/search?q=(','https://example.org/next'"), []);
  assert.deepEqual(urlsInText("'https://example.com/search?q=(', 'https://example.org/next'").map((u) => u.match),
    ['https://example.com/search?q=(', 'https://example.org/next']);
  assert.deepEqual(urlsInText("'https://example.com/p?f=('Milk]','Cheese')'").map((u) => u.match),
    ["https://example.com/p?f=('Milk]','Cheese')"]);
});

test('a URL longer than the limit is rejected, never cut down to a shorter one', () => {
  const long = `https://example.com/${'a'.repeat(4096 - 'https://example.com/'.length)}`;
  for (const text of [`${long}?id=7`, `see ${long}?id=7 ok`, `'${long}?id=7'`]) {
    assert.deepEqual(urlsInText(text), [], text.slice(0, 30));
  }
  assert.deepEqual(urlsInText(`${long}?id=7 and https://example.com/b`).map((u) => u.match), ['https://example.com/b']);
});

test('a closing quote before sentence punctuation still closes', () => {
  const url = "https://example.com/Products?$filter=Name%20in%20('Milk','Cheese')";
  assert.deepEqual(urlsInText(`I sent '${url}'. Then more.`).map((u) => u.match), [url]);
});

test('a quoted URL with balanced brackets is never cut at a quote inside it', () => {
  const u = "https://x.com/p?f=('Milk','Cheese')";
  for (const text of [`<a href='${u}'>x</a>`, `"'${u}'"`, `“'${u}'” ok`, `'${u}'!!`, `'${u}'...`, `'${u}'?)`]) {
    assert.deepEqual(urlsInText(text).map((x) => x.match), [u], text);
  }
});

test('a closing bracket is kept when it pairs with one inside the URL, wherever stray ones are', () => {
  assert.deepEqual(urlsInText('see https://x.com/a)(b) ok').map((u) => u.match), ['https://x.com/a)(b)']);
  assert.deepEqual(urlsInText('see https://x.com/?r=[0,1)&s=(2) ok').map((u) => u.match), ['https://x.com/?r=[0,1)&s=(2)']);
  assert.deepEqual(urlsInText('read https://en.wikipedia.org/wiki/:)_(emoticon) today').map((u) => u.match),
    ['https://en.wikipedia.org/wiki/:)_(emoticon)']);
});

test('an oversized URL is rejected whatever surrounds it, standalone included', () => {
  const long = `https://example.com/${'b'.repeat(5000)}`;
  assert.deepEqual(urlsInText(`'https://x.com/f(a',${long.slice(8)})'`).map((u) => u.match).filter((m) => m.includes('f(a')), []);
  const edge = `https://example.com/${'a'.repeat(4096 - 'https://example.com/'.length)}!`;
  assert.equal(edge.length, 4097);
  assert.deepEqual(urlsInText(edge), []);
});

test('adversarial quoted input stays fast, and text over the size cap is refused', () => {
  const gen = "'http://x(',".repeat(800 * 1024 / 12);
  assert.deepEqual(urlsInText(gen), [], 'over the 256 KiB cap');
  const started = process.hrtime.bigint();
  urlsInText("'http://x(',".repeat(250 * 1024 / 12));
  urlsInText("'http://x[';".repeat(250 * 1024 / 12));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 400, 'two 250 KB adversarial texts in under 400 ms');
});

test('an oversized quoted URL is rejected and never hides the next one', () => {
  const big = `https://example.com/p?f=('Milk','Cheese')&data=${'d'.repeat(5000)}`;
  assert.deepEqual(urlsInText(`'${big}'`), []);
  const over = `https://example.com/${'e'.repeat(4097 - 'https://example.com/'.length)}`;
  assert.equal(over.length, 4097);
  assert.deepEqual(urlsInText(`'${over}', 'https://example.org/next'`).map((u) => u.match), ['https://example.org/next']);
});

test('a URL holding another URL, or a quoted list of URLs, is never split into a shorter one', () => {
  const u = "https://example.com/?q=('https://a.example/x','https://b.example/y')";
  assert.deepEqual(urlsInText(`see ${u} now`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`see ${u}&data=${'z'.repeat(4096)} now`), []);
  const redirect = 'https://example.com/go?u=https://b.example/y&v=1';
  assert.deepEqual(urlsInText(`see ${redirect} now`).map((x) => x.match), [redirect]);
  for (const quoted of ["'https://example.com/?q={'https://a.example/x','https://b.example/y'}&mode=all'",
    "'https://example.com/?q='https://a.example/x','https://b.example/y'&mode=all'"]) {
    assert.deepEqual(urlsInText(`see ${quoted} now`), [], quoted);
    assert.deepEqual(urlsInText(`see ${quoted.slice(0, -1)}&data=${'z'.repeat(4096)}' now`), []);
  }
});

test('the size cap counts the text as sent, whitespace included', () => {
  assert.deepEqual(urlsInText(`${' '.repeat(256 * 1024)}https://example.com/`), []);
});

test('explicit delimiters fix the URL exactly, trailing punctuation inside them included', () => {
  const u = 'https://example.com/api?cursor=next;';
  assert.deepEqual(urlsInText(`Open <${u}>`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`Open "${u}" now`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`Open '${u}'.`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`Open (${u}) now`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`Open “'${u}'” now`).map((x) => x.match), [u]);
  // No wrapper: running-text trimming applies (a documented trade-off).
  assert.deepEqual(urlsInText(`Open ${u} now`).map((x) => x.match), ['https://example.com/api?cursor=next']);
});

test('the innermost wrapper decides, whatever sentence punctuation or outer wrappers follow it', () => {
  const u = 'https://x.example/?c=next;';
  assert.deepEqual(urlsInText(`“Open (${u})”`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`('${u}' was shared)`).map((x) => x.match), [u]);
  assert.deepEqual(urlsInText(`(https://x.com/a_(b) more)`).map((x) => x.match), ['https://x.com/a_(b)']);
  assert.deepEqual(urlsInText(`(https://x.com/a_(b))`).map((x) => x.match), ['https://x.com/a_(b)']);
});
