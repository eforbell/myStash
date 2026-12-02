'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { fromHtml, fromOembed, oembedFor, TITLE_MAX } = require('../lib/metadata');

test('Open Graph wins, then Twitter, then <title> and the description meta', () => {
  const page = `<html><head>
    <title>Plain title | Site</title>
    <meta name="description" content="Plain description">
    <meta property="og:title" content="Why cities plant tiny forests &amp; what it costs">
    <meta content="A short &#8220;explainer&#8221;" property="og:description">
    <meta property="og:site_name" content="CityLab">
  </head><body><h1>ignored</h1></body></html>`;
  assert.deepEqual(fromHtml(Buffer.from(page), 'text/html; charset=utf-8'), {
    title: 'Why cities plant tiny forests & what it costs', description: 'A short “explainer”', site: 'CityLab', image: null,
  });
  const plain = '<head><title>\n  Only a   title\n</title><meta name="twitter:description" content="Tweet card"></head>';
  assert.deepEqual(fromHtml(Buffer.from(plain)), { title: 'Only a title', description: 'Tweet card', site: null, image: null });
});

test('values are plain capped text: no tags, no control characters', () => {
  const long = 'y'.repeat(1000);
  const page = `<head><title><b>Bold</b>\u0007 title</title><meta name="description" content="${long}"></head>`;
  const meta = fromHtml(Buffer.from(page));
  assert.equal(meta.title, 'Bold title');
  assert.ok(meta.description.length <= 500);
  assert.ok(meta.description.endsWith('…'));
  assert.ok(fromHtml(Buffer.from(`<title>${'z'.repeat(400)}</title>`)).title.length <= TITLE_MAX);
});

test('latin1 pages are decoded as latin1', () => {
  const page = Buffer.from('<head><meta charset="iso-8859-1"><title>Café</title></head>', 'latin1');
  assert.equal(fromHtml(page).title, 'Café');
});

test('X posts and YouTube videos go through oEmbed', () => {
  assert.equal(oembedFor('https://x.com/someone/status/1234567890').kind, 'post');
  assert.equal(oembedFor('https://mobile.twitter.com/someone/status/1234567890?s=20').kind, 'post');
  assert.equal(oembedFor('https://x.com/someone'), null, 'a profile is just a page');
  assert.equal(oembedFor('https://youtu.be/dQw4w9WgXcQ').kind, 'video');
  assert.equal(oembedFor('https://www.youtube.com/watch?v=dQw4w9WgXcQ').kind, 'video');
  assert.equal(oembedFor('https://example.com/'), null);
  const post = fromOembed({ html: '<blockquote><p lang="en">Big news today:<br>we shipped &amp; it works <a href="https://t.co/x">pic</a></p>&mdash; Someone</blockquote>', author_name: 'Someone' }, 'post');
  assert.equal(post.title, 'Someone: Big news today: we shipped & it works pic');
  assert.equal(post.site, 'X');
  const video = fromOembed({ title: 'How to cut a mango', author_name: 'Kitchen', provider_name: 'YouTube' }, 'video');
  assert.deepEqual(video, { title: 'How to cut a mango', description: 'by Kitchen', site: 'YouTube', image: null });
  assert.equal(fromOembed({}, 'video'), null);
});

test('hostile HTML is read in linear time (no regex backtracking across a page)', () => {
  const cases = [
    '<head><meta ' + 'a'.repeat(2e6),
    '<head>' + '<meta '.repeat(300000),
    '<head>' + '<meta '.repeat(80000) + '>',
    '<head '.repeat(300000),
    '<title>'.repeat(250000),
    `<head><meta property="og:title" content="${'<'.repeat(4000)}"></head>`,
  ];
  for (const html of cases) {
    const started = process.hrtime.bigint();
    fromHtml(Buffer.from(html));
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 250, `under 250 ms: ${html.slice(0, 20)}`);
  }
});

test('direction-changing and C1 control characters never reach a title', () => {
  const page = '<head><title>Pay‮txt.exe‏ \u0085now &#xD800;</title></head>';
  assert.equal(fromHtml(Buffer.from(page)).title, 'Paytxt.exe now');
});
