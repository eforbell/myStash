'use strict';

// The backed-up history/ (docs/plan.md, "Backups: a published snapshot"). Home Base backs up history/ with tar while
// the app runs, and a change during that read fails the backup cleanly, so the app never writes history/ in place:
//
//   1. build live/.staging-<id>/ outside history/: each member's stash.json as of one commit (copied inside that
//      member's chain), an IDENTITY marker, manifest.json, then COMPLETE; fsync everything;
//   2. hard-link the marker to live/markers/<id> and fsync live/markers/ (so a recorded inode always has a durable
//      link holding it: the filesystem can't hand that number to another file while it is tracked);
//   3. write the intent (id and the marker's inode) to live/publish.json, durably;
//   4. rename staging to history/<id> in one step; fsync history/ and live/;
//   5. record it as published in live/publish.json;
//   6. move snapshots older than the previous one out of history/ (one rename each) into live/.trash-*, then delete.
//
// Snapshot ids sort strictly in publish order (a new id is always after the last one), but detection never relies
// on order: at startup the snapshot our record names (published, or the intent of an interrupted publish) is ours
// if it is still in history/, its IDENTITY marker has the recorded inode, and live/markers/ still links that very
// file. Home Base's restore re-creates history/ from the archive, so every marker is a new file: a new inode, and no
// link in live/markers/ (the archive holds history/ only). A chmod or chown changes neither. The device number is
// not compared (it can change across reboots on some filesystems); both files are stat'd together instead.
//
// Anything else is a restore, from the newest valid snapshot: it replaces live/members/, every stash token is
// cleared (a token replaced after the backup must not come back), and the restored snapshot is adopted as ours
// (linked and recorded) before live/restore.json, which makes an interrupted restore redo itself, is removed.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SNAP_RE = /^snap-(\d{8}T\d{6}Z)-(\d{4})-([0-9a-f]{8})$/;
const MEMBER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LEFTOVER = /^\.(staging|restore|replaced|trash)-|\.tmp$/;

function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeDurable(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    let offset = 0;
    const buffer = Buffer.from(text, 'utf8');
    while (offset < buffer.length) {
      const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
      if (!(written > 0)) throw new Error(`write stopped after ${offset} of ${buffer.length} bytes`);
      offset += written;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Replaces file atomically and durably: temp, fsync, rename, fsync the directory.
function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeDurable(temp, text);
  fs.renameSync(temp, file);
  fsyncPath(path.dirname(file));
}

// Makes dir (and parents below root) exist durably.
function ensureDir(dir, root) {
  const chain = [];
  for (let at = dir; at !== root && !fs.existsSync(at); at = path.dirname(at)) chain.unshift(at);
  for (const at of chain) {
    fs.mkdirSync(at, { mode: 0o700 });
    fsyncPath(path.dirname(at));
  }
}

const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

// A snapshot id that sorts after `after` (the newest existing id), whatever the clock says: same second, or a clock
// that stepped back, just takes the next sequence number.
function nextSnapshotId(ms, after) {
  let stamp = stampOf(ms);
  let seq = 0;
  const last = after ? SNAP_RE.exec(after) : null;
  if (last && stamp <= last[1]) {
    stamp = last[1];
    seq = Number(last[2]) + 1;
  }
  return `snap-${stamp}-${String(seq).padStart(4, '0')}-${crypto.randomBytes(4).toString('hex')}`;
}

const inodeOf = (file) => String(fs.statSync(file, { bigint: true }).ino);

// createPublisher({ root, store, now, keep, log }) → { checkAtStartup, publish, noteChange, publishNow, startHourly,
// stop, snapshots }. noteChange() asks for a publish 15 minutes after the first change since the last one (and marks
// the stash changed for the hourly publish); publishNow() asks for one at once (token replacement). Publishes never
// overlap.
function createPublisher({ root, store, now = () => Date.now(), keep = 2, delayMs = 15 * 60 * 1000, hourlyMs = 60 * 60 * 1000, log = console } = {}) {
  const rootDir = path.resolve(root);
  const liveDir = path.join(rootDir, 'live');
  const membersDir = path.join(liveDir, 'members');
  const markersDir = path.join(liveDir, 'markers');
  const historyDir = path.join(rootDir, 'history');
  const stateFile = path.join(liveDir, 'publish.json');
  const restoreFile = path.join(liveDir, 'restore.json');

  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

  // Valid snapshots (with COMPLETE), oldest first.
  function snapshots() {
    let names = [];
    try { names = fs.readdirSync(historyDir); } catch { return []; }
    return names.filter((n) => SNAP_RE.test(n) && fs.existsSync(path.join(historyDir, n, 'COMPLETE'))).sort()
      .map((id) => ({ id, dir: path.join(historyDir, id) }));
  }

  // Whether the snapshot a record names is ours: still in history/ with COMPLETE, its marker has the recorded inode,
  // and live/markers/<id> is that very file now (same device and inode, stat'd together).
  function isOurs(recorded) {
    if (!recorded || !SNAP_RE.test(String(recorded.id))) return false;
    const dir = path.join(historyDir, recorded.id);
    try {
      if (!fs.existsSync(path.join(dir, 'COMPLETE'))) return false;
      const marker = fs.statSync(path.join(dir, 'IDENTITY'), { bigint: true });
      const link = fs.statSync(path.join(markersDir, recorded.id), { bigint: true });
      return String(marker.ino) === String(recorded.ino) && marker.ino === link.ino && marker.dev === link.dev;
    } catch {
      return false;
    }
  }

  // Copies one member's committed state into staging, inside that member's chain. A stash the store can't load is
  // copied byte for byte, so a backup never loses it; any other failure fails the publish.
  async function stageMember(memberId, stagingMembers) {
    const dir = path.join(stagingMembers, memberId);
    fs.mkdirSync(dir, { mode: 0o700 });
    try {
      const version = await store.withMember(memberId, (state) => {
        writeDurable(path.join(dir, 'stash.json'), JSON.stringify(state));
        return state.version;
      });
      fsyncPath(dir);
      return { id: memberId, version };
    } catch (error) {
      if (!error || !['corrupt', 'unavailable'].includes(error.code)) throw error;
      fs.rmSync(path.join(dir, 'stash.json'), { force: true });
      fs.copyFileSync(path.join(membersDir, memberId, 'stash.json'), path.join(dir, 'stash.json'));
      fsyncPath(path.join(dir, 'stash.json'));
      fsyncPath(dir);
      log.error(`MyStash: backed up ${memberId}'s stash as it is on disk (it can't be loaded: ${error.message})`);
      return { id: memberId, version: null, raw: true };
    }
  }

  function memberIds() {
    let entries = [];
    try { entries = fs.readdirSync(membersDir, { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return entries.filter((e) => e.isDirectory() && MEMBER_RE.test(e.name) && fs.existsSync(path.join(membersDir, e.name, 'stash.json')))
      .map((e) => e.name).sort();
  }

  // Links the snapshot's marker into live/markers/<id> (replacing any old link) and fsyncs. Returns its inode.
  function linkMarker(id) {
    ensureDir(markersDir, rootDir);
    const marker = path.join(historyDir, id, 'IDENTITY');
    const staged = path.join(liveDir, `.staging-${id}`, 'IDENTITY');
    const source = fs.existsSync(staged) ? staged : marker;
    const temp = path.join(markersDir, `.${id}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.linkSync(source, temp);
    fs.renameSync(temp, path.join(markersDir, id));
    fsyncPath(markersDir);
    return inodeOf(source);
  }

  let running = Promise.resolve();
  function serialize(task) {
    const result = running.then(task);
    running = result.catch(() => {});
    return result;
  }

  let dirty = false;

  // One publish. Resolves to the new snapshot's id.
  function publish() {
    return serialize(async () => {
      const wasDirty = dirty;
      dirty = false;
      ensureDir(liveDir, rootDir);
      const all = snapshots();
      const id = nextSnapshotId(now(), all.length ? all[all.length - 1].id : null);
      const staging = path.join(liveDir, `.staging-${id}`);
      fs.mkdirSync(staging, { mode: 0o700 });
      try {
        const stagingMembers = path.join(staging, 'members');
        fs.mkdirSync(stagingMembers, { mode: 0o700 });
        const members = [];
        for (const memberId of memberIds()) members.push(await stageMember(memberId, stagingMembers));
        fsyncPath(stagingMembers);
        writeDurable(path.join(staging, 'IDENTITY'), `${crypto.randomBytes(16).toString('hex')}\n`);
        writeDurable(path.join(staging, 'manifest.json'), `${JSON.stringify({ format: 1, id, at: new Date(now()).toISOString(), members })}\n`);
        writeDurable(path.join(staging, 'COMPLETE'), `${new Date(now()).toISOString()}\n`);
        fsyncPath(staging);

        const ino = linkMarker(id);
        const state = readJson(stateFile, {});
        writeAtomic(stateFile, `${JSON.stringify({ published: state.published || null, intent: { id, ino } })}\n`);

        ensureDir(historyDir, rootDir);
        fs.renameSync(staging, path.join(historyDir, id));
        fsyncPath(historyDir);
        fsyncPath(liveDir);
        writeAtomic(stateFile, `${JSON.stringify({ published: { id, ino } })}\n`);
      } catch (error) {
        dirty = dirty || wasDirty;
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
      }
      // A publish that landed stays a success, whatever pruning does.
      try { prune(id); } catch (error) { log.error(`MyStash: pruning old snapshots failed: ${error.message}`); }
      return id;
    });
  }

  // Keeps the newest `keep` snapshots. An old one leaves history/ in a single rename (into live/.trash-*), and only
  // then is deleted, so history/ never holds a half-deleted snapshot. Marker links to gone snapshots go too.
  function prune(currentId) {
    const all = snapshots();
    const old = all.slice(0, Math.max(0, all.length - keep)).filter((s) => s.id !== currentId);
    for (const snap of old) fs.renameSync(snap.dir, path.join(liveDir, `.trash-${snap.id}`));
    if (old.length) { fsyncPath(historyDir); fsyncPath(liveDir); }
    emptyTrash();
    let links = [];
    try { links = fs.readdirSync(markersDir); } catch { links = []; }
    const kept = new Set(snapshots().map((s) => s.id));
    for (const name of links) if (!kept.has(name)) fs.rmSync(path.join(markersDir, name), { force: true });
  }

  function emptyTrash() {
    for (const name of fs.readdirSync(liveDir)) {
      if (name.startsWith('.trash-')) fs.rmSync(path.join(liveDir, name), { recursive: true, force: true });
    }
  }

  // Replaces live/members with the snapshot's, clearing every stash token, then adopts the snapshot as ours.
  // Redone from the start if interrupted (live/restore.json is removed last).
  function restoreFrom(snap, at) {
    writeAtomic(restoreFile, `${JSON.stringify({ from: snap.id, at: new Date(at).toISOString() })}\n`);
    const incoming = path.join(liveDir, `.restore-${snap.id}`);
    fs.rmSync(incoming, { recursive: true, force: true });
    fs.mkdirSync(incoming, { mode: 0o700 });
    const source = path.join(snap.dir, 'members');
    let names = [];
    try { names = fs.readdirSync(source); } catch { names = []; }
    for (const memberId of names.filter((n) => MEMBER_RE.test(n))) {
      let text;
      try { text = fs.readFileSync(path.join(source, memberId, 'stash.json'), 'utf8'); } catch (error) {
        log.error(`MyStash: the backup has no readable stash for ${memberId}; skipped (${error.message})`);
        continue;
      }
      let out = text;
      try {
        const state = JSON.parse(text);
        if (state.token) state.token = null;
        state.settings = { ...(state.settings || {}), restoredFrom: snap.id, restoredAt: new Date(at).toISOString() };
        out = JSON.stringify(state);
      } catch { /* a stash that was backed up raw stays raw; the store refuses it as before */ }
      fs.mkdirSync(path.join(incoming, memberId), { mode: 0o700 });
      writeDurable(path.join(incoming, memberId, 'stash.json'), out);
      fsyncPath(path.join(incoming, memberId));
    }
    fsyncPath(incoming);
    const previous = path.join(liveDir, `.replaced-${snap.id}`);
    fs.rmSync(previous, { recursive: true, force: true });
    if (fs.existsSync(membersDir)) fs.renameSync(membersDir, previous);
    fs.renameSync(incoming, membersDir);
    fsyncPath(liveDir);
    fs.rmSync(previous, { recursive: true, force: true });
    // Adopt: the restored snapshot is ours from now on, so a restart never restores again.
    const ino = linkMarker(snap.id);
    writeAtomic(stateFile, `${JSON.stringify({ published: { id: snap.id, ino } })}\n`);
    fs.rmSync(restoreFile, { force: true });
    fsyncPath(liveDir);
  }

  // Before the store loads: 'none' (nothing published yet), 'ours', or 'restored' (live/ now holds the snapshot,
  // tokens cleared, and the snapshot adopted).
  function checkAtStartup() {
    ensureDir(liveDir, rootDir);
    for (const name of fs.readdirSync(liveDir)) {
      if (LEFTOVER.test(name)) fs.rmSync(path.join(liveDir, name), { recursive: true, force: true });
    }
    let markerNames = [];
    try { markerNames = fs.readdirSync(markersDir); } catch { markerNames = []; }
    for (const name of markerNames) if (name.endsWith('.tmp')) fs.rmSync(path.join(markersDir, name), { force: true });

    const all = snapshots();
    const pending = readJson(restoreFile, null);
    if (pending) {
      const snap = all.find((s) => s.id === pending.from);
      if (snap) {
        restoreFrom(snap, Date.parse(pending.at) || now());
        return { outcome: 'restored', from: snap.id, redone: true };
      }
      fs.rmSync(restoreFile, { force: true });
      fsyncPath(liveDir);
    }
    // An intent survives only when a publish was interrupted: if its snapshot made it into history/, it is the
    // newer one, so it is checked first. If it didn't, the previously published snapshot is still ours.
    const state = readJson(stateFile, {});
    if (isOurs(state.intent)) {
      writeAtomic(stateFile, `${JSON.stringify({ published: state.intent })}\n`);
      return { outcome: 'ours', id: state.intent.id, finished: true };
    }
    if (isOurs(state.published)) return { outcome: 'ours', id: state.published.id };
    const newest = all[all.length - 1];
    if (!newest) return { outcome: 'none' };
    restoreFrom(newest, now());
    return { outcome: 'restored', from: newest.id };
  }

  let timer = null;
  let hourly = null;
  const report = (error) => log.error(`MyStash: publishing a snapshot failed: ${error.message}`);
  function schedule(ms) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      publish().catch(report);
    }, ms);
    if (timer.unref) timer.unref();
  }
  function noteChange() {
    dirty = true;
    schedule(delayMs);
  }
  function publishNow() {
    dirty = true;
    if (timer) { clearTimeout(timer); timer = null; }
    schedule(0);
  }
  // Hourly, but only when something changed since the last publish (fewer writes to history/, fewer collisions
  // with a running backup).
  function startHourly() {
    hourly = setInterval(() => { if (dirty) publish().catch(report); }, hourlyMs);
    if (hourly.unref) hourly.unref();
  }
  function stop() {
    if (timer) clearTimeout(timer);
    if (hourly) clearInterval(hourly);
    timer = null;
    hourly = null;
  }

  return { checkAtStartup, publish, noteChange, publishNow, startHourly, stop, snapshots };
}

module.exports = { createPublisher, nextSnapshotId, SNAP_RE };
