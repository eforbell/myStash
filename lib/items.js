'use strict';

// What a member does to an item (docs/plan.md, "Jettison", "Heat"), as changes to their state inside
// store.change(): jettison (Done or Overboard) into the Locker, restore from it, pin, set or clear a priority. The
// Locker keeps items 30 days, then they are purged. Monthly counts feed "This month: … done · … overboard · … new".

const { restartFrom, effectivePriority } = require('./heat');
const { monthOf, PRIORITIES } = require('./capture');
const categories = require('./categories');

const LOCKER_DAYS = 30;
const LOCKER_MS = LOCKER_DAYS * 24 * 60 * 60 * 1000;
const UNDO_MS = 60 * 60 * 1000;

class ItemError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function find(state, id) {
  const item = typeof id === 'string' ? state.items.find((i) => i.id === id) : null;
  if (!item) throw new ItemError(404, 'not_found', 'That item is not in your stash.');
  return item;
}

function bump(state, at, timeZone, key) {
  const month = monthOf(at, timeZone);
  const counts = Object.hasOwn(state.counts, month) && state.counts[month] ? state.counts[month] : (state.counts[month] = {});
  counts[key] = (counts[key] || 0) + 1;
}

function jettison(state, id, how, { now = Date.now(), timeZone = 'UTC' } = {}) {
  if (how !== 'done' && how !== 'overboard') throw new ItemError(400, 'bad_how', 'Jettison as done or overboard.');
  const item = find(state, id);
  if (item.state === 'locker') return item;
  item.state = 'locker';
  item.how = how;
  item.jettisonedAt = new Date(now).toISOString();
  // Kept so an undo puts the heat back exactly (see restore).
  item.heatBefore = { heatEpoch: item.heatEpoch, epochHeat: item.epochHeat ?? null };
  item.version = (item.version || 0) + 1;
  bump(state, now, timeZone, how);
  return item;
}

// Takes an item out of the Locker (the Restore button, or a reshare of it). An undo (within the hour) puts it back
// exactly as it was and takes the jettison off that month's count; a later restore restarts its clock at the
// priority's baseline (docs/plan.md, "What restarts the clock").
function unjettison(state, item, { now = Date.now(), timeZone = 'UTC' } = {}) {
  const at = Date.parse(item.jettisonedAt);
  const undo = Boolean(item.heatBefore && Number.isFinite(at) && now - at < UNDO_MS);
  const month = Number.isFinite(at) ? monthOf(at, timeZone) : null;
  const sameMonth = month && month === monthOf(now, timeZone);
  if (month && (undo || sameMonth) && Object.hasOwn(state.counts, month) && state.counts[month][item.how] > 0) state.counts[month][item.how] -= 1;
  item.state = 'stashed';
  delete item.how;
  delete item.jettisonedAt;
  if (undo) {
    item.heatEpoch = item.heatBefore.heatEpoch;
    item.epochHeat = item.heatBefore.epochHeat;
  } else {
    item.heatEpoch = new Date(now).toISOString();
    item.epochHeat = null;
  }
  delete item.heatBefore;
  // Back in the stash by Restore or by a reshare alike: a rule learned while it was away sorts it, unless you did.
  categories.applyRule(state, item);
  item.version = (item.version || 0) + 1;
  return item;
}

function restore(state, id, { now = Date.now(), timeZone = 'UTC' } = {}) {
  const item = find(state, id);
  if (item.state !== 'locker') return item;
  if (now - Date.parse(item.jettisonedAt) >= LOCKER_MS) throw new ItemError(404, 'not_found', 'That item has left the Locker.');
  return unjettison(state, item, { now, timeZone });
}

function active(state, id) {
  const item = find(state, id);
  if (item.state === 'locker') throw new ItemError(409, 'in_locker', 'Restore it from the Locker first.');
  return item;
}

function pin(state, id, pinned) {
  if (typeof pinned !== 'boolean') throw new ItemError(400, 'bad_pin', 'pinned must be true or false.');
  const item = active(state, id);
  item.pinned = pinned;
  item.version = (item.version || 0) + 1;
  return item;
}

// A new priority (or none) restarts the heat clock from the heat now, never below the new baseline.
function setPriority(state, id, priority, { now = Date.now() } = {}) {
  const value = priority === null || priority === '' ? null : priority;
  if (value !== null && !PRIORITIES.has(value)) throw new ItemError(400, 'bad_priority', 'Priority must be today, week, someday, or none.');
  const item = active(state, id);
  // The clock restarts only when the effective priority changes: someday and no rush are the same clock, and
  // choosing the priority it already has changes nothing.
  if ((value || 'someday') !== effectivePriority(item)) Object.assign(item, restartFrom(item, now, value || 'someday'));
  item.priority = value;
  item.prioritySource = 'you';
  item.version = (item.version || 0) + 1;
  return item;
}

// You put an item in a category (or back in Unsorted). It always wins, and for a link it teaches the site's rule
// (lib/categories.js). Returns the item and how many other unsorted items from the same site were sorted with it.
function setCategory(state, id, category, { now = Date.now() } = {}) {
  if (typeof category !== 'string' || !categories.exists(state, category)) throw new ItemError(400, 'bad_category', 'That category doesn\'t exist.');
  const item = active(state, id);
  // Choosing what you already chose teaches nothing: it mustn't bring back an older rule for the site.
  if (item.category === category && item.categorySource === 'you') return { item, site: null, alsoSorted: 0 };
  item.category = category;
  // Unsorted on purpose is a choice too: no rule or model fills it back in.
  item.categorySource = 'you';
  item.version = (item.version || 0) + 1;
  const { site, alsoSorted } = categories.learnFrom(state, item, category, { now });
  return { item, site, alsoSorted };
}

// Removes Locker items jettisoned more than 30 days ago. Returns how many went.
function purgeLocker(state, now = Date.now()) {
  const before = state.items.length;
  state.items = state.items.filter((i) => !(i.state === 'locker' && now - Date.parse(i.jettisonedAt) >= LOCKER_MS));
  return before - state.items.length;
}

const hasExpired = (state, now = Date.now()) => state.items.some((i) => i.state === 'locker' && now - Date.parse(i.jettisonedAt) >= LOCKER_MS);

module.exports = { jettison, restore, unjettison, pin, setPriority, setCategory, purgeLocker, hasExpired, ItemError, LOCKER_DAYS };
