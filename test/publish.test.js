'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createPublisher, SNAP_RE } = require('../lib/publish');
const { createStore, unchanged } = require('../lib/store');
const { execFileSync } = require('node:child_process');
const { capture } = require('../lib/capture');
const { issueToken } = require('../lib/tokens');

const quiet = { error: () => {} };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-02T12:00:00Z');
  const make = () => {
    const store = createStore({ root });
    const publisher = createPublisher({ root, store, now: () => (clock += 1000), log: quiet });
    return { store, publisher };
  };
  return { root, make };
}

const add = (store, member, text) => store.change(member, (draft) => { capture(draft, { text }); });
const items = (root, member) => JSON.parse(fs.readFileSync(path.join(root, 'live', 'members', member, 'stash.json'), 'utf8')).items.map((i) => i.sharedText);

// What Home Base's restore does: history/ deleted and extracted fresh (new files, new inodes).
function reExtract(root) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-archive-'));
  fs.cpSync(path.join(root, 'history'), path.join(copy, 'history'), { recursive: true });
  fs.rmSync(path.join(root, 'history'), { recursive: true, force: true });
  fs.cpSync(path.join(copy, 'history'), path.join(root, 'history'), { recursive: true });
  fs.rmSync(copy, { recursive: true, force: true });
}

test('a publish builds a complete snapshot, records it, and links its marker', async (t) => {
  const { root, make } = setup(t);
  const { store, publisher } = make();
  assert.deepEqual(publisher.checkAtStartup(), { outcome: 'none' });
  await add(store, 'sam', 'first');
  await add(store, 'riley', 'hello');
  const id = await publisher.publish();
  assert.match(id, SNAP_RE);
  const dir = path.join(root, 'history', id);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['COMPLETE', 'IDENTITY', 'manifest.json', 'members']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'members')).sort(), ['riley', 'sam']);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.members, [{ id: 'riley', version: 1 }, { id: 'sam', version: 1 }]);
  assert.equal(fs.statSync(path.join(root, 'live', 'markers', id)).ino, fs.statSync(path.join(dir, 'IDENTITY')).ino);
  const state = JSON.parse(fs.readFileSync(path.join(root, 'live', 'publish.json'), 'utf8'));
  assert.equal(state.published.id, id);
  assert.equal(state.intent, undefined);
  assert.deepEqual(fs.readdirSync(path.join(root, 'live')).filter((n) => n.startsWith('.')), [], 'no staging left');
});

test('a plain restart, even after a chmod of history/, is ours: newer captures are kept', async (t) => {
  const { root, make } = setup(t);
  const first = make();
  await add(first.store, 'sam', 'backed up');
  await first.publisher.publish();
  await add(first.store, 'sam', 'newer than the backup');
  for (const dir of [path.join(root, 'history'), ...fs.readdirSync(path.join(root, 'history')).map((n) => path.join(root, 'history', n))]) fs.chmodSync(dir, 0o750);
  const again = make();
  assert.equal(again.publisher.checkAtStartup().outcome, 'ours');
  assert.deepEqual(items(root, 'sam'), ['backed up', 'newer than the backup']);
});

test('a publish interrupted before or after the rename is ours, never a restore', async (t) => {
  const { root, make } = setup(t);
  const { store, publisher } = make();
  await add(store, 'sam', 'one');
  const a = await publisher.publish();
  const b = await publisher.publish();
  const stateFile = path.join(root, 'live', 'publish.json');
  const { published: bIdentity } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  // After the rename, before the record: published still names a, the intent names b.
  const aIdentity = { id: a, dev: String(fs.statSync(path.join(root, 'history', a, 'IDENTITY'), { bigint: true }).dev), ino: String(fs.statSync(path.join(root, 'history', a, 'IDENTITY'), { bigint: true }).ino) };
  fs.writeFileSync(stateFile, JSON.stringify({ published: aIdentity, intent: bIdentity }));
  assert.deepEqual(make().publisher.checkAtStartup(), { outcome: 'ours', id: b, finished: true });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).published.id, b);
  // Before the rename: an intent for a snapshot that never reached history/, and its staging left behind.
  fs.writeFileSync(stateFile, JSON.stringify({ published: bIdentity, intent: { id: 'snap-20261202T130000Z-deadbeef', dev: '1', ino: '2' } }));
  fs.mkdirSync(path.join(root, 'live', '.staging-snap-20261202T130000Z-deadbeef'));
  assert.equal(make().publisher.checkAtStartup().outcome, 'ours');
  assert.equal(fs.existsSync(path.join(root, 'live', '.staging-snap-20261202T130000Z-deadbeef')), false);
  assert.deepEqual(items(root, 'sam'), ['one']);
});

test('a restore (even of the very snapshot we recorded) replaces live/, clears tokens, and settles', async (t) => {
  const { root, make } = setup(t);
  const first = make();
  await first.store.change('sam', (draft) => { issueToken(draft); });
  await add(first.store, 'sam', 'in the backup');
  await first.publisher.publish();
  await add(first.store, 'sam', 'after the backup');
  reExtract(root);

  const after = make();
  const start = after.publisher.checkAtStartup();
  assert.equal(start.outcome, 'restored');
  const state = JSON.parse(fs.readFileSync(path.join(root, 'live', 'members', 'sam', 'stash.json'), 'utf8'));
  assert.deepEqual(state.items.map((i) => i.sharedText), ['in the backup'], 'captures after the backup are lost: the honest limit');
  assert.equal(state.token, null, 'a token replaced after the backup can never come back');
  assert.equal(state.settings.restoredFrom, start.from);
  assert.equal(fs.existsSync(path.join(root, 'live', 'restore.json')), false, 'the restore finished and adopted the snapshot');
  // A restart before any new publish, and one after, both find our own snapshot: the restore never runs twice.
  assert.equal(make().publisher.checkAtStartup().outcome, 'ours');
  await add(after.store, 'sam', 'captured days after the restore');
  await after.publisher.publish();
  assert.equal(make().publisher.checkAtStartup().outcome, 'ours');
  assert.deepEqual(items(root, 'sam'), ['in the backup', 'captured days after the restore']);
});

test('a restore that crashes midway is redone', async (t) => {
  const { root, make } = setup(t);
  const first = make();
  await add(first.store, 'sam', 'in the backup');
  const id = await first.publisher.publish();
  await add(first.store, 'sam', 'after');
  // The restore's intent was written, then the crash (before the snapshot was adopted).
  fs.writeFileSync(path.join(root, 'live', 'restore.json'), JSON.stringify({ from: id, at: '2026-12-02T12:00:00Z' }));
  fs.mkdirSync(path.join(root, 'live', `.restore-${id}`));
  const again = make();
  assert.deepEqual(again.publisher.checkAtStartup(), { outcome: 'restored', from: id, redone: true });
  assert.deepEqual(items(root, 'sam'), ['in the backup']);
});

test('only the newest two snapshots and their marker links are kept', async (t) => {
  const { root, make } = setup(t);
  const { store, publisher } = make();
  await add(store, 'sam', 'x');
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push(await publisher.publish());
  assert.deepEqual(fs.readdirSync(path.join(root, 'history')).sort(), ids.slice(2));
  assert.deepEqual(fs.readdirSync(path.join(root, 'live', 'markers')).sort(), ids.slice(2));
});

test('each member is copied as of one commit, and a stash that cannot load is still backed up', async (t) => {
  const { root, make } = setup(t);
  const { store, publisher } = make();
  await add(store, 'sam', 'one');
  // A change in flight while the publish runs: the snapshot holds a committed version, never half of one.
  let release;
  const slow = store.change('sam', async (draft) => { await new Promise((r) => { release = r; }); capture(draft, { text: 'two' }); });
  const publishing = publisher.publish();
  await new Promise((r) => setTimeout(r, 20));
  release();
  await slow;
  const id = await publishing;
  const snap = JSON.parse(fs.readFileSync(path.join(root, 'history', id, 'members', 'sam', 'stash.json'), 'utf8'));
  assert.equal(snap.version, 2, 'queued behind the change, so it holds the change whole');

  fs.mkdirSync(path.join(root, 'live', 'members', 'riley'));
  fs.writeFileSync(path.join(root, 'live', 'members', 'riley', 'stash.json'), '{damaged');
  const next = await createPublisher({ root, store: createStore({ root }), log: quiet }).publish();
  assert.equal(fs.readFileSync(path.join(root, 'history', next, 'members', 'riley', 'stash.json'), 'utf8'), '{damaged');
});

test('every commit is reported, so changes get published', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seen = [];
  const store = createStore({ root, onCommit: (member) => seen.push(member) });
  await add(store, 'sam', 'x');
  await store.change('sam', () => unchanged('nothing to save'));
  await store.change('sam', () => { throw new Error('refused'); }).catch(() => {});
  assert.deepEqual(seen, ['sam'], 'only a real commit is reported');
});

test('publishes in the same second (or with the clock stepping back) never make a restart look like a restore', async (t) => {
  for (let run = 0; run < 20; run += 1) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-publish-'));
    try {
      const store = createStore({ root });
      let clock = Date.parse('2026-12-02T12:00:00Z');
      const publisher = createPublisher({ root, store, now: () => clock, log: quiet });
      await add(store, 'sam', 'one');
      await publisher.publish();
      await add(store, 'sam', 'two');
      await publisher.publish();
      clock -= 60 * 1000;
      await add(store, 'sam', 'three');
      await publisher.publish();
      const ids = publisher.snapshots().map((s) => s.id);
      assert.equal(ids.length, 2);
      const again = createPublisher({ root, store: createStore({ root }), log: quiet });
      assert.equal(again.checkAtStartup().outcome, 'ours', `run ${run}: ${ids.join(', ')}`);
      assert.deepEqual(items(root, 'sam'), ['one', 'two', 'three']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('a crash between the marker link and the intent keeps the previous snapshot as ours', async (t) => {
  const { root, make } = setup(t);
  const { store, publisher } = make();
  await add(store, 'sam', 'one');
  const id = await publisher.publish();
  // A link for a snapshot that never got an intent, and its staging.
  fs.mkdirSync(path.join(root, 'live', '.staging-snap-20261202T130000Z-0000-deadbeef'));
  fs.writeFileSync(path.join(root, 'live', 'markers', 'snap-20261202T130000Z-0000-deadbeef'), 'x');
  fs.mkdirSync(path.join(root, 'live', '.trash-snap-20261202T110000Z-0000-cafebabe'));
  fs.writeFileSync(path.join(root, 'live', 'publish.json.123.abcd.tmp'), '{');
  assert.deepEqual(make().publisher.checkAtStartup(), { outcome: 'ours', id });
  assert.deepEqual(fs.readdirSync(path.join(root, 'live')).filter((n) => n.startsWith('.') || n.endsWith('.tmp')), [], 'leftovers cleaned');
});

test('a real tar backup and restore round trip is detected, and a plain tar-less restart is not', async (t) => {
  const { root, make } = setup(t);
  const first = make();
  await add(first.store, 'sam', 'in the backup');
  await first.publisher.publish();
  const archive = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-tar-')), 'history.tgz');
  t.after(() => fs.rmSync(path.dirname(archive), { recursive: true, force: true }));
  execFileSync('tar', ['-C', root, '-czf', archive, 'history']);
  await add(first.store, 'sam', 'after the backup');
  assert.equal(make().publisher.checkAtStartup().outcome, 'ours');
  fs.rmSync(path.join(root, 'history'), { recursive: true, force: true });
  execFileSync('tar', ['-C', root, '-xzf', archive]);
  assert.equal(make().publisher.checkAtStartup().outcome, 'restored');
  assert.deepEqual(items(root, 'sam'), ['in the backup']);
  assert.equal(make().publisher.checkAtStartup().outcome, 'ours');
});
