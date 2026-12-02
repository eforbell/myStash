'use strict';

// The one outbound fetch policy (docs/plan.md, "One outbound fetch policy"). Every request MyStash makes because
// of content someone shared (the page, every redirect, oEmbed endpoints) goes through safeFetch:
//
//   - http and https only, ports 80 and 443 only, no username or password in the URL;
//   - DNS is resolved first, and every address must be global unicast: loopback, private, link-local, CGNAT
//     (100.64.0.0/10, which includes the tailnet), multicast, ULA, documentation and other special-purpose ranges
//     are refused, IPv4 inside IPv6 (mapped, NAT64) is checked as IPv4, and HOUSEHOLD_FETCH_DENY adds ranges;
//   - the connection goes to the address that was checked (never a second lookup), while TLS still checks the
//     certificate against the hostname;
//   - redirects are followed by hand, each one checked again, at most 5;
//   - no cookies, no Referer, a plain User-Agent; bodies capped by decoded bytes; the whole fetch capped in time.

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { pipeline } = require('stream');
const zlib = require('zlib');

const USER_AGENT = 'Mozilla/5.0 (compatible; MyStash/0.1; household reader)';

class FetchError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function blockList(extra = []) {
  const list = new net.BlockList();
  const v4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
    '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4',
    '240.0.0.0/4'];
  const v6 = ['::/128', '::1/128', '100::/64', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8'];
  for (const cidr of v4) { const [a, b] = cidr.split('/'); list.addSubnet(a, Number(b), 'ipv4'); }
  for (const cidr of v6) { const [a, b] = cidr.split('/'); list.addSubnet(a, Number(b), 'ipv6'); }
  for (const cidr of extra) {
    const [a, b] = String(cidr).trim().split('/');
    if (!a) continue;
    const family = net.isIPv6(a) ? 'ipv6' : net.isIPv4(a) ? 'ipv4' : null;
    const bits = b === undefined ? (family === 'ipv6' ? 128 : 32) : Number(b);
    if (!family || !Number.isInteger(bits) || bits < 0 || bits > (family === 'ipv6' ? 128 : 32)) {
      throw new Error(`HOUSEHOLD_FETCH_DENY has an entry that isn't an address range: '${cidr}'`);
    }
    list.addSubnet(a, bits, family);
  }
  return list;
}

// IPv4 carried inside IPv6: ::ffff:a.b.c.d (mapped), 64:ff9b::/96 (NAT64), ::a.b.c.d (compatible).
function embeddedV4(address) {
  const lower = address.toLowerCase();
  const tail = (prefix) => {
    if (!lower.startsWith(prefix)) return null;
    const rest = lower.slice(prefix.length);
    if (net.isIPv4(rest)) return rest;
    const parts = rest.split(':');
    if (parts.length !== 2 || !parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
    const n = (parseInt(parts[0], 16) << 16 >>> 0) + parseInt(parts[1], 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  };
  // ::a.b.c.d only with a full dotted IPv4 address: '::1' is IPv6 loopback, not IPv4 '1'.
  const compatible = lower.startsWith('::') && net.isIPv4(lower.slice(2)) ? lower.slice(2) : null;
  return tail('::ffff:') || tail('64:ff9b::') || compatible;
}

// Whether an address is one MyStash may fetch from (global unicast, not in the deny list).
function allowedAddress(address, list) {
  if (net.isIPv4(address)) return !list.check(address, 'ipv4');
  if (net.isIPv6(address)) {
    const v4 = embeddedV4(address);
    if (v4) return net.isIPv4(v4) && !list.check(v4, 'ipv4');
    if (list.check(address, 'ipv6')) return false;
    // Global unicast is 2000::/3; everything else in IPv6 is special.
    return /^[23][0-9a-f]{0,3}:/i.test(address);
  }
  return false;
}

// createFetcher({ denyCidrs, resolve, timeoutMs, ... }) → safeFetch(url, { accept, maxBytes }).
// safeFetch resolves to { url (final), status, contentType, body (Buffer) }.
function createFetcher({ denyCidrs = [], resolve = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  allow = null, ports = ['80', '443'], timeoutMs = 30 * 1000, requestTimeoutMs = 10 * 1000, maxRedirects = 5 } = {}) {
  const list = blockList(denyCidrs);
  const permitted = allow || ((address) => allowedAddress(address, list));

  // Races a promise against the fetch's deadline.
  function beforeDeadline(promise, deadline) {
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new FetchError('timeout', 'the site took too long')), Math.max(0, deadline - Date.now())); });
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
  }

  async function checkedAddress(url, deadline) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const answers = net.isIP(host) ? [{ address: host, family: net.isIPv6(host) ? 6 : 4 }] : await beforeDeadline(resolve(host), deadline);
    if (!answers.length) throw new FetchError('no_address', `${host} has no address`);
    // Every address must be allowed: a name that also points inside the household is refused outright.
    for (const answer of answers) {
      if (!permitted(answer.address)) throw new FetchError('refused_address', `${host} points somewhere MyStash never fetches from`);
    }
    return answers[0];
  }

  function validUrl(raw) {
    let url;
    try { url = new URL(raw); } catch { throw new FetchError('bad_url', 'not a URL'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchError('bad_url', 'only http and https');
    if (url.username || url.password) throw new FetchError('bad_url', 'no credentials in URLs');
    if (url.port && ports && !ports.includes(url.port)) throw new FetchError('bad_port', 'only ports 80 and 443');
    return url;
  }

  function once(url, address, { accept, maxBytes, deadline }) {
    return new Promise((resolveIt, rejectIt) => {
      // Settles exactly once; the deadline timer (the whole fetch, not just idle gaps) is always cleared.
      let settled = false;
      let timer = null;
      const resolveOnce = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolveIt(value); } };
      const reject = (error) => { if (!settled) { settled = true; clearTimeout(timer); rejectIt(error); } };
      const lib = url.protocol === 'https:' ? https : http;
      const bare = url.hostname.replace(/^\[|\]$/g, '');
      const req = lib.request({
        protocol: url.protocol,
        hostname: bare,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { 'user-agent': USER_AGENT, accept, 'accept-encoding': 'gzip, deflate, br', 'accept-language': 'en' },
        // Connect to the checked address; TLS keeps the hostname for SNI and certificate checks.
        lookup: (_host, options, callback) => {
          if (options && options.all) callback(null, [{ address: address.address, family: address.family }]);
          else callback(null, address.address, address.family);
        },
        servername: net.isIP(bare) ? undefined : bare,
        agent: false,
        timeout: Math.min(requestTimeoutMs, Math.max(1, deadline - Date.now())),
      }, (res) => {
        const status = res.statusCode;
        if (status >= 300 && status < 400 && res.headers.location) {
          // A redirect's body is never read: the connection goes.
          resolveOnce({ status, location: res.headers.location });
          req.destroy();
          return;
        }
        let stream = res;
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
        const decoder = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'deflate' ? zlib.createInflate()
          : encoding === 'br' ? zlib.createBrotliDecompress() : null;
        // pipeline passes a broken or cut-off response on to the decoder, so a reset mid-body always settles.
        if (decoder) stream = pipeline(res, decoder, (error) => { if (error) reject(new FetchError('broken', error.message)); });
        res.on('aborted', () => reject(new FetchError('broken', 'the site cut the answer off')));
        res.on('close', () => { if (!res.complete) reject(new FetchError('broken', 'the site cut the answer off')); });
        const chunks = [];
        let size = 0;
        let truncated = false;
        stream.on('data', (chunk) => {
          if (truncated) return;
          size += chunk.length;
          if (size > maxBytes) {
            // Enough to read the page's head: keep what fits and stop.
            chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
            truncated = true;
            resolveOnce({ status, contentType: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks), truncated });
            // Stop reading and stop decompressing: nothing past the cap is worth CPU.
            if (stream !== res) stream.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', () => { if (!truncated) resolveOnce({ status, contentType: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks) }); });
        stream.on('error', (error) => { if (!truncated) reject(new FetchError('broken', error.message)); });
      });
      req.on('timeout', () => req.destroy(new FetchError('timeout', 'the site took too long')));
      req.on('error', (error) => reject(error instanceof FetchError ? error : new FetchError('unreachable', error.message)));
      timer = setTimeout(() => {
        reject(new FetchError('timeout', 'the site took too long'));
        req.destroy();
      }, Math.max(0, deadline - Date.now()));
      req.end();
    });
  }

  // deadline (an absolute time) lets several fetches share one budget, as enriching one item does.
  return async function safeFetch(raw, { accept = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', maxBytes = 2 * 1024 * 1024, deadline: until = null } = {}) {
    const deadline = Math.min(until || Infinity, Date.now() + timeoutMs);
    let url = validUrl(raw);
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (Date.now() >= deadline) throw new FetchError('timeout', 'the site took too long');
      const address = await checkedAddress(url, deadline);
      const result = await once(url, address, { accept, maxBytes, deadline });
      if (result.location === undefined) return { url: url.href, ...result };
      let next;
      try { next = new URL(result.location, url).href; } catch { throw new FetchError('bad_url', 'the site redirected to something that is not a URL'); }
      url = validUrl(next);
    }
    throw new FetchError('too_many_redirects', 'too many redirects');
  };
}

module.exports = { createFetcher, allowedAddress, blockList, embeddedV4, FetchError };
