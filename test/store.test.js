'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createStore, unchanged, KEY_LIFETIME_MS } = require('../lib/store');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const stateFile = (root, member) => path.join(root, 'live', 'members', member, 'stash.json');

test('a new member starts empty, and a committed change survives a restart', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  const fresh = store.read('sam');
  assert.equal(fresh.version, 0);
  assert.deepEqual(fresh.items, []);
  assert.equal(fs.existsSync(stateFile(root, 'sam')), false, 'reading writes nothing');

  const answer = await store.change('sam', (s) => { s.items.push({ id: 'a', title: 'First' }); return 'saved'; });
  assert.equal(answer, 'saved');
  assert.equal(store.read('sam').version, 1);

  const again = createStore({ root });
  assert.deepEqual(again.read('sam').items, [{ id: 'a', title: 'First' }]);
  assert.equal(again.read('sam').version, 1);
});

test('changes to one member run one at a time, in order', async (t) => {
  const store = createStore({ root: tempRoot(t) });
  const seen = [];
  await Promise.all(Array.from({ length: 40 }, (_, i) => store.change('sam', async (s) => {
    const before = s.counts.n || 0;
    await new Promise((resolve) => setImmediate(resolve));
    s.counts.n = before + 1;
    seen.push(i);
  })));
  assert.equal(store.read('sam').counts.n, 40);
  assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => i));
  assert.equal(store.read('sam').version, 40);
});

test("one member's changes don't wait on or touch another's", async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  let release;
  const slow = store.change('sam', () => new Promise((resolve) => { release = resolve; }));
  await store.change('riley', (s) => { s.counts.n = 1; });
  assert.equal(store.read('riley').counts.n, 1);
  release();
  await slow;
  assert.deepEqual(fs.readdirSync(path.join(root, 'live', 'members')).sort(), ['riley', 'sam']);
});

test('a throwing change commits nothing, and the next change still runs', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  await store.change('sam', (s) => { s.counts.n = 1; });
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 99; throw new Error('nope'); }), /nope/);
  assert.equal(store.read('sam').counts.n, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateFile(root, 'sam'), 'utf8')).counts.n, 1);
  await store.change('sam', (s) => { s.counts.n += 1; });
  assert.equal(store.read('sam').counts.n, 2);
});

test('unchanged(result) answers without writing', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  await store.change('sam', (s) => { s.counts.n = 1; });
  const before = fs.statSync(stateFile(root, 'sam')).mtimeMs;
  const answer = await store.change('sam', (s) => { s.counts.n = 50; return unchanged('same'); });
  assert.equal(answer, 'same');
  assert.equal(store.read('sam').counts.n, 1);
  assert.equal(store.read('sam').version, 1);
  assert.equal(fs.statSync(stateFile(root, 'sam')).mtimeMs, before);
});

test('reads hand out copies, so editing one changes nothing', async (t) => {
  const store = createStore({ root: tempRoot(t) });
  await store.change('sam', (s) => { s.items.push({ id: 'a' }); });
  store.read('sam').items.push({ id: 'b' });
  assert.equal(store.read('sam').items.length, 1);
});

test('member ids that are not plain names are refused', async (t) => {
  const store = createStore({ root: tempRoot(t) });
  for (const bad of ['', '..', '../x', 'a/b', '.hidden', 'x'.repeat(65), 'a b', null]) {
    assert.throws(() => store.read(bad), { code: 'bad_member' }, String(bad));
    await assert.rejects(store.change(bad, () => {}), { code: 'bad_member' }, String(bad));
  }
});

test('a failed rename leaves memory and disk as they were', async (t) => {
  const root = tempRoot(t);
  let failRename = false;
  const fsImpl = { ...fs, renameSync: (...args) => { if (failRename) throw new Error('disk full'); return fs.renameSync(...args); } };
  const store = createStore({ root, fsImpl });
  await store.change('sam', (s) => { s.counts.n = 1; });
  failRename = true;
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 2; }), { code: 'write_failed' });
  assert.equal(store.read('sam').counts.n, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile(root, 'sam'))), ['stash.json'], 'no temp file left behind');
  failRename = false;
  await store.change('sam', (s) => { s.counts.n += 10; });
  assert.equal(store.read('sam').counts.n, 11);
});

test('after an uncertain write the member is reloaded from disk before anything else', async (t) => {
  const root = tempRoot(t);
  let failDirSync = false;
  const fsImpl = {
    ...fs,
    fsyncSync: (fd) => {
      if (failDirSync && fs.fstatSync(fd).isDirectory()) throw new Error('EIO');
      return fs.fsyncSync(fd);
    },
  };
  const store = createStore({ root, fsImpl });
  await store.change('sam', (s) => { s.counts.n = 1; });
  failDirSync = true;
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 2; }), { code: 'uncertain' });
  failDirSync = false;
  // The rename did happen, so disk holds 2: the store must agree with disk, not with its old memory.
  assert.equal(store.read('sam').counts.n, 2);
  await store.change('sam', (s) => { s.counts.n += 1; });
  assert.equal(store.read('sam').counts.n, 3);
  assert.equal(JSON.parse(fs.readFileSync(stateFile(root, 'sam'), 'utf8')).counts.n, 3);
});

test('a leftover temp file from an interrupted write is removed and never read', async (t) => {
  const root = tempRoot(t);
  const first = createStore({ root });
  await first.change('sam', (s) => { s.counts.n = 1; });
  const leftover = path.join(path.dirname(stateFile(root, 'sam')), '.stash.json.123-4.tmp');
  fs.writeFileSync(leftover, '{"format":1,"memberId":"sam","version":9,"counts":{"n":9}}');
  const second = createStore({ root });
  assert.equal(second.read('sam').counts.n, 1);
  assert.equal(fs.existsSync(leftover), false);
});

test('a corrupt stash.json is refused, not replaced by an empty stash', async (t) => {
  const root = tempRoot(t);
  fs.mkdirSync(path.dirname(stateFile(root, 'sam')), { recursive: true });
  fs.writeFileSync(stateFile(root, 'sam'), '{"format":1,"memberId":"riley","version":1}');
  const store = createStore({ root });
  assert.throws(() => store.read('sam'), { code: 'corrupt' });
  await assert.rejects(store.change('sam', () => {}), { code: 'corrupt' });
  assert.match(fs.readFileSync(stateFile(root, 'sam'), 'utf8'), /riley/, 'left for the operator to inspect');
});

test('loadAll loads every member on disk and skips anything that is not a member', async (t) => {
  const root = tempRoot(t);
  const first = createStore({ root });
  await first.change('sam', (s) => { s.counts.n = 1; });
  await first.change('riley', (s) => { s.counts.n = 2; });
  fs.mkdirSync(path.join(root, 'live', 'members', '.staging-1'));
  const second = createStore({ root });
  assert.deepEqual(second.loadAll(), ['riley', 'sam']);
  assert.deepEqual(createStore({ root: tempRoot(t) }).loadAll(), []);
});

test('idempotency keys are pruned 30 days after they were used', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  const store = createStore({ root: tempRoot(t), now: () => clock });
  await store.change('sam', (s) => {
    s.idempotency.old = { at: clock - KEY_LIFETIME_MS - 1 };
    s.idempotency.fresh = { at: clock - 1000 };
  });
  assert.deepEqual(Object.keys(store.read('sam').idempotency), ['fresh']);
  clock += KEY_LIFETIME_MS;
  await store.change('sam', () => {});
  assert.deepEqual(store.read('sam').idempotency, {});
});

test('withMember runs between commits and sees committed state only', async (t) => {
  const store = createStore({ root: tempRoot(t) });
  const order = [];
  const a = store.change('sam', async (s) => { await new Promise((r) => setImmediate(r)); s.counts.n = 1; order.push('change'); });
  const b = store.withMember('sam', (s) => { order.push(`read ${s.counts.n}`); return s.version; });
  await a;
  assert.equal(await b, 1);
  assert.deepEqual(order, ['change', 'read 1']);
});

test('a short write is finished, never left as a truncated stash', async (t) => {
  const root = tempRoot(t);
  // At most 7 bytes per call: the commit must keep writing until every byte is out.
  const fsImpl = { ...fs, writeSync: (fd, buf, off = 0, len = buf.length - off) => fs.writeSync(fd, buf, off, Math.min(len, 7)) };
  const store = createStore({ root, fsImpl });
  await store.change('sam', (s) => { s.items.push({ id: 'a', title: 'A title long enough to need many writes' }); });
  assert.equal(createStore({ root }).read('sam').items[0].title, 'A title long enough to need many writes');

  const stalled = createStore({ root: tempRoot(t), fsImpl: { ...fs, writeSync: () => 0 } });
  await assert.rejects(stalled.change('sam', (s) => { s.counts.n = 1; }), { code: 'write_failed' });
});

test("a new member's directories are made durable before the first commit counts", async (t) => {
  const root = tempRoot(t);
  const synced = [];
  const paths = new Map();
  const fsImpl = {
    ...fs,
    openSync: (p, ...rest) => { const fd = fs.openSync(p, ...rest); paths.set(fd, p); return fd; },
    fsyncSync: (fd) => { if (fs.fstatSync(fd).isDirectory()) synced.push(path.relative(root, paths.get(fd)) || '.'); return fs.fsyncSync(fd); },
  };
  await createStore({ root, fsImpl }).change('sam', (s) => { s.counts.n = 1; });
  // The parent of every directory below the root (live, members, sam), then sam itself after the rename.
  assert.deepEqual(synced, ['.', 'live', path.join('live', 'members'), path.join('live', 'members', 'sam')]);
});

test('while the directory still cannot sync, the member stays out of service, retries included', async (t) => {
  const root = tempRoot(t);
  let failDirSync = false;
  const fsImpl = { ...fs, fsyncSync: (fd) => { if (failDirSync && fs.fstatSync(fd).isDirectory()) throw new Error('EIO'); return fs.fsyncSync(fd); } };
  const store = createStore({ root, fsImpl });
  await store.change('sam', (s) => { s.counts.n = 1; });
  failDirSync = true;
  await assert.rejects(store.change('sam', (s) => { s.idempotency.k = { at: Date.now() }; }), { code: 'uncertain' });
  // A retry of the same capture would find its key on disk and answer "already saved": refused while unsynced.
  await assert.rejects(store.change('sam', (s) => (s.idempotency.k ? unchanged('receipt') : 'new')), { code: 'unavailable' });
  assert.throws(() => store.read('sam'), { code: 'unavailable' });
  failDirSync = false;
  assert.equal(await store.change('sam', (s) => (s.idempotency.k ? unchanged('receipt') : 'new')), 'receipt');
});

test('nothing a change returns or keeps can edit the committed state', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  let kept;
  const returned = await store.change('sam', (s) => { s.items.push({ id: 'a', title: 'Saved' }); kept = s; return s.items[0]; });
  returned.title = 'Edited by the caller';
  kept.items[0].title = 'Edited through the draft';
  const kept2 = await store.change('sam', (s) => unchanged(s.items[0]));
  kept2.title = 'Edited through unchanged';
  assert.equal(store.read('sam').items[0].title, 'Saved');
  assert.equal(createStore({ root }).read('sam').items[0].title, 'Saved');
});

test('expired keys are gone before the change looks at them', async (t) => {
  let clock = Date.parse('2026-12-02T12:00:00Z');
  const store = createStore({ root: tempRoot(t), now: () => clock });
  await store.change('sam', (s) => { s.idempotency.k = { at: clock }; });
  clock += KEY_LIFETIME_MS;
  assert.equal(await store.change('sam', (s) => (s.idempotency.k ? unchanged('duplicate') : 'added')), 'added');
});

test('malformed records are refused on load and never committed', async (t) => {
  const root = tempRoot(t);
  fs.mkdirSync(path.dirname(stateFile(root, 'sam')), { recursive: true });
  fs.writeFileSync(stateFile(root, 'sam'), JSON.stringify({ format: 1, memberId: 'sam', version: 3, items: null, idempotency: {}, pendingCancels: [], token: null, settings: {}, counts: {} }));
  assert.throws(() => createStore({ root }).read('sam'), { code: 'corrupt' });

  const store = createStore({ root: tempRoot(t) });
  await assert.rejects(store.change('riley', (s) => { s.items = 'oops'; }), { code: 'corrupt' });
  await assert.rejects(store.change('riley', (s) => { s.idempotency = []; }), { code: 'corrupt' });
  assert.deepEqual(store.read('riley').items, []);
});

test('loadAll skips stray files and empty directories', async (t) => {
  const root = tempRoot(t);
  await createStore({ root }).change('sam', (s) => { s.counts.n = 1; });
  fs.writeFileSync(path.join(root, 'live', 'members', 'stray'), 'x');
  fs.mkdirSync(path.join(root, 'live', 'members', 'empty'));
  assert.deepEqual(createStore({ root }).loadAll(), ['sam']);
});

test('memberDir refuses ids that are not plain names', (t) => {
  const store = createStore({ root: tempRoot(t) });
  assert.throws(() => store.memberDir('../elsewhere'), { code: 'bad_member' });
  assert.match(store.memberDir('sam'), /live[\\/]members[\\/]sam$/);
});

test('a failed cleanup never hides the write error', async (t) => {
  const fsImpl = { ...fs, renameSync: () => { throw new Error('disk full'); }, rmSync: () => { throw new Error('rm failed'); } };
  const store = createStore({ root: tempRoot(t), fsImpl });
  const error = await store.change('sam', (s) => { s.counts.n = 1; }).catch((e) => e);
  assert.equal(error.code, 'write_failed');
  assert.match(error.cause.message, /disk full/);
  assert.match(error.cleanupError.message, /rm failed/);
});

test('a parent sync that failed is retried on the next commit', async (t) => {
  const root = tempRoot(t);
  const paths = new Map();
  let failFor = null;
  const synced = [];
  const fsImpl = {
    ...fs,
    openSync: (p, ...rest) => { const fd = fs.openSync(p, ...rest); paths.set(fd, p); return fd; },
    fsyncSync: (fd) => {
      const p = paths.get(fd);
      if (fs.fstatSync(fd).isDirectory()) {
        if (p === failFor) throw new Error('EIO');
        synced.push(path.relative(root, p) || '.');
      }
      return fs.fsyncSync(fd);
    },
  };
  const store = createStore({ root, fsImpl });
  failFor = path.join(root, 'live');  // syncing live's entry for members fails once
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 1; }), { code: 'write_failed' });
  failFor = null;
  synced.length = 0;
  await store.change('sam', (s) => { s.counts.n = 1; });
  assert.ok(synced.includes('live'), 'the failed sync is done on the retry');
  assert.equal(createStore({ root }).read('sam').counts.n, 1);
});

test('the root must already exist, and nothing above it is opened', async (t) => {
  const base = tempRoot(t);
  assert.throws(() => createStore({ root: path.join(base, 'missing') }), /must already exist/);
  fs.writeFileSync(path.join(base, 'file'), 'x');
  assert.throws(() => createStore({ root: path.join(base, 'file') }), /not a directory/);
  // A provisioned root whose parent can't be opened for reading still works: the root is the boundary.
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  const fsImpl = { ...fs, openSync: (p, ...rest) => { if (p === base) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return fs.openSync(p, ...rest); } };
  await createStore({ root, fsImpl }).change('sam', (s) => { s.counts.n = 1; });
  assert.equal(createStore({ root, fsImpl }).read('sam').counts.n, 1);
});

test('after a restart, an existing stash is served only once its directory syncs', async (t) => {
  const root = tempRoot(t);
  await createStore({ root }).change('sam', (s) => { s.idempotency.k = { at: Date.now() }; });
  let failDirSync = true;
  const fsImpl = { ...fs, fsyncSync: (fd) => { if (failDirSync && fs.fstatSync(fd).isDirectory()) throw new Error('EIO'); return fs.fsyncSync(fd); } };
  const restarted = createStore({ root, fsImpl });
  await assert.rejects(restarted.change('sam', (s) => (s.idempotency.k ? unchanged('receipt') : 'new')), { code: 'unavailable' });
  assert.throws(() => restarted.loadAll(), { code: 'unavailable' });
  failDirSync = false;
  assert.equal(await restarted.change('sam', (s) => (s.idempotency.k ? unchanged('receipt') : 'new')), 'receipt');
});

test('what is checked is exactly what is written', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  await assert.rejects(store.change('sam', (s) => { s.items.length = 1; }), { code: 'corrupt' });
  assert.equal(fs.existsSync(stateFile(root, 'sam')), false);
  assert.deepEqual(store.read('sam').items, []);
});

test('an answer that cannot be copied fails before anything is saved', async (t) => {
  const root = tempRoot(t);
  const store = createStore({ root });
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 1; return () => 'a function'; }), { name: 'DataCloneError' });
  assert.equal(store.read('sam').counts.n, undefined);
  assert.equal(fs.existsSync(stateFile(root, 'sam')), false);
});

test('loadAll reports a stash it cannot read, and cleans a first write that never landed', async (t) => {
  const root = tempRoot(t);
  await createStore({ root }).change('sam', (s) => { s.counts.n = 1; });
  const orphanDir = path.join(root, 'live', 'members', 'riley');
  fs.mkdirSync(orphanDir);
  fs.writeFileSync(path.join(orphanDir, '.stash.json.1-1.tmp'), '{}');
  assert.deepEqual(createStore({ root }).loadAll(), ['sam']);
  assert.deepEqual(fs.readdirSync(orphanDir), []);

  const denied = { ...fs, statSync: (p, ...rest) => { if (String(p).endsWith(path.join('sam', 'stash.json'))) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return fs.statSync(p, ...rest); } };
  assert.throws(() => createStore({ root, fsImpl: denied }).loadAll(), { code: 'EACCES' });
});

test('loadAll skips a dangling stash link', async (t) => {
  const root = tempRoot(t);
  await createStore({ root }).change('sam', (s) => { s.counts.n = 1; });
  const dir = path.join(root, 'live', 'members', 'riley');
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(root, 'nowhere.json'), path.join(dir, 'stash.json'));
  assert.deepEqual(createStore({ root }).loadAll(), ['sam']);
});

test('a stash behind a link to nothing is unavailable, never read as empty and overwritten', async (t) => {
  const root = tempRoot(t);
  await createStore({ root }).change('sam', (s) => { s.counts.n = 7; });
  const members = path.join(root, 'live', 'members');
  // The member directory becomes a link to a place that is (for now) missing.
  fs.renameSync(path.join(members, 'sam'), path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'away'), path.join(members, 'sam'));
  const store = createStore({ root });
  assert.throws(() => store.read('sam'), { code: 'unavailable' });
  await assert.rejects(store.change('sam', (s) => { s.counts.n = 0; }), { code: 'unavailable' });
  // The target comes back: the stash is intact.
  fs.renameSync(path.join(root, 'elsewhere'), path.join(root, 'away'));
  assert.equal(store.read('sam').counts.n, 7);

  // Same for stash.json itself as a dangling link.
  const dir = path.join(members, 'riley');
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(root, 'gone.json'), path.join(dir, 'stash.json'));
  assert.throws(() => createStore({ root }).read('riley'), { code: 'unavailable' });
});
