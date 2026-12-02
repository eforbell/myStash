'use strict';

// Background enrichment (docs/plan.md, "Enrichment"). Work is recorded on the item itself (work.enrich, with
// attempts and the time it is next due), so after a restart the queue is simply rebuilt from the stashes: nothing
// to lose. At most `concurrency` fetches run at once across the household, one at a time per member. A result is
// applied through the member's chain, and only if the item still wants it (it may have been jettisoned or
// enriched meanwhile). Plenty of pages give nothing useful: after the last retry the item keeps what came with the
// share and is marked `enrichment: 'partial'`.

const { fromHtml, fromOembed, oembedFor } = require('./metadata');
const { unchanged } = require('./store');

const RETRY_MS = [60 * 1000, 60 * 60 * 1000];   // 1 minute, then 1 hour, then give up

function createEnricher({ store, safeFetch, now = () => Date.now(), concurrency = 2, scanMs = 60 * 1000, log = console } = {}) {
  const busyMembers = new Set();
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
        if (Date.parse(work.next) <= at) due.push({ memberId, id: item.id, url: item.url, capturedAt: item.capturedAt });
      }
    }
    return due.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1));
  }

  // What a link says about itself: oEmbed first where the site has it, then the page.
  async function describe(url) {
    const oembed = oembedFor(url);
    if (oembed) {
      try {
        const res = await safeFetch(oembed.endpoint, { accept: 'application/json', maxBytes: 256 * 1024 });
        if (res.status === 200) {
          const found = fromOembed(JSON.parse(res.body.toString('utf8')), oembed.kind);
          if (found) return found;
        }
      } catch { /* fall through to the page */ }
    }
    const res = await safeFetch(url);
    if (res.status >= 400) throw Object.assign(new Error(`the page answered ${res.status}`), { code: 'http_error' });
    if (/^(text\/html|application\/xhtml\+xml)/i.test(res.contentType) || !res.contentType) return fromHtml(res.body, res.contentType);
    if (/^application\/pdf/i.test(res.contentType)) {
      const name = decodeURIComponent(new URL(res.url).pathname.split('/').pop() || '').replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim();
      return { title: name || null, description: 'PDF', site: null, image: null };
    }
    return { title: null, description: null, site: null, image: null };
  }

  async function process(job) {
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
        if (work.attempts > RETRY_MS.length) {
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
    running += 1;
    busyMembers.add(job.memberId);
    inFlight.add(`${job.memberId}/${job.id}`);
    process(job)
      .catch((error) => log.error(`MyStash: enriching an item failed: ${error.message}`))
      .finally(() => {
        running -= 1;
        busyMembers.delete(job.memberId);
        inFlight.delete(`${job.memberId}/${job.id}`);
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

module.exports = { createEnricher, RETRY_MS };
