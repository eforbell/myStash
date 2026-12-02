'use strict';

// The per-member store (docs/plan.md, "Storage"). Each member's whole state is one file, live/members/<id>/stash.json,
// so every change is one atomic commit:
//
//   write a temp file, fsync it, rename it over stash.json, fsync the directory;
//   only then does the new state become the in-memory state, and only then does the caller get its answer.
//
// Changes to one member run one at a time, in order, through that member's chain. Nothing else writes the file.
// If the rename happened but the directory fsync failed, memory and disk may disagree, so the member is taken out
// of service and reloaded from disk before anything else reads or writes it.

const fs = require('fs');
const path = require('path');

const FORMAT = 1;
const STATE_FILE = 'stash.json';
const TEMP_FILE = /^\.stash\.json\.[\w.-]+\.tmp$/;
// Home Base member ids are opaque text. Anything that isn't a plain name can't become a directory here.
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Idempotency keys are kept this long, whatever happens to the token meanwhile (docs/plan.md, "Intake auth").
const KEY_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

class StoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

// A mutate function returns unchanged(result) to answer without writing anything.
const UNCHANGED = Symbol('unchanged');
function unchanged(result) {
  return { [UNCHANGED]: true, result };
}

function emptyState(memberId) {
  return {
    format: FORMAT,
    memberId,
    version: 0,
    items: [],
    idempotency: {},
    pendingCancels: [],
    token: null,
    settings: {},
    counts: {},
  };
}

function validMemberId(memberId) {
  if (typeof memberId !== 'string' || !MEMBER_ID.test(memberId)) {
    throw new StoreError('bad_member', `not a member id this store accepts: '${String(memberId).slice(0, 80)}'`);
  }
  return memberId;
}

function fsyncDir(fsImpl, dir) {
  const fd = fsImpl.openSync(dir, 'r');
  try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
}

function createStore({ root, fsImpl = fs, now = () => Date.now() } = {}) {
  if (!root) throw new Error('createStore needs the root directory');
  const membersDir = path.join(root, 'live', 'members');
  const slots = new Map();
  let tempSeq = 0;

  const memberDir = (memberId) => path.join(membersDir, memberId);
  const stateFile = (memberId) => path.join(memberDir(memberId), STATE_FILE);

  // Reads a member's committed state from disk, or a fresh one if it has none yet. Leftover temp files from an
  // interrupted write are removed: the rename never happened, so they were never committed.
  function loadFromDisk(memberId) {
    const dir = memberDir(memberId);
    let names = [];
    try { names = fsImpl.readdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of names) if (TEMP_FILE.test(name)) fsImpl.rmSync(path.join(dir, name), { force: true });
    let text;
    try { text = fsImpl.readFileSync(stateFile(memberId), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return emptyState(memberId);
      throw error;
    }
    let state;
    try { state = JSON.parse(text); } catch (error) {
      throw new StoreError('corrupt', `${memberId}'s stash.json is not valid JSON`, { cause: error });
    }
    if (!state || state.format !== FORMAT || state.memberId !== memberId || !Number.isSafeInteger(state.version)) {
      throw new StoreError('corrupt', `${memberId}'s stash.json is not a format-${FORMAT} stash for that member`);
    }
    return state;
  }

  function slot(memberId) {
    validMemberId(memberId);
    let s = slots.get(memberId);
    if (!s) {
      s = { state: null, offline: true, chain: Promise.resolve() };
      slots.set(memberId, s);
    }
    // First use, or back in service after an uncertain write: (re)load what is actually on disk.
    if (s.offline) {
      s.state = loadFromDisk(memberId);
      s.offline = false;
    }
    return s;
  }

  // The commit. Returns only once the new state is durable; throws without touching memory otherwise.
  function commit(memberId, state) {
    const dir = memberDir(memberId);
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.${STATE_FILE}.${process.pid}-${++tempSeq}.tmp`);
    const fd = fsImpl.openSync(temp, 'wx', 0o600);
    try {
      try {
        fsImpl.writeSync(fd, JSON.stringify(state));
        fsImpl.fsyncSync(fd);
      } finally {
        fsImpl.closeSync(fd);
      }
      fsImpl.renameSync(temp, stateFile(memberId));
    } catch (error) {
      fsImpl.rmSync(temp, { force: true });
      throw new StoreError('write_failed', `couldn't save ${memberId}'s stash`, { cause: error });
    }
    try {
      fsyncDir(fsImpl, dir);
    } catch (error) {
      throw new StoreError('uncertain', `${memberId}'s stash was written but may not be durable`, { cause: error });
    }
  }

  function pruneKeys(state, at) {
    for (const [key, entry] of Object.entries(state.idempotency)) {
      if (!entry || !(at - entry.at < KEY_LIFETIME_MS)) delete state.idempotency[key];
    }
  }

  // Runs task after everything already queued for this member, whether that succeeded or not.
  function enqueue(memberId, task) {
    try { validMemberId(memberId); } catch (error) { return Promise.reject(error); }
    const s = slots.get(memberId) || slots.set(memberId, { state: null, offline: true, chain: Promise.resolve() }).get(memberId);
    const result = s.chain.then(task);
    s.chain = result.catch(() => {});
    return result;
  }

  // change(memberId, mutate): mutate gets a private copy of the state and may be async. Whatever it returns is
  // the answer, once the copy is committed. A throw, or unchanged(result), commits nothing.
  function change(memberId, mutate) {
    return enqueue(memberId, async () => {
      const s = slot(memberId);
      const draft = structuredClone(s.state);
      const outcome = await mutate(draft);
      if (outcome && outcome[UNCHANGED]) return outcome.result;
      draft.format = FORMAT;
      draft.memberId = memberId;
      draft.version = s.state.version + 1;
      pruneKeys(draft, now());
      try {
        commit(memberId, draft);
      } catch (error) {
        if (error.code === 'uncertain') s.offline = true;
        throw error;
      }
      s.state = draft;
      return outcome;
    });
  }

  // read(memberId): a copy of the member's committed state (callers can't change the store by editing it).
  function read(memberId) {
    return structuredClone(slot(memberId).state);
  }

  // Every member who has a stash on disk, loaded now, so background work owed to any of them resumes at startup.
  function loadAll() {
    let names = [];
    try { names = fsImpl.readdirSync(membersDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const loaded = [];
    for (const name of names.sort()) {
      if (!MEMBER_ID.test(name)) continue;
      slot(name);
      loaded.push(name);
    }
    return loaded;
  }

  // Runs task(stateCopy) in the member's chain without changing anything: for work that must not interleave with
  // a commit (publishing a snapshot, sweeping files).
  function withMember(memberId, task) {
    return enqueue(memberId, async () => task(structuredClone(slot(memberId).state)));
  }

  return { change, read, loadAll, withMember, memberDir };
}

module.exports = { createStore, unchanged, StoreError, FORMAT, KEY_LIFETIME_MS };
