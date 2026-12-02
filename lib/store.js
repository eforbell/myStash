'use strict';

// The per-member store (docs/plan.md, "Storage"). Each member's whole state is one file, live/members/<id>/stash.json,
// so every change is one atomic commit:
//
//   write the whole temp file, fsync it, rename it over stash.json, fsync the directory;
//   only then does the new state become the in-memory state, and only then does the caller get its answer.
//
// Changes to one member run one at a time, in order, through that member's chain. Nothing else writes the file.
// If the rename happened but the directory fsync failed, memory and disk may disagree and the rename may not be
// durable. The member is then out of service: before anything reads or writes it again, it is reloaded from disk
// and its directory must sync successfully.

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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The fields every stash must have, with their types. Checked on load and before every commit, so a malformed
// record is never written back.
function checkState(state, memberId) {
  const problem =
    !isObject(state) ? 'not an object'
      : state.format !== FORMAT ? `format ${state.format}, not ${FORMAT}`
        : state.memberId !== memberId ? 'another member\'s stash'
          : !Number.isSafeInteger(state.version) || state.version < 0 ? 'version is not a count'
            : !Array.isArray(state.items) || !state.items.every(isObject) ? 'items is not a list of records'
              : !isObject(state.idempotency) ? 'idempotency is not a map'
                : !Array.isArray(state.pendingCancels) ? 'pendingCancels is not a list'
                  : !(state.token === null || isObject(state.token)) ? 'token is malformed'
                    : !isObject(state.settings) ? 'settings is not a map'
                      : !isObject(state.counts) ? 'counts is not a map'
                        : null;
  if (problem) throw new StoreError('corrupt', `${memberId}'s stash: ${problem}`);
  return state;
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

// Writes every byte of text, however many calls it takes; a write that makes no progress is an error.
function writeAll(fsImpl, fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!(written > 0)) throw new Error(`write stopped after ${offset} of ${buffer.length} bytes`);
    offset += written;
  }
}

// onCommit(memberId), if given, is told after every successful commit (the publisher schedules a snapshot).
function createStore({ root, fsImpl = fs, now = () => Date.now(), onCommit = null } = {}) {
  if (!root) throw new Error('createStore needs the root directory');
  const rootDir = path.resolve(root);
  // The root is provisioned by whoever runs the app (Home Base's checkout), and it is the durability boundary: the
  // store creates and syncs everything below it, never the root itself or anything above it.
  let rootStat;
  try { rootStat = fsImpl.statSync(rootDir); } catch (error) {
    throw new Error(`the store's root directory must already exist: ${rootDir}`, { cause: error });
  }
  if (!rootStat.isDirectory()) throw new Error(`the store's root is not a directory: ${rootDir}`);
  const membersDir = path.join(rootDir, 'live', 'members');
  const slots = new Map();
  let tempSeq = 0;

  const memberDir = (memberId) => path.join(membersDir, validMemberId(memberId));
  const stateFile = (memberId) => path.join(memberDir(memberId), STATE_FILE);

  // Directories whose own entry this process has seen synced into their parent. Until a directory is in here, the
  // next commit (or first load) syncs its parent again, so a sync that failed once is always retried.
  const durableDirs = new Set();

  // Whether a path exists, following symlinks (a dangling link doesn't). Only ENOENT means absent; any other error
  // (EACCES, EIO) is reported, never taken for "not there".
  // Whether anything is at a path, without following a final symlink: a dangling link counts as present.
  function present(at) {
    try { fsImpl.lstatSync(at); return true; } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  function exists(at) {
    try { fsImpl.statSync(at); return true; } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  // Makes dir and every directory between it and the root exist with durable entries: creates any that are missing
  // and syncs each one's parent (the root, for the first), unless this process already did so successfully.
  function ensureDurable(dir) {
    const chain = [];
    for (let at = dir; at !== rootDir; at = path.dirname(at)) chain.unshift(at);
    for (const at of chain) {
      if (durableDirs.has(at)) continue;
      if (!present(at)) fsImpl.mkdirSync(at, { mode: 0o700 });
      fsyncDir(fsImpl, path.dirname(at));
      durableDirs.add(at);
    }
  }

  function removeTempFiles(dir) {
    let names = [];
    try { names = fsImpl.readdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of names) if (TEMP_FILE.test(name)) fsImpl.rmSync(path.join(dir, name), { force: true });
  }

  // Reads a member's committed state from disk, or a fresh one if it has none yet. Leftover temp files from an
  // interrupted write are removed: the rename never happened, so they were never committed.
  function loadFromDisk(memberId) {
    const dir = memberDir(memberId);
    removeTempFiles(dir);
    let text;
    try { text = fsImpl.readFileSync(stateFile(memberId), 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // A stash is empty only when nothing at all is there. A link (to the directory or the file) whose target is
      // missing right now means the stash is somewhere we can't reach: unavailable, never "empty", so a later
      // change can't overwrite it.
      if (present(dir) && !exists(dir)) throw new StoreError('unavailable', `${memberId}'s stash directory is a link to nothing`);
      if (present(stateFile(memberId))) throw new StoreError('unavailable', `${memberId}'s stash.json is a link to nothing`);
      return emptyState(memberId);
    }
    let state;
    try { state = JSON.parse(text); } catch (error) {
      throw new StoreError('corrupt', `${memberId}'s stash.json is not valid JSON`, { cause: error });
    }
    return checkState(state, memberId);
  }

  function newSlot() {
    return { state: null, offline: true, chain: Promise.resolve() };
  }

  function slot(memberId) {
    validMemberId(memberId);
    let s = slots.get(memberId);
    if (!s) {
      s = newSlot();
      slots.set(memberId, s);
    }
    if (s.offline) {
      // What disk shows may not be durable yet: an uncertain write in this process, or one before a restart. So an
      // existing stash is served only after its directory, and every directory above it, syncs.
      const dir = memberDir(memberId);
      if (present(dir)) {
        try {
          ensureDurable(dir);
          fsyncDir(fsImpl, dir);
        } catch (error) {
          throw new StoreError('unavailable', `${memberId}'s stash can't be made durable yet`, { cause: error });
        }
      }
      s.state = loadFromDisk(memberId);
      s.offline = false;
    }
    return s;
  }

  // The commit: writes exactly `text`. Returns once it is durable; throws without touching memory otherwise.
  function commit(memberId, text) {
    const dir = memberDir(memberId);
    const temp = path.join(dir, `.${STATE_FILE}.${process.pid}-${++tempSeq}.tmp`);
    try {
      ensureDurable(dir);
      const fd = fsImpl.openSync(temp, 'wx', 0o600);
      try {
        writeAll(fsImpl, fd, text);
        fsImpl.fsyncSync(fd);
      } finally {
        fsImpl.closeSync(fd);
      }
      fsImpl.renameSync(temp, stateFile(memberId));
    } catch (error) {
      const failure = new StoreError('write_failed', `couldn't save ${memberId}'s stash`, { cause: error });
      try { fsImpl.rmSync(temp, { force: true }); } catch (cleanupError) { failure.cleanupError = cleanupError; }
      throw failure;
    }
    try {
      fsyncDir(fsImpl, dir);
    } catch (error) {
      throw new StoreError('uncertain', `${memberId}'s stash was written but may not be durable`, { cause: error });
    }
  }

  function pruneKeys(state, at) {
    for (const [key, entry] of Object.entries(state.idempotency)) {
      const lifetime = Number.isFinite(entry && entry.ttl) && entry.ttl > 0 ? Math.min(entry.ttl, KEY_LIFETIME_MS) : KEY_LIFETIME_MS;
      if (!isObject(entry) || !(at - entry.at < lifetime)) delete state.idempotency[key];
    }
  }

  // Runs task after everything already queued for this member, whether that succeeded or not.
  function enqueue(memberId, task) {
    try { validMemberId(memberId); } catch (error) { return Promise.reject(error); }
    let s = slots.get(memberId);
    if (!s) {
      s = newSlot();
      slots.set(memberId, s);
    }
    const result = s.chain.then(task);
    s.chain = result.catch(() => {});
    return result;
  }

  // change(memberId, mutate): mutate gets a private copy of the state and may be async. Whatever it returns is
  // the answer (a copy), once the change is committed. A throw, or unchanged(result), commits nothing. Expired
  // idempotency keys are gone before mutate looks.
  function change(memberId, mutate) {
    return enqueue(memberId, async () => {
      const s = slot(memberId);
      const at = now();
      const draft = structuredClone(s.state);
      pruneKeys(draft, at);
      const outcome = await mutate(draft);
      if (outcome && outcome[UNCHANGED]) return structuredClone(outcome.result);
      draft.format = FORMAT;
      draft.memberId = memberId;
      draft.version = s.state.version + 1;
      pruneKeys(draft, at);
      // Serialize once, check what will actually be written (JSON turns holes into nulls), and write exactly that.
      const text = JSON.stringify(draft);
      const written = checkState(JSON.parse(text), memberId);
      // The answer is copied before committing, so an answer that can't be copied fails before anything is saved.
      const answer = structuredClone(outcome);
      try {
        commit(memberId, text);
      } catch (error) {
        if (error.code === 'uncertain') s.offline = true;
        throw error;
      }
      // Memory holds its own copy of what was written: nothing mutate kept a reference to can change it.
      s.state = written;
      if (onCommit) {
        try { onCommit(memberId); } catch { /* a listener never undoes a commit */ }
      }
      return answer;
    });
  }

  // read(memberId): a copy of the member's committed state (callers can't change the store by editing it).
  function read(memberId) {
    return structuredClone(slot(memberId).state);
  }

  // Every member with a stash on disk, loaded now, so background work owed to any of them resumes at startup.
  // Only directories with a stash.json count; stray files and empty directories are skipped, but temp files left
  // by an interrupted first write are still removed, and any error reading the tree is reported, never skipped.
  // onError(memberId, error), if given, is told about a member who can't be loaded, and the rest still load;
  // without it the first failure throws.
  function loadAll({ onError } = {}) {
    let entries = [];
    try { entries = fsImpl.readdirSync(membersDir, { withFileTypes: true }); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const loaded = [];
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isDirectory() || !MEMBER_ID.test(entry.name)) continue;
      if (!exists(path.join(membersDir, entry.name, STATE_FILE))) {
        removeTempFiles(path.join(membersDir, entry.name));
        continue;
      }
      try {
        slot(entry.name);
      } catch (error) {
        if (!onError) throw error;
        onError(entry.name, error);
        continue;
      }
      loaded.push(entry.name);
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
