'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { test } = require('node:test');

const { allowedAddress, blockList, createFetcher, embeddedV4 } = require('../lib/fetch');

test('only global unicast addresses may be fetched from', () => {
  const list = blockList(['203.0.114.0/24']);
  const refused = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '100.64.0.1', '100.101.102.103', '169.254.169.254',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.2.5', '198.51.100.7', '203.0.113.9', '198.18.0.1', '203.0.114.5',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd7a:115c:a1e0::1', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '64:ff9b::a00:1', '64:ff9b::10.0.0.1', '::ffff:192.168.0.1', 'not-an-ip'];
  for (const address of refused) assert.equal(allowedAddress(address, list), false, address);
  for (const address of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001::64', '::ffff:93.184.216.34']) {
    assert.equal(allowedAddress(address, list), true, address);
  }
  assert.equal(embeddedV4('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(embeddedV4('::1'), null, 'IPv6 loopback is not IPv4 "1"');
  for (const address of ['::1', '::0.0.0.1', '::127.0.0.1', '::10.0.0.1']) assert.equal(allowedAddress(address, list), false, address);
});

// A local test site. The fetcher's address check is replaced so that only "site.test" (this server) is allowed;
// everything else still goes through the real rules.
async function site(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = String(server.address().port);
  const resolve = async (host) => {
    if (host === 'site.test') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'inside.test') return [{ address: '192.168.1.20', family: 4 }];
    if (host === 'mixed.test') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const list = blockList();
  const allow = (address) => address === '127.0.0.1' || allowedAddress(address, list);
  return { base: `http://site.test:${port}`, port, fetcher: (opts = {}) => createFetcher({ resolve, allow, ports: null, ...opts }) };
}

test('a page is fetched from the checked address, with redirects followed and checked', async (t) => {
  const seen = [];
  const { base, fetcher } = await site(t, (req, res) => {
    seen.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie, referer: req.headers.referer });
    if (req.url === '/start') { res.writeHead(302, { location: '/page' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>Hello</title>');
  });
  const res = await fetcher()(`${base}/start`);
  assert.equal(res.status, 200);
  assert.equal(res.url, `${base}/page`);
  assert.equal(res.body.toString(), '<title>Hello</title>');
  assert.equal(seen[0].host, base.replace('http://', ''), 'the Host header keeps the name');
  assert.equal(seen[0].cookie, undefined);
  assert.equal(seen[0].referer, undefined);
});

test('a redirect into the household, or a name that also points inside, is refused', async (t) => {
  const { base, port, fetcher } = await site(t, (req, res) => {
    const to = { '/to-inside': `http://inside.test:${port}/`, '/to-ip': `http://192.168.1.1:${port}/`, '/to-mixed': `http://mixed.test:${port}/`, '/to-file': 'file:///etc/passwd' }[req.url];
    res.writeHead(302, { location: to });
    res.end();
  });
  for (const [p, code] of [['/to-inside', 'refused_address'], ['/to-ip', 'refused_address'], ['/to-mixed', 'refused_address'], ['/to-file', 'bad_url']]) {
    await assert.rejects(fetcher()(`${base}${p}`), { code }, p);
  }
});

test('ports, credentials and schemes are checked; redirects are limited', async (t) => {
  const { base, fetcher } = await site(t, (req, res) => { res.writeHead(302, { location: '/again' }); res.end(); });
  const strict = createFetcher();
  await assert.rejects(strict('http://example.com:8080/'), { code: 'bad_port' });
  await assert.rejects(strict('https://user:pw@example.com/'), { code: 'bad_url' });
  await assert.rejects(strict('ftp://example.com/'), { code: 'bad_url' });
  await assert.rejects(strict('http://127.0.0.1/'), { code: 'refused_address' });
  await assert.rejects(strict('http://[::1]/'), { code: 'refused_address' });
  await assert.rejects(fetcher()(`${base}/loop`), { code: 'too_many_redirects' });
});

test('bodies are decoded and capped by decoded size', async (t) => {
  const big = '<title>Big</title>' + 'x'.repeat(500000);
  const { base, fetcher } = await site(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(big));
  });
  const res = await fetcher()(`${base}/`, { maxBytes: 1000 });
  assert.equal(res.body.length, 1000);
  assert.equal(res.truncated, true);
  assert.match(res.body.toString(), /^<title>Big<\/title>/);
});

test('a slow site times out', async (t) => {
  const { base, fetcher } = await site(t, () => { /* never answers */ });
  await assert.rejects(fetcher({ requestTimeoutMs: 100, timeoutMs: 300 })(`${base}/`), { code: 'timeout' });
});

test('a site that trickles its answer is cut off at the overall deadline', async (t) => {
  const { base, fetcher } = await site(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const tick = setInterval(() => res.write('x'), 50);
    res.on('close', () => clearInterval(tick));
  });
  const started = Date.now();
  await assert.rejects(fetcher({ timeoutMs: 400, requestTimeoutMs: 10000 })(`${base}/`), { code: 'timeout' });
  assert.ok(Date.now() - started < 1500);
});

test('a compressed answer cut off mid-body fails, never hangs', async (t) => {
  const { base, fetcher } = await site(t, (req, res) => {
    // Random bytes don't compress, so 200 bytes really is the middle of the body.
    const gz = zlib.gzipSync(Buffer.concat([Buffer.from('<title>x</title>'), require('node:crypto').randomBytes(100000)]));
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': gz.length });
    res.write(gz.subarray(0, 200));
    setTimeout(() => res.socket.destroy(), 30);
  });
  await assert.rejects(fetcher({ timeoutMs: 3000 })(`${base}/`), { code: 'broken' });
});

test('a redirect\'s body is never read', async (t) => {
  let sent = 0;
  const { base, fetcher } = await site(t, (req, res) => {
    if (req.url === '/hop') {
      res.writeHead(302, { location: '/end' });
      const chunk = Buffer.alloc(64 * 1024, 120);
      const pump = () => { while (res.write(chunk)) { sent += chunk.length; if (sent > 50e6) return res.end(); } res.once('drain', pump); };
      pump();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>end</title>');
  });
  const res = await fetcher()(`${base}/hop`);
  assert.equal(res.body.toString(), '<title>end</title>');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(sent < 10e6, `the redirect body was abandoned (sent ${sent} bytes)`);
});
