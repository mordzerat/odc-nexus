'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { bundleName, selectPrune, parseKeep } = require('../../../scripts/backup.cjs');

/**
 * @sps test.backupSuite
 * @what Verify the backup script's bundle naming, retention selection (only well-named bundles, oldest first), and --keep parsing.
 * @sideEffects none
 * @returns {void}
 */
test('backup: naming, retention, keep parsing', () => {
  assert.strictEqual(bundleName(new Date(2026, 11, 1, 9, 5, 7)), 'odc-2026-12-01-090507.bundle');
  const names = [
    'odc-2026-12-03-000000.bundle', 'odc-2026-12-01-000000.bundle', 'notes.txt',
    'odc-2026-12-02-000000.bundle', 'odc-2026-12-11.bundle',
  ];
  assert.deepStrictEqual(selectPrune(names, 2), ['odc-2026-12-01-000000.bundle']);
  assert.deepStrictEqual(selectPrune(names, 5), []);
  assert.deepStrictEqual(selectPrune(names, 0), ['odc-2026-12-01-000000.bundle', 'odc-2026-12-02-000000.bundle']);
  assert.strictEqual(parseKeep([]), 5);
  assert.strictEqual(parseKeep(['--keep', '8']), 8);
  assert.strictEqual(parseKeep(['--keep', '0']), 5);
  assert.strictEqual(parseKeep(['--keep', 'x']), 5);
});
