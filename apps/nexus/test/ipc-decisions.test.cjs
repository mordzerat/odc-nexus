'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

// R9 (2026-12-11): the pre-spawn decisions extracted from main/ipc.ts into
// core/spawn-gates.ts and core/tests-run.ts. Pure functions — no Electron,
// no spawns, no filesystem. These suites pin the enforcement order, the
// boundary behaviour (a ceiling blocks at active >= ceiling), and the exact
// user-facing messages the glue layer threw or notified with before the
// extraction.
const sg = require('../dist/core/spawn-gates.js');
const tr = require('../dist/core/tests-run.js');

/**
 * @sps test.baseSnapshot
 * @what A snapshot where every gate passes, for order/boundary experiments.
 * @params none
 * @sideEffects none
 * @returns {object} Fresh SpawnGateSnapshot with all gates open.
 */
function baseSnapshot() {
  return {
    runtimeResolved: true,
    worktreeResolved: true,
    projectRuntimeAllowed: true,
    treeCeilingReached: false,
    treeMaxSessions: 16,
    target: { node: 'Writer', active: 0, ceiling: 2 },
    source: { node: 'Root', active: 0, ceiling: 1 },
  };
}

/**
 * @sps test.delegateOrderSuite
 * @what In the delegate order every failing gate blocks, and when several
 *       fail the earliest in DELEGATE_GATE_ORDER wins.
 * @params none
 * @sideEffects none
 * @returns {void}
 */
test('spawn-gates: delegate order — first failing gate blocks, earliest wins', () => {
  // Each gate alone blocks.
  const solo = [
    [{ runtimeResolved: false }, 'runtime'],
    [{ worktreeResolved: false }, 'worktree'],
    [{ projectRuntimeAllowed: false }, 'project-runtime'],
    [{ treeCeilingReached: true }, 'tree-ceiling'],
    [{ target: { node: 'Writer', active: 2, ceiling: 2 } }, 'target-operations'],
    [{ source: { node: 'Root', active: 1, ceiling: 1 } }, 'source-subagents'],
  ];
  for (const [patch, gate] of solo) {
    const snap = Object.assign(baseSnapshot(), patch);
    const block = sg.evaluateSpawnGates(snap, sg.DELEGATE_GATE_ORDER);
    assert.ok(block, `expected ${gate} to block`);
    assert.strictEqual(block.gate, gate);
  }
  // Everything failing at once: the earliest gate in the order wins.
  const allFail = Object.assign(baseSnapshot(), {
    runtimeResolved: false,
    worktreeResolved: false,
    projectRuntimeAllowed: false,
    treeCeilingReached: true,
    target: { node: 'Writer', active: 5, ceiling: 2 },
    source: { node: 'Root', active: 3, ceiling: 1 },
  });
  assert.strictEqual(sg.evaluateSpawnGates(allFail, sg.DELEGATE_GATE_ORDER).gate, 'runtime');
  // All open: no block.
  assert.strictEqual(sg.evaluateSpawnGates(baseSnapshot(), sg.DELEGATE_GATE_ORDER), null);
});

/**
 * @sps test.loopRoleSuite
 * @what firstLoopRoleProblem refuses an unresolved default token, an
 *       unallow-listed runtime, a project-disabled runtime, and a missing
 *       worktree — in that order, with the exact loop:start messages.
 * @params none
 * @sideEffects none
 * @returns {void}
 */
test('spawn-gates: loop role validation order and messages', () => {
  const good = { name: 'Writer', runtime: 'claude', runtimeUsable: true, runtimeAllowed: true, worktreeReady: true };
  assert.strictEqual(sg.firstLoopRoleProblem(good, 'ODC'), null);
  // The default token is refused even when everything else would pass.
  const token = sg.firstLoopRoleProblem(Object.assign({}, good, { runtime: 'default', runtimeUsable: false }), 'ODC');
  assert.strictEqual(token.problem, 'default-token');
  assert.strictEqual(token.message,
    "role 'Writer' uses runtime=default but no local runtime is ready (start one, or choose a runtime for this agent)");
  const unusable = sg.firstLoopRoleProblem(Object.assign({}, good, { runtimeUsable: false }), 'ODC');
  assert.strictEqual(unusable.problem, 'runtime');
  assert.strictEqual(unusable.message, "role runtime 'claude' is not allow-listed");
  const disabled = sg.firstLoopRoleProblem(Object.assign({}, good, { runtimeAllowed: false }), 'ODC');
  assert.strictEqual(disabled.problem, 'project-runtime');
  assert.strictEqual(disabled.message,
    "runtime 'claude' is disabled for project 'ODC' (Settings → Disabled runtimes)");
  const noTree = sg.firstLoopRoleProblem(Object.assign({}, good, { worktree: 'feat/x', worktreeReady: false }), 'ODC');
  assert.strictEqual(noTree.problem, 'worktree');
  assert.strictEqual(noTree.message,
    "role 'Writer': worktree branch 'feat/x' has no worktree — create it from the agent inspector first");
  // A ready worktree (or none) never blocks.
  assert.strictEqual(sg.firstLoopRoleProblem(Object.assign({}, good, { worktree: 'feat/x' }), 'ODC'), null);
});

/**
 * @sps test.testsRunSuite
 * @what decideTestsRun enforces the Tests-tab rules: a queued run must
 *       exist, a sensitive step needs approval, a running step is not
 *       restarted, and a queued run only executes in its bound folder.
 * @params none
 * @sideEffects none
 * @returns {void}
 */
test('tests-run: approval gate and workspace binding decision', () => {
  const base = {
    hasQueuedRun: true, needsApproval: false, approved: false, running: false,
    boundCwd: null, requestCwd: 'ws-alpha', boundCwdExists: true,
  };
  // Nothing queued.
  assert.deepStrictEqual(
    tr.decideTestsRun(Object.assign({}, base, { hasQueuedRun: false })),
    { ok: false, output: 'no queued test run — queue one from the Tests tab' });
  // Non-sensitive (auto-approve) runs without approval.
  assert.deepStrictEqual(tr.decideTestsRun(base), { ok: true, runCwd: 'ws-alpha' });
  // A sensitive step waits for the Build gate.
  const waiting = tr.decideTestsRun(Object.assign({}, base, { needsApproval: true }));
  assert.strictEqual(waiting.ok, false);
  assert.strictEqual(waiting.output,
    'awaiting approval — approve the step in the BUILD panel (or enable auto-approve in the Tests tab)');
  // Approved sensitive step runs.
  assert.deepStrictEqual(
    tr.decideTestsRun(Object.assign({}, base, { needsApproval: true, approved: true })),
    { ok: true, runCwd: 'ws-alpha' });
  // A running step is not started twice.
  assert.deepStrictEqual(
    tr.decideTestsRun(Object.assign({}, base, { running: true })),
    { ok: false, output: 'a test run is already in progress' });
  // G4: a run bound to another folder is refused with the bound folder named.
  const wrongWs = tr.decideTestsRun(Object.assign({}, base, { boundCwd: 'ws-beta', boundCwdExists: true }));
  assert.strictEqual(wrongWs.ok, false);
  assert.strictEqual(wrongWs.output, "the queued run is bound to 'ws-beta' — run it from that workspace");
  // G4: the bound workspace must still exist.
  const gone = tr.decideTestsRun(Object.assign({}, base, { boundCwd: 'ws-alpha', boundCwdExists: false }));
  assert.deepStrictEqual(gone, { ok: false, output: 'the bound workspace no longer exists' });
  // A matching binding runs in the bound folder.
  assert.deepStrictEqual(
    tr.decideTestsRun(Object.assign({}, base, { boundCwd: 'ws-alpha', boundCwdExists: true })),
    { ok: true, runCwd: 'ws-alpha' });
});