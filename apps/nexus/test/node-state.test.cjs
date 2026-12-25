'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { summarizeStatuses, STATUS_ORDER, deriveWaiting, applyWaitingOverlay } = require('../dist/core/node-state.js');

/**
 * @sps test.nodeStateMap
 * @what Build a status map.
 * @params {Record<string, string>} states - Agent name to status.
 * @sideEffects none
 * @returns {Record<string, {status: string, activity: number}>} The map.
 */
function statusMap(states) {
  return Object.fromEntries(Object.entries(states).map(([name, status]) => [name, { status, activity: 0 }]));
}

/**
 * @sps test.nodeStateSummarySuite
 * @what Verify status summaries: every status key present, unknown names count as idle, totals match the node count.
 * @params none
 * @sideEffects none
 * @returns {void}
 */
test('node-state: status summary counts', () => {
  const map = statusMap({ A: 'running', B: 'blocked', C: 'idle' });
  const sum = summarizeStatuses(['A', 'B', 'C', 'Ghost'], map);
  assert.deepStrictEqual(Object.keys(sum).sort(), [...STATUS_ORDER].sort());
  assert.strictEqual(sum.running, 1);
  assert.strictEqual(sum.blocked, 1);
  assert.strictEqual(sum.idle, 2);
  assert.strictEqual(sum.completed, 0);
  assert.strictEqual(Object.values(sum).reduce((a, b) => a + b, 0), 4);
});

/**
 * @sps test.nodeStateWaitingSuite
 * @what Verify the derived waiting status: an outstanding delegation makes its
 *       issuer waiting only while it has no running session of its own; the
 *       overlay promotes idle nodes and demotes stale waiting ones, never
 *       touching running/blocked/completed/paused.
 * @sideEffects none
 * @returns {void}
 */
test('node-state: waiting derivation and overlay', () => {
  const map = statusMap({ Boss: 'idle', Worker: 'running', Other: 'idle' });
  const records = [
    { from: 'Boss', status: 'running' },
    { from: 'Worker', status: 'done' },
    { from: 'Other', status: 'pending' },
  ];
  const waiting = deriveWaiting(map, records);
  assert.deepStrictEqual([...waiting].sort(), ['Boss', 'Other']);
  // Boss is idle with an outstanding delegation → waiting.
  applyWaitingOverlay(map, waiting);
  assert.strictEqual(map.Boss.status, 'waiting');
  assert.strictEqual(map.Other.status, 'waiting');
  // Worker runs its own session: untouched even if it had issued one.
  const map2 = statusMap({ X: 'running' });
  applyWaitingOverlay(map2, deriveWaiting(map2, [{ from: 'X', status: 'pending' }]));
  assert.strictEqual(map2.X.status, 'running');
  // The delegation settles: the stale waiting node returns to idle.
  applyWaitingOverlay(map, new Set());
  assert.strictEqual(map.Boss.status, 'idle');
  assert.strictEqual(map.Other.status, 'idle');
  // Paused is a gate, not a lifecycle state: never demoted by the overlay.
  const map3 = statusMap({ P: 'paused' });
  applyWaitingOverlay(map3, new Set(['P']));
  assert.strictEqual(map3.P.status, 'paused');
});
