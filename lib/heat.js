'use strict';

// Heat (docs/plan.md, "Heat"): a number from 0 (ice cold) to 1 (on fire), worked out from an item's fields and the
// clock on every read. No model is involved, and every item can say why in one line.
//
// The effective priority (yours, otherwise someday) sets a horizon H and a baseline b. With t the time since the
// heat epoch and h0 the heat the clock restarted at (normally b):
//   warming  0 ≤ t < H :  h0 + (1 − h0)·t/H
//   hot      H ≤ t < 2H:  1
//   cooling  t ≥ 2H    :  0.5^((t − 2H)/H)
// A pin keeps an item at least Warm (0.5). The constants live here, to be tuned against real use.

const DAY = 24 * 60 * 60 * 1000;

const PRIORITY = {
  today: { H: 1 * DAY, b: 0.7, said: 'today' },
  // Week and someday start Warm (Eric, 2026-12-04): a fresh choice shouldn't read as already stale.
  week: { H: 7 * DAY, b: 0.5, said: 'this week' },
  someday: { H: 30 * DAY, b: 0.45, said: 'someday' },
};

// Bands, hottest first. Each includes its lower edge.
const BANDS = [
  { id: 'hot', name: 'Hot', min: 0.75 },
  { id: 'warm', name: 'Warm', min: 0.45 },
  { id: 'cool', name: 'Cooling', min: 0.2 },
  { id: 'adrift', name: 'Adrift', min: 0 },
];

const PIN_FLOOR = 0.5;

const effectivePriority = (item) => (PRIORITY[item.priority] ? item.priority : 'someday');

// The heat from the curve alone (no pin floor), and where on the curve the item is.
function curve(item, at) {
  const p = PRIORITY[effectivePriority(item)];
  const epoch = Date.parse(item.heatEpoch || item.capturedAt);
  const t = Math.max(0, at - (Number.isFinite(epoch) ? epoch : at));
  const h0 = Number.isFinite(item.epochHeat) ? Math.min(1, Math.max(0, item.epochHeat)) : p.b;
  if (t < p.H) return { h: h0 + (1 - h0) * (t / p.H), phase: 'warming', t };
  if (t < 2 * p.H) return { h: 1, phase: 'hot', t };
  return { h: Math.pow(0.5, (t - 2 * p.H) / p.H), phase: 'cooling', t };
}

const bandOf = (h) => BANDS.find((band) => h >= band.min);

function span(ms) {
  const d = ms / DAY;
  if (d < 1) return 'a few hours';
  if (d < 2) return '1 day';
  if (d < 14) return `${Math.floor(d)} days`;
  if (d < 60) return `${Math.round(d / 7)} weeks`;
  if (d < 730) return `${Math.round(d / 30)} months`;
  return `${Math.round(d / 365)} years`;
}
const ago = (ms) => (ms < 60 * 60 * 1000 ? 'just now' : ms < DAY ? 'today' : ms < 2 * DAY ? 'yesterday' : `${span(ms)} ago`);

// heatOf(item, at) → { heat, band, reason }. heat is rounded to 3 places for display and sorting.
function heatOf(item, at = Date.now()) {
  const c = curve(item, at);
  let h = c.h;
  const pinned = Boolean(item.pinned);
  if (pinned && h < PIN_FLOOR) h = PIN_FLOOR;
  h = Math.round(h * 1000) / 1000;
  const band = bandOf(h);
  const p = PRIORITY[effectivePriority(item)];
  const chosen = item.priority && PRIORITY[item.priority];
  let why;
  if (pinned && c.h < PIN_FLOOR) why = 'pinned, so it stays warm';
  else if (c.phase === 'cooling') why = `${chosen ? p.said : 'no rush'}, untouched for ${span(c.t)}`;
  else if (item.reshares && item.heatEpoch && item.heatEpoch !== item.capturedAt) why = `you stashed it again ${ago(c.t)}`;
  else why = chosen ? `you said ${p.said}, ${ago(c.t)}` : `no rush, stashed ${ago(c.t)}`;
  return { heat: h, band: band.id, reason: `${band.name} — ${why}` };
}

// A new epoch, for when the effective priority changes or the item is reshared: from the curve's heat now (never
// a pin floor), and never below the new baseline.
function restartFrom(item, at, newPriority = effectivePriority(item)) {
  const b = (PRIORITY[newPriority] || PRIORITY.someday).b;
  return { heatEpoch: new Date(at).toISOString(), epochHeat: Math.round(Math.max(curve(item, at).h, b) * 1000) / 1000 };
}

module.exports = { heatOf, restartFrom, curve, effectivePriority, BANDS, PRIORITY, PIN_FLOOR, DAY };
