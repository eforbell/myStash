'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { heatOf, restartFrom, DAY } = require('../lib/heat');

const T0 = Date.parse('2026-12-01T00:00:00Z');
const item = (fields) => ({ capturedAt: new Date(T0).toISOString(), heatEpoch: new Date(T0).toISOString(), epochHeat: null, ...fields });

test('the curve: warming to the horizon, hot for one more, then halving every horizon', () => {
  const week = item({ priority: 'week' });
  assert.equal(heatOf(week, T0).heat, 0.5);
  assert.equal(heatOf(week, T0).band, 'warm', 'a fresh week item starts Warm');
  assert.equal(heatOf(week, T0 + 3.5 * DAY).heat, 0.75);
  assert.equal(heatOf(week, T0 + 7 * DAY).heat, 1);
  assert.equal(heatOf(week, T0 + 13.9 * DAY).band, 'hot');
  assert.equal(heatOf(week, T0 + 21 * DAY).heat, 0.5);
  assert.equal(heatOf(week, T0 + 28 * DAY).heat, 0.25);
  assert.equal(heatOf(week, T0 + 40 * DAY).band, 'adrift');
  assert.match(heatOf(week, T0 + 40 * DAY).reason, /^Adrift — this week, untouched for 6 weeks$/);
  assert.match(heatOf(week, T0 + 9 * DAY).reason, /^Hot — you said this week, 9 days ago$/);
});

test('no priority counts as someday; a pin keeps it warm', () => {
  const none = item({ priority: null });
  assert.equal(heatOf(none, T0).heat, 0.45);
  assert.equal(heatOf(none, T0).band, 'warm', 'a fresh someday item starts Warm, at the band\'s lower edge');
  assert.equal(heatOf(none, T0 + 16 * DAY).band, 'warm');
  assert.equal(heatOf(none, T0 + 17 * DAY).band, 'hot', 'Hot about 16 days after');
  assert.equal(heatOf(none, T0 + 100 * DAY).band, 'cool');
  assert.match(heatOf(none, T0 + 200 * DAY).reason, /no rush, untouched for 7 months/);
  const pinned = item({ priority: 'today', pinned: true });
  assert.equal(heatOf(pinned, T0 + 30 * DAY).heat, 0.5);
  assert.match(heatOf(pinned, T0 + 30 * DAY).reason, /pinned, so it stays warm/);
});

test('a restart starts from the heat now, never below the baseline, and never from a pin floor', () => {
  const cold = item({ priority: 'today', pinned: true });
  const at = T0 + 30 * DAY;
  assert.equal(restartFrom(cold, at).epochHeat, 0.7, 'the curve is cold; the pin floor is not baked in');
  const warm = item({ priority: 'week' });
  const r = restartFrom(warm, T0 + 3.5 * DAY, 'someday');
  assert.equal(r.epochHeat, 0.75, 'a lower priority keeps the heat it had');
  assert.equal(r.heatEpoch, new Date(T0 + 3.5 * DAY).toISOString());
});
