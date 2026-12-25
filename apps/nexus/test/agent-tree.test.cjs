'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { planBulkSwap } = require('../dist/core/agent-tree.js');

/**
 * @sps test.bulkSwapSuite
 * @what Verify the bulk-swap planner: pattern selection (all/runtime/role) and
 * the applied-vs-deferred split with and without force.
 * @sideEffects none
 * @returns {void}
 */
test('agent-tree: bulk swap planning', () => {
  const entries = [
    { name: 'Root', runtime: 'strata', role: 'orchestrator', running: false },
    { name: 'Impl', runtime: 'strata', role: 'implementer', running: false },
    { name: 'Rev', runtime: 'claude', role: 'reviewer', running: true },
  ];

  const all = planBulkSwap(entries, { field: 'all' });
  assert.deepStrictEqual(all.applied, ['Root', 'Impl']);
  assert.deepStrictEqual(all.deferred, ['Rev']);

  const byRole = planBulkSwap(entries, { field: 'role', value: 'reviewer' });
  assert.deepStrictEqual(byRole.applied, []);
  assert.deepStrictEqual(byRole.deferred, ['Rev']);
  const forcedRole = planBulkSwap(entries, { field: 'role', value: 'reviewer' }, true);
  assert.deepStrictEqual(forcedRole.applied, ['Rev']);
  assert.deepStrictEqual(forcedRole.deferred, []);

  const byRuntime = planBulkSwap(entries, { field: 'runtime', value: 'strata' });
  assert.deepStrictEqual(byRuntime.applied, ['Root', 'Impl']);
  assert.deepStrictEqual(byRuntime.deferred, []);

  const none = planBulkSwap(entries, { field: 'role', value: 'reference' });
  assert.deepStrictEqual(none.applied, []);
  assert.deepStrictEqual(none.deferred, []);
});
