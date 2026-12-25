'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { UsageTracker } = require('../dist/core/usage.js');

const TEST_FILE = path.join(scratchDir('usage'), 'usage.json');

/**
 * @sps test.usageSuite
 * @what Verify counter accumulation, persistence, and reload (test file cleaned up).
 * @sideEffects Writes and deletes data/usage-test.json inside the app directory.
 * @returns {void}
 */
test('usage: tracking and persistence', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const tracker = new UsageTracker(TEST_FILE);
  tracker.recordSession('projA');
  tracker.recordSession('projA');
  tracker.recordRequest('projA');
  tracker.recordOutput('projA', 400);

  let snap = tracker.totalsSnapshot();
  assert.strictEqual(snap.projA.sessions, 2);
  assert.strictEqual(snap.projA.requests, 1);
  assert.strictEqual(snap.projA.outputBytes, 400);
  assert.strictEqual(snap.projA.estTokens, 100);

  // G12: record writes are debounced — flush() persists them immediately.
  tracker.flush();
  const reloaded = new UsageTracker(TEST_FILE);
  snap = reloaded.totalsSnapshot();
  assert.strictEqual(snap.projA.sessions, 2);
  assert.strictEqual(snap.projA.estTokens, 100);

  fs.unlinkSync(TEST_FILE);
});