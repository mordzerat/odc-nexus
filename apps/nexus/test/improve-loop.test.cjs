'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { scratchDir } = require('./scratch.cjs');
const {
  startLoop, continueLoop, canRunPass, composePassPrompt, todayLine, recordPassEnd,
  requestStop, markComplete, progressSummary, runView, LoopStore,
  LOOP_HARD_CAP, LOOP_CARRY_MAX,
} = require('../dist/core/improve-loop.js');

/**
 * @sps test.improveLoop.startSuite
 * @what Verify loop creation validation: empty fields rejected, pass ceiling
 * clamped to the hard maximum, defaults applied.
 * @sideEffects none
 * @returns {void}
 */
test('improve-loop: start validation and bounds', () => {
  const base = { project: 'p', objective: 'ship it', node: 'Orchestrator', runtime: 'codex', maxPasses: 3 };
  const run = startLoop(base);
  assert.strictEqual(run.status, 'running');
  assert.strictEqual(run.passCount, 0);
  assert.strictEqual(run.maxPasses, 3);
  assert.ok(run.id.startsWith('loop-'));
  assert.throws(() => startLoop({ ...base, objective: '  ' }), /objective/);
  assert.throws(() => startLoop({ ...base, node: '' }), /node/);
  assert.throws(() => startLoop({ ...base, runtime: '' }), /runtime/);
  // The hard cap is absolute: anything beyond it is rejected, not clamped silently.
  assert.throws(() => startLoop({ ...base, maxPasses: 0 }), /maxPasses/);
  assert.throws(() => startLoop({ ...base, maxPasses: LOOP_HARD_CAP + 1 }), /maxPasses/);
  assert.throws(() => startLoop({ ...base, maxPasses: 2.5 }), /maxPasses/);
  assert.strictEqual(startLoop({ ...base, maxPasses: LOOP_HARD_CAP }).maxPasses, LOOP_HARD_CAP);
});

/**
 * @sps test.improveLoop.passSuite
 * @what Verify pass gating, carry-forward prompt composition (objective, role,
 * prior state, build-on instruction), pass records, and the status transitions:
 * cap-reached at the ceiling, stopped on kill or owner stop.
 * @sideEffects none
 * @returns {void}
 */
test('improve-loop: passes, carry-forward, and status transitions', () => {
  const run = startLoop({ project: 'p', objective: 'finish the report', node: 'Orchestrator', nodePrompt: 'Coordinate the project', runtime: 'codex', maxPasses: 2 });
  assert.strictEqual(canRunPass(run), true);

  // Pass 1 prompt: objective + role + build-on instruction; no carry yet.
  const p1 = composePassPrompt(run);
  assert.ok(p1.includes('pass 1/2'));
  assert.ok(p1.includes('finish the report'));
  assert.ok(p1.includes('Coordinate the project'));
  assert.ok(p1.toLowerCase().includes('do not start over'));
  assert.ok(!p1.includes('State carried'));

  recordPassEnd(run, Date.now() - 1000, 0, 'ok', 42, 'pass one output tail');
  assert.strictEqual(run.passCount, 1);
  assert.strictEqual(run.status, 'running');
  assert.strictEqual(run.passes.length, 1);
  assert.strictEqual(run.passes[0].outcome, 'ok');
  assert.ok(run.carry.includes('pass one output tail'));

  // Pass 2 prompt carries the previous state forward explicitly.
  const p2 = composePassPrompt(run);
  assert.ok(p2.includes('pass 2/2'));
  assert.ok(p2.includes('State carried from previous passes'));
  assert.ok(p2.includes('pass one output tail'));

  recordPassEnd(run, Date.now(), 1, 'failed', 7, 'pass two output tail');
  assert.strictEqual(run.passCount, 2);
  assert.strictEqual(run.status, 'cap-reached');
  assert.strictEqual(canRunPass(run), false);

  // An owner stop halts the loop; a killed pass is recorded as such.
  const run2 = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 5 });
  requestStop(run2);
  assert.strictEqual(run2.status, 'stopped');
  assert.strictEqual(canRunPass(run2), false);
  recordPassEnd(run2, Date.now(), null, 'killed', 0, '');
  assert.strictEqual(run2.status, 'stopped');
  assert.strictEqual(run2.passes[0].outcome, 'killed');

  // Carry is bounded no matter how much output arrives.
  const run3 = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: LOOP_HARD_CAP });
  for (let i = 0; i < 5; i++) recordPassEnd(run3, Date.now(), 0, 'ok', 10, 'z'.repeat(LOOP_CARRY_MAX));
  assert.ok(run3.carry.length <= LOOP_CARRY_MAX);
});

/**
 * @sps test.improveLoop.successSuite
 * @what Verify the progress-vs-success rule: only markComplete reaches
 * 'complete' (owner attestation), and the progress trend reflects recent
 * outcomes without ever being a success verdict.
 * @sideEffects none
 * @returns {void}
 */
test('improve-loop: progress vs success', () => {
  const run = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 4 });
  assert.strictEqual(progressSummary(run), 'no-data');
  // Agent output alone can never complete the loop — even a clean pass.
  recordPassEnd(run, Date.now(), 0, 'ok', 10, 'all done, I claim success');
  assert.strictEqual(run.status, 'running');
  assert.strictEqual(progressSummary(run), 'improving');
  recordPassEnd(run, Date.now(), 1, 'failed', 10, '');
  assert.strictEqual(progressSummary(run), 'stalled');
  recordPassEnd(run, Date.now(), 1, 'failed', 10, '');
  // Window is the last three passes: [ok, failed, failed] is still stalled…
  assert.strictEqual(progressSummary(run), 'stalled');
  recordPassEnd(run, Date.now(), 1, 'failed', 10, '');
  // …and only three consecutive failures make it degrading.
  assert.strictEqual(progressSummary(run), 'degrading');
  // The only path to complete is the owner's explicit attestation.
  markComplete(run);
  assert.strictEqual(run.status, 'complete');
  assert.ok(run.completeMs !== null);
  assert.throws(() => markComplete(run), /already complete/);
  // A stop cannot overwrite an owner's completion.
  const run2 = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 2 });
  markComplete(run2);
  requestStop(run2);
  assert.strictEqual(run2.status, 'complete');
  // The view carries the derived trend.
  assert.strictEqual(runView(run).progress, 'degrading');
});

/**
 * @sps test.improveLoop.reflectionSuite
 * @what Verify that the next pass is told what went wrong, that the owner's reason for marking a goal as met is kept, and that a run cut off by a crash is closed at the next start.
 * @sideEffects Writes and removes a file in a test folder.
 * @returns {void}
 */
test('improve-loop: a failed pass is carried forward; runs cut off by a crash are closed', () => {
  // The reflection is recorded on the pass and folded into the carry.
  const run = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 2 });
  recordPassEnd(run, Date.now(), 1, 'failed', 0, '');
  assert.ok(run.passes[0].reflection.issues.length > 0);
  assert.ok(run.carry.includes('[reflection]'));
  assert.ok(run.carry.includes('Investigate'));

  // Completion evidence: recorded when given, null when not.
  const run2 = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 1 });
  markComplete(run2, '  repo-map + sps + policy + verify all green  ');
  assert.strictEqual(run2.completionEvidence, 'repo-map + sps + policy + verify all green');
  // Stale runs: a persisted 'running' record is closed as 'stopped' at startup.
  const file = path.join(scratchDir('loops-stale'), 'loops.json');
  try {
    const store = new LoopStore(file);
    const ghost = startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 5 });
    store.upsert(ghost);
    const done = startLoop({ project: 'p', objective: 'y', node: 'N', runtime: 'codex', maxPasses: 5 });
    markComplete(done);
    store.upsert(done);
    const reloaded = new LoopStore(file);
    assert.strictEqual(reloaded.closeStaleRuns(), 1);
    assert.strictEqual(reloaded.find(ghost.id).status, 'stopped');
    assert.strictEqual(reloaded.find(done.id).status, 'complete');
    // Idempotent: nothing left to close.
    assert.strictEqual(new LoopStore(file).closeStaleRuns(), 0);
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* absent is fine */ }
  }
});

/**
 * @sps test.improveLoop.storeSuite
 * @what Verify LoopStore persistence: round-trip through a temp file, per-
 * project filtering (newest first), and find-by-id — cleaned up afterwards so
 * no test data churns the repo.
 * @sideEffects Writes and removes a temp file under the OS temp directory.
 * @returns {void}
 */
test('improve-loop: store round-trip', () => {
  const file = path.join(scratchDir('loops'), 'loops.json');
  try {
    const store = new LoopStore(file);
    const run = startLoop({ project: 'proj-a', objective: 'x', node: 'N', runtime: 'codex', maxPasses: 1 });
    recordPassEnd(run, Date.now(), 0, 'ok', 5, 'tail');
    store.upsert(run);
    const other = startLoop({ project: 'proj-b', objective: 'y', node: 'M', runtime: 'codex', maxPasses: 1 });
    store.upsert(other);

    const reloaded = new LoopStore(file);
    const a = reloaded.runsFor('proj-a');
    assert.strictEqual(a.length, 1);
    assert.strictEqual(a[0].id, run.id);
    assert.strictEqual(a[0].passes.length, 1);
    assert.strictEqual(reloaded.runsFor('proj-b').length, 1);
    assert.strictEqual(reloaded.runsFor('proj-c').length, 0);
    assert.strictEqual(reloaded.find(run.id).id, run.id);
    assert.strictEqual(reloaded.find('nope'), null);
    // Upsert replaces by id rather than duplicating.
    const marked = reloaded.find(run.id);
    markComplete(marked);
    reloaded.upsert(marked);
    assert.strictEqual(reloaded.runsFor('proj-a').length, 1);
    assert.strictEqual(reloaded.find(run.id).status, 'complete');
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* absent is fine */ }
  }
});

/**
 * @sps test.improveLoopToolSuite
 * @what Verify that a run records its tool setup and that the pass prompt says what the session may really do: plan for sub-agents, do the work alone, or read only.
 * @sideEffects none
 * @returns {void}
 */
test('improve-loop: pass prompts with tools', () => {
  const run = startLoop({ project: 'p', objective: 'make it pass', node: 'Lead', runtime: 'claude', maxPasses: 2, tools: 'write', ownRuntimes: true });
  assert.deepStrictEqual([run.tools, run.ownRuntimes], ['write', true]);
  assert.strictEqual(startLoop({ project: 'p', objective: 'x', node: 'N', runtime: 'claude', maxPasses: 1, tools: 'all' }).tools, 'off');

  const text = composePassPrompt(run);
  assert.doesNotMatch(text, /Tools:/);
  assert.strictEqual(todayLine(new Date(2026, 0, 5, 23, 59)), 'Today is Monday, 2026-01-05.', 'the local date, not the one in Greenwich');
  run.roles = [{ name: 'Coder', runtime: 'x', prompt: 'Keep src/a.js small.' }, { name: 'Paused', runtime: 'x', prompt: 'Not in this pass.' }, { name: 'Checker', runtime: 'x' }];
  const lead = composePassPrompt(run, 'read', ['Coder', 'Checker']);
  assert.match(lead, /What each of your agents is told[^\n]+\n- Coder: Keep src\/a\.js small\.\n\nInstructions/, 'the lead knows the instructions of the agents that work in this pass');
  assert.match(lead, /make it pass/);
  assert.match(lead, /do the work with their own tools: Coder, Checker/);
  assert.match(lead, /not change them/);
  const solo = composePassPrompt(run, 'write');
  assert.match(solo, /Do the work with your tools now/);
  assert.match(solo, /Do not commit, push, or publish/);
  assert.ok(solo.includes('Instructions: continue the work'), 'the usual pass instructions stay');
  assert.match(composePassPrompt(run, 'read'), /but not change them/);
});

/**
 * @sps test.improveLoopContinueSuite
 * @what Verify that a loop pauses for the owner only when the owner allowed it, that continuing keeps the run's history and hands the owner's note to the next pass, and that a running or met loop cannot be continued.
 * @sideEffects none
 * @returns {void}
 */
test('improve-loop: pause for the owner and continue', () => {
  const base = { project: 'p', objective: 'teach me', node: 'Lead', runtime: 'claude', maxPasses: 3 };
  const off = startLoop(base);
  recordPassEnd(off, 0, 0, 'ok', 5, 'tail', [], 'answer the quiz');
  assert.deepStrictEqual([off.status, off.ask], ['running', undefined], 'without the owner\'s permission a request changes nothing');

  const run = startLoop({ ...base, pause: true });
  recordPassEnd(run, 0, 0, 'ok', 5, 'tail', [], 'answer the quiz');
  assert.deepStrictEqual([run.status, run.ask, canRunPass(run)], ['waiting', 'answer the quiz', false]);
  continueLoop(run, { ...base, maxPasses: 2, pause: true, tools: 'write', note: ' 1b, 2a ' });
  assert.deepStrictEqual([run.status, run.ask, run.maxPasses, run.passCount, run.tools, run.passes.length], ['running', undefined, 3, 1, 'write', 1]);
  assert.match(composePassPrompt(run), /owner's note for this pass[^]*1b, 2a/);
  recordPassEnd(run, 0, 0, 'ok', 5, 'graded');
  assert.strictEqual(run.note, undefined);
  assert.match(run.carry, /the owner said before this pass\] 1b, 2a/);
  assert.throws(() => continueLoop(run, base), /still running/);
  recordPassEnd(run, 0, 0, 'ok', 5, 'graded');
  assert.strictEqual(run.status, 'cap-reached');
  assert.throws(() => continueLoop(run, { ...base, maxPasses: 0 }), /maxPasses/);
  assert.throws(() => continueLoop(run, { ...base, note: 'n'.repeat(9000) }), /too long/);
  assert.strictEqual(run.status, 'cap-reached', 'a refused continue leaves the run as it was');
  markComplete(run);
  assert.throws(() => continueLoop(run, base), /marked as met/);
});
