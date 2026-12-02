'use strict';

// The backed-up history/ (docs/plan.md, "Backups: a published snapshot"). Home Base backs up history/ with tar while
// the app runs, and a change during that read fails the backup cleanly, so the app never writes history/ in place:
//
//   1. build live/.staging-<id>/ outside history/: each member's stash.json as of one commit (copied inside that
//      member's chain), an IDENTITY marker, manifest.json, then COMPLETE; fsync everything;
//   2. hard-link the marker to live/markers/<id> and fsync live/markers/ (so a recorded inode always has a durable
//      link holding it: the filesystem can't hand that number to another file while it is tracked);
//   3. write the intent (id, marker device and inode) to live/publish.json, durably;
//   4. rename staging to history/<id> in one step, and fsync history/;
//   5. record it as published in live/publish.json;
//   6. remove snapshots (and their marker links) older than the previous one.
//
// Restore detection, at startup, before the store loads: the newest valid snapshot is ours if its IDENTITY marker is
// the very file (same device and inode) our record names and live/markers/ still links. Home Base's restore
// re-creates history/ from the archive, so every marker is a new file: a new inode, and no link in live/markers/
// (the archive holds history/ only). A chmod or chown changes neither. Anything that isn't ours is a restore: the
// snapshot replaces live/members/, every stash token is cleared (a token replaced after the backup must not come
// back), and a fresh snapshot is published at once. live/restore.json makes a restore that crashes midway redo.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SNAP_RE = /^snap-(\d{8}T\d{6}Z)-([0-9a-f]{8})$/;
const MEMBER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeDurable(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    let offset = 0;
    const buffer = Buffer.from(text, 'utf8');
    while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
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

function snapshotId(ms) {
  const stamp = new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `snap-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

function identityOf(file) {
  const st = fs.statSync(file, { bigint: true });
  return { dev: String(st.dev), ino: String(st.ino) };
}

const sameIdentity = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);

// createPublisher({ root, store, now, keep }) → { checkAtStartup, publish, noteChange, publishNow, stop }.
// noteChange() asks for a publish 15 minutes after the first change since the last one; publishNow() asks for one
// at once (token replacement). Publishes never overlap.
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

  // Whether a snapshot is the one our record names, by its marker's identity and our durable link to it.
  function isOurs(snap, recorded) {
    if (!recorded || recorded.id !== snap.id) return false;
    let marker;
    let link;
    try { marker = identityOf(path.join(snap.dir, 'IDENTITY')); link = identityOf(path.join(markersDir, snap.id)); } catch { return false; }
    return sameIdentity(marker, recorded) && sameIdentity(link, recorded);
  }

  // Copies one member's committed state into staging, inside that member's chain. A stash that can't be loaded is
  // copied byte for byte, so a backup never loses it.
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
      if (error && error.code === 'bad_member') throw error;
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

  let running = Promise.resolve();
  function serialize(task) {
    const result = running.then(task);
    running = result.catch(() => {});
    return result;
  }

  // One publish. Resolves to the new snapshot's id.
  function publish() {
    return serialize(async () => {
      const id = snapshotId(now());
      const staging = path.join(liveDir, `.staging-${id}`);
      ensureDir(liveDir, rootDir);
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

        ensureDir(markersDir, rootDir);
        fs.linkSync(path.join(staging, 'IDENTITY'), path.join(markersDir, id));
        fsyncPath(markersDir);
        const identity = { id, ...identityOf(path.join(staging, 'IDENTITY')) };
        const state = readJson(stateFile, {});
        writeAtomic(stateFile, `${JSON.stringify({ ...state, intent: identity })}\n`);

        ensureDir(historyDir, rootDir);
        fs.renameSync(staging, path.join(historyDir, id));
        fsyncPath(historyDir);
        writeAtomic(stateFile, `${JSON.stringify({ published: identity })}\n`);
      } catch (error) {
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
      }
      prune(id);
      return id;
    });
  }

  // Keeps the newest `keep` snapshots (the one just published and the one before it), and their marker links.
  function prune(currentId) {
    const all = snapshots();
    const old = all.slice(0, Math.max(0, all.length - keep)).filter((s) => s.id !== currentId);
    for (const snap of old) {
      fs.rmSync(snap.dir, { recursive: true, force: true });
      fs.rmSync(path.join(markersDir, snap.id), { force: true });
    }
    // Links to snapshots that are gone (an interrupted publish, a pruned one).
    let links = [];
    try { links = fs.readdirSync(markersDir); } catch { links = []; }
    const live = new Set(snapshots().map((s) => s.id));
    const intent = readJson(stateFile, {}).intent;
    for (const name of links) if (!live.has(name) && !(intent && intent.id === name)) fs.rmSync(path.join(markersDir, name), { force: true });
    if (old.length) fsyncPath(historyDir);
  }

  // Replaces live/members with the snapshot's, clearing every stash token. Redone from the start if interrupted.
  function restoreFrom(snap, at) {
    writeAtomic(restoreFile, `${JSON.stringify({ from: snap.id, at: new Date(at).toISOString() })}\n`);
    const incoming = path.join(liveDir, `.restore-${snap.id}`);
    fs.rmSync(incoming, { recursive: true, force: true });
    fs.mkdirSync(incoming, { mode: 0o700 });
    const source = path.join(snap.dir, 'members');
    let names = [];
    try { names = fs.readdirSync(source); } catch { names = []; }
    for (const memberId of names.filter((n) => MEMBER_RE.test(n))) {
      const text = fs.readFileSync(path.join(source, memberId, 'stash.json'), 'utf8');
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
  }

  // Before the store loads: 'none' (nothing published yet), 'ours', or 'restored' (live/ now holds the snapshot).
  // After 'restored' the caller loads the store and calls publish() so the next start finds our own snapshot.
  function checkAtStartup() {
    ensureDir(liveDir, rootDir);
    for (const name of fs.readdirSync(liveDir)) {
      if (name.startsWith('.staging-') || name.startsWith('.restore-') || name.startsWith('.replaced-')) {
        fs.rmSync(path.join(liveDir, name), { recursive: true, force: true });
      }
    }
    const pending = readJson(restoreFile, null);
    const all = snapshots();
    if (pending) {
      const snap = all.find((s) => s.id === pending.from);
      if (snap) { restoreFrom(snap, Date.parse(pending.at) || now()); return { outcome: 'restored', from: snap.id, redone: true }; }
      fs.rmSync(restoreFile, { force: true });
    }
    const newest = all[all.length - 1];
    if (!newest) return { outcome: 'none' };
    const state = readJson(stateFile, {});
    if (isOurs(newest, state.published)) return { outcome: 'ours', id: newest.id };
    if (isOurs(newest, state.intent)) {
      writeAtomic(stateFile, `${JSON.stringify({ published: state.intent })}\n`);
      return { outcome: 'ours', id: newest.id, finished: true };
    }
    restoreFrom(newest, now());
    return { outcome: 'restored', from: newest.id };
  }

  // Called once the restore's fresh snapshot is published.
  function restoreDone() {
    fs.rmSync(restoreFile, { force: true });
    if (fs.existsSync(liveDir)) fsyncPath(liveDir);
  }

  let timer = null;
  let hourly = null;
  function schedule(ms) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      publish().catch((error) => log.error(`MyStash: publishing a snapshot failed: ${error.message}`));
    }, ms);
    if (timer.unref) timer.unref();
  }
  const noteChange = () => schedule(delayMs);
  function publishNow() {
    if (timer) { clearTimeout(timer); timer = null; }
    schedule(0);
  }
  function startHourly() {
    hourly = setInterval(() => publish().catch((error) => log.error(`MyStash: publishing a snapshot failed: ${error.message}`)), hourlyMs);
    if (hourly.unref) hourly.unref();
  }
  function stop() {
    if (timer) clearTimeout(timer);
    if (hourly) clearInterval(hourly);
    timer = null;
    hourly = null;
  }

  return { checkAtStartup, publish, restoreDone, noteChange, publishNow, startHourly, stop, snapshots };
}

module.exports = { createPublisher, SNAP_RE };
