'use strict';

// Background enrichment (docs/plan.md, "Enrichment"). Work is recorded on the item itself (work.enrich, with
// attempts and the time it is next due), so after a restart the queue is simply rebuilt from the stashes: nothing
// to lose. At most `concurrency` fetches run at once across the household, one at a time per member. A result is
// applied through the member's chain, and only if the item still wants it (it may have been jettisoned or
// enriched meanwhile). Plenty of pages give nothing useful: after the last retry the item keeps what came with the
// share and is marked `enrichment: 'partial'`.

const { clean, fromHtml, fromOembed, oembedFor, TITLE_MAX } = require('./metadata');
const { unchanged } = require('./store');

const RETRY_MS = [60 * 1000, 60 * 60 * 1000];   // 1 minute, then 1 hour, then give up
const ITEM_BUDGET_MS = 30 * 1000;                // one item: oEmbed and page together (docs/plan.md, "Links")
const WATCHDOG_MS = 45 * 1000;                   // a slot is freed after this, whatever happened
const COOLDOWN_MS = 5 * 60 * 1000;               // after a failure to save, the item rests
// Refusals that won't change with a retry: the item keeps what came with the share at once.
const PERMANENT = new Set(['refused_address', 'bad_url', 'bad_port', 'no_address']);

function createEnricher({ store, safeFetch, now = () => Date.now(), concurrency = 2, scanMs = 60 * 1000, watchdogMs = WATCHDOG_MS, log = console } = {}) {
  const busyMembers = new Set();
  const cooldown = new Map();   // member/id → time it may be tried again
  let running = 0;
  let timer = null;
  let scanning = false;
  let pendingScan = false;
  const inFlight = new Set();

  // Everything due, oldest capture first.
  function dueWork() {
    const at = now();
    const due = [];
    for (const memberId of store.loadAll({ onError: () => {} })) {
      let state;
      try { state = store.read(memberId); } catch { continue; }
      for (const item of state.items) {
        const work = item.work && item.work.enrich;
        if (!work || item.state === 'locker' || item.kind !== 'link' || !item.url) continue;
        if ((cooldown.get(`${memberId}/${item.id}`) || 0) > at) continue;
        const next = Date.parse(work.next);
        // A malformed due time counts as due, so an item can never be stranded.
        if (!(next > at)) due.push({ memberId, id: item.id, url: item.url, capturedAt: item.capturedAt });
      }
    }
    return due.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1));
  }

  // What a link says about itself: oEmbed first where the site has it, then the page.
  async function describe(url) {
    const deadline = Date.now() + ITEM_BUDGET_MS;
    const oembed = oembedFor(url);
    if (oembed) {
      try {
        const res = await safeFetch(oembed.endpoint, { accept: 'application/json', maxBytes: 256 * 1024, deadline });
        if (res.status === 200) {
          const found = fromOembed(JSON.parse(res.body.toString('utf8')), oembed.kind);
          if (found) return found;
        }
      } catch { /* fall through to the page */ }
    }
    const res = await safeFetch(url, { deadline });
    if (res.status >= 400) throw Object.assign(new Error(`the page answered ${res.status}`), { code: 'http_error' });
    if (/^(text\/html|application\/xhtml\+xml)/i.test(res.contentType) || !res.contentType) return fromHtml(res.body, res.contentType);
    if (/^application\/pdf/i.test(res.contentType)) {
      const last = new URL(res.url).pathname.split('/').pop() || '';
      let name = last;
      try { name = decodeURIComponent(last); } catch { /* keep it as it is */ }
      return { title: clean(name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' '), TITLE_MAX), description: 'PDF', site: null, image: null };
    }
    return { title: null, description: null, site: null, image: null };
  }

  async function enrichOne(job) {
    let found = null;
    let failure = null;
    try { found = await describe(job.url); } catch (error) { failure = error; }
    const useful = found && (found.title || found.description);
    await store.change(job.memberId, (draft) => {
      const item = draft.items.find((i) => i.id === job.id);
      if (!item || !item.work || !item.work.enrich || item.state === 'locker') return unchanged(null);
      const work = item.work.enrich;
      if (useful) {
        if (!item.title && found.title) item.title = found.title;
        if (!item.description && found.description) item.description = found.description;
        if (!item.site && found.site) item.site = found.site;
        delete item.work.enrich;
        item.enrichment = 'done';
      } else {
        work.attempts = (work.attempts || 0) + 1;
        if (work.attempts > RETRY_MS.length || (failure && PERMANENT.has(failure.code))) {
          delete item.work.enrich;
          item.enrichment = 'partial';
        } else {
          work.next = new Date(now() + RETRY_MS[work.attempts - 1]).toISOString();
          work.last = failure ? String(failure.code || 'error') : 'nothing_useful';
        }
      }
      item.version = (item.version || 0) + 1;
      return null;
    });
  }

  function run(job) {
    const key = `${job.memberId}/${job.id}`;
    running += 1;
    busyMembers.add(job.memberId);
    inFlight.add(key);
    let watchdog;
    const limit = new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('it took too long')), watchdogMs); });
    if (watchdog.unref) watchdog.unref();
    // The watchdog frees the slot whatever happens; the item rests before it is tried again.
    Promise.race([enrichOne(job), limit])
      .catch((error) => {
        cooldown.set(key, now() + COOLDOWN_MS);
        log.error(`MyStash: enriching an item failed: ${error.message}`);
      })
      .finally(() => {
        clearTimeout(watchdog);
        running -= 1;
        busyMembers.delete(job.memberId);
        inFlight.delete(key);
        scan();
      });
  }

  // Starts as much due work as the limits allow. Safe to call any time.
  function scan() {
    if (scanning) { pendingScan = true; return; }
    scanning = true;
    try {
      for (const job of dueWork()) {
        if (running >= concurrency) break;
        if (busyMembers.has(job.memberId) || inFlight.has(`${job.memberId}/${job.id}`)) continue;
        run(job);
      }
    } catch (error) {
      log.error(`MyStash: looking for enrichment work failed: ${error.message}`);
    } finally {
      scanning = false;
      if (pendingScan) { pendingScan = false; setImmediate(scan); }
    }
  }

  function start() {
    scan();
    timer = setInterval(scan, scanMs);
    if (timer.unref) timer.unref();
  }
  const kick = () => setImmediate(scan);
  function stop() { if (timer) clearInterval(timer); timer = null; }
  // For tests: resolves once nothing is running.
  async function idle() {
    while (running > 0) await new Promise((r) => setTimeout(r, 5));
  }

  return { start, kick, stop, scan, idle };
}

module.exports = { createEnricher, RETRY_MS, COOLDOWN_MS };
