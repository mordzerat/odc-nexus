'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { TrackerStore, BUILTIN_TRACKERS, trackerKey } = require('../dist/core/trackers.js');

const TEST_FILE = path.join(scratchDir('trackers'), 'trackers.json');

/**
 * @sps test.trackersSuite
 * @what Verify built-in tracker definitions, custom tracker lifecycle,
 * dimension-tuple aggregation, per-project contexts, and persistence
 * (test file cleaned up).
 * @sideEffects Writes and deletes data/trackers-test.json inside the app directory.
 * @returns {void}
 */
test('trackers: dimensioned usage tracking', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const store = new TrackerStore(TEST_FILE);

  // Six built-ins with the FOUNDATION dimensions.
  const defs = store.listTrackers();
  assert.strictEqual(defs.length, BUILTIN_TRACKERS.length);
  const ids = defs.map((t) => t.id);
  for (const need of ['client', 'product', 'internal-project', 'chat-project', 'build-preset', 'build-session']) {
    assert.ok(ids.includes(need), 'missing built-in ' + need);
  }
  assert.throws(() => store.removeTracker('client'), /built-in/);

  // Custom tracker lifecycle.
  assert.throws(() => store.createTracker('  ', ['x']), /empty/);
  assert.throws(() => store.createTracker('Sprint', []), /dimension/);
  assert.throws(() => store.createTracker('Sprint', ['a', 'a']), /duplicate/);
  const custom = store.createTracker('Sprint', ['sprint', 'team']);
  assert.strictEqual(custom.builtin, false);
  assert.throws(() => store.createTracker('Sprint', ['x']), /already exists/);
  assert.strictEqual(store.listTrackers().length, BUILTIN_TRACKERS.length + 1);

  // Tuple keys: unset dims collapse to '(unset)'.
  assert.strictEqual(trackerKey(['a', 'b'], { a: 'x', b: '  ' }), 'x\u0001(unset)');

  // Aggregation per dimension tuple.
  store.record('client', { client: 'Acme' }, { session: true, request: true, bytes: 400 });
  store.record('client', { client: 'Acme' }, { session: true, request: true, bytes: 600 });
  store.record('client', { client: 'Beta' }, { session: true });
  store.record('client', {}, { session: true });
  let rows = store.totals('client');
  assert.strictEqual(rows.length, 3);
  const acme = rows.find((r) => r.dims.client === 'Acme');
  assert.strictEqual(acme.sessions, 2);
  assert.strictEqual(acme.requests, 2);
  assert.strictEqual(acme.outputBytes, 1000);
  assert.strictEqual(acme.estTokens, 250);
  const unset = rows.find((r) => r.dims.client === '');
  assert.strictEqual(unset.key, '(unset)');
  // Sorted by sessions desc.
  assert.ok(rows[0].sessions >= rows[rows.length - 1].sessions);

  // Custom tracker isolation + removal wipes entries.
  store.record(custom.id, { sprint: 's1', team: 'core' }, { session: true, bytes: 8 });
  assert.strictEqual(store.totals(custom.id).length, 1);
  assert.strictEqual(store.totals('client').length, 3);
  assert.strictEqual(store.removeTracker(custom.id), true);
  assert.throws(() => store.totals(custom.id), /not found/);

  // Unknown trackers error.
  assert.throws(() => store.record('ghost', {}, {}), /not found/);

  // Per-project contexts.
  store.setContext('projA', { client: ' Acme ', product: 'Web' });
  assert.deepStrictEqual(store.getContext('projA'), { client: 'Acme', product: 'Web' });
  assert.deepStrictEqual(store.getContext('projB'), { client: '', product: '' });

  // Persistence: reload keeps customs, contexts, entries. G12: record() saves
  // are debounced, so flush before checking the file.
  store.flush();
  const reloaded = new TrackerStore(TEST_FILE);
  assert.strictEqual(reloaded.listTrackers().length, BUILTIN_TRACKERS.length);
  assert.deepStrictEqual(reloaded.getContext('projA'), { client: 'Acme', product: 'Web' });
  assert.strictEqual(reloaded.totals('client').find((r) => r.dims.client === 'Acme').sessions, 2);

  fs.unlinkSync(TEST_FILE);
});