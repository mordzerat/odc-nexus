'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { runRound } = require('../dist/core/relay-engine.js');

const TREE = [
  { name: 'Root', runtime: 'claude' },
  { name: 'A', parent: 'Root', runtime: 'claude', role: 'implementer', prompt: 'Do A.' },
  { name: 'A1', parent: 'A', runtime: 'claude', prompt: 'Do A1.' },
  { name: 'B', parent: 'Root', runtime: 'claude', role: 'reviewer', prompt: 'Review.' },
];

/**
 * @sps test.relayEngine.hooks
 * @what Build fake engine hooks: scripted replies per node (or per call), a call log, a say log, and a stop switch.
 * @params {(req: object, n: number) => object} reply - Returns {code, out, timedOut, error?} for each hop.
 * @sideEffects none
 * @returns {{hooks: object, calls: object[], said: string[], stop: () => void}} Fake hooks and logs.
 */
function fakeHooks(reply) {
  const calls = [];
  const said = [];
  let stopped = false;
  const hooks = {
    // @sps test.relayEngine.hooks.runHop
    // @what Record a hop and resolve with the scripted reply.
    // @params {object} req - Hop request.
    // @sideEffects Appends to calls.
    // @returns {Promise<object>} Scripted hop result.
    runHop: async (req) => { calls.push(req); return reply(req, calls.length); },
    // @sps test.relayEngine.hooks.say
    // @what Record a status line.
    // @params {string} t - Line.
    // @sideEffects Appends to said.
    // @returns {void}
    say: (t) => { said.push(t); },
    // @sps test.relayEngine.hooks.stopped
    // @what Report the stop switch.
    // @params none
    // @sideEffects none
    // @returns {boolean} Whether stopped.
    stopped: () => stopped,
  };
  // @sps test.relayEngine.hooks.stop
  // @what Flip the stop switch.
  // @params none
  // @sideEffects Mutates stopped.
  // @returns {void}
  const stop = () => { stopped = true; };
  return { hooks, calls, said, stop };
}

/**
 * @sps test.relayEngineSuite
 * @what Verify the one relay engine (owner Q8): tree order with recursion into
 *       successful children, failed children not descended, paused singles
 *       skipped, negotiation agreement and the no-agreement halt, a paused pair
 *       halting, stop, depth cap, and the composeChild/toReport hooks.
 * @sideEffects none
 * @returns {Promise<void>}
 */
test('relay-engine: one round over the tree (Q8)', async () => {
  // Order and recursion: Root → A → A1 (A succeeded and has a child) → B.
  let f = fakeHooks((req) => ({ code: 0, out: `reply from ${req.node.name}`, timedOut: false }));
  let r = await runRound('Root', 'the plan', f.hooks, { nodes: TREE, paused: [], maxNegotiationRounds: 3 });
  assert.deepStrictEqual(f.calls.map((c) => c.node.name), ['A', 'A1', 'B']);
  assert.deepStrictEqual(r.results.map((x) => [x.node, x.outcome]), [['A', 'ok'], ['A1', 'ok'], ['B', 'ok']]);
  assert.strictEqual(f.calls[2].kind, 'review');
  assert.strictEqual(f.calls[1].from, 'A');
  assert.ok(f.calls[1].prompt.includes('reply from A'), 'grandchild receives its parent report');
  assert.strictEqual(r.halt, undefined);
  assert.strictEqual(r.stopped, false);

  // A failed child is recorded and not descended; the next sibling still runs.
  f = fakeHooks((req) => (req.node.name === 'A' ? { code: 1, out: '', timedOut: false } : { code: 0, out: 'ok', timedOut: false }));
  r = await runRound('Root', 'plan', f.hooks, { nodes: TREE, paused: [], maxNegotiationRounds: 3 });
  assert.deepStrictEqual(f.calls.map((c) => c.node.name), ['A', 'B']);
  assert.strictEqual(r.results[0].outcome, 'failed');

  // Paused single: skipped without a hop.
  f = fakeHooks(() => ({ code: 0, out: 'ok', timedOut: false }));
  r = await runRound('Root', 'plan', f.hooks, { nodes: TREE, paused: ['A'], maxNegotiationRounds: 3 });
  assert.deepStrictEqual(f.calls.map((c) => c.node.name), ['B']);
  assert.strictEqual(r.results[0].outcome, 'skipped');

  // Hooks shape prompts and reports.
  f = fakeHooks(() => ({ code: 0, out: 'RAW', timedOut: false }));
  // @sps test.relayEngine.composeChild
  // @what Fake prompt composer exposing child and parent reply.
  // @params {object} c - Hop context.
  // @sideEffects none
  // @returns {string} Marker prompt.
  f.hooks.composeChild = (c) => `PKG(${c.child.name}<-${c.parentReply})`;
  // @sps test.relayEngine.toReport
  // @what Fake report shaper exposing the node name.
  // @params {object} node - Child node.
  // @sideEffects none
  // @returns {string} Marker report.
  f.hooks.toReport = (node) => `REPORT(${node.name})`;
  r = await runRound('Root', 'plan', f.hooks, { nodes: TREE, paused: [], maxNegotiationRounds: 3 });
  assert.strictEqual(f.calls[0].prompt, 'PKG(A<-plan)');
  assert.strictEqual(f.calls[1].prompt, 'PKG(A1<-REPORT(A))');
  assert.strictEqual(r.results[0].report, 'REPORT(A)');

  // Stop after the first hop: nothing else runs.
  f = fakeHooks(() => ({ code: 0, out: 'ok', timedOut: false }));
  const origRun = f.hooks.runHop;
  // @sps test.relayEngine.stopAfterFirst
  // @what Run a hop, then flip the stop switch.
  // @params {object} req - Hop request.
  // @sideEffects Flips stop.
  // @returns {Promise<object>} Hop result.
  f.hooks.runHop = async (req) => { const out = await origRun(req); f.stop(); return out; };
  r = await runRound('Root', 'plan', f.hooks, { nodes: TREE, paused: [], maxNegotiationRounds: 3 });
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(r.results[0].outcome, 'stopped');
  assert.strictEqual(r.stopped, true);

  // Depth cap: maxDepth 1 never reaches A1.
  f = fakeHooks(() => ({ code: 0, out: 'ok', timedOut: false }));
  await runRound('Root', 'plan', f.hooks, { nodes: TREE, paused: [], maxNegotiationRounds: 3, maxDepth: 1 });
  assert.deepStrictEqual(f.calls.map((c) => c.node.name), ['A', 'B']);
});

/**
 * @sps test.relayEngineNegotiationSuite
 * @what Verify negotiation inside the engine: agreement hands the draft on;
 *       no agreement at the cap, a failed turn, or a paused member halts later siblings.
 * @sideEffects none
 * @returns {Promise<void>}
 */
test('relay-engine: negotiation, halt, paused pair (Q8)', async () => {
  const NEG = [
    { name: 'Root', runtime: 'claude' },
    { name: 'Drafter', parent: 'Root', runtime: 'claude', negotiate: 'Critic' },
    { name: 'Critic', parent: 'Root', runtime: 'claude' },
    { name: 'Writer', parent: 'Root', runtime: 'claude' },
  ];
  // Agree in round 2: four turns, then Writer runs with the agreed draft.
  let f = fakeHooks((req, n) => {
    if (req.node.name === 'Drafter') return { code: 0, out: `draft v${n}`, timedOut: false };
    if (req.node.name === 'Critic') return { code: 0, out: n >= 4 ? 'fine\nVERDICT: AGREE' : 'fix it\nVERDICT: REVISE', timedOut: false };
    return { code: 0, out: 'written', timedOut: false };
  });
  let r = await runRound('Root', 'plan', f.hooks, { nodes: NEG, paused: [], maxNegotiationRounds: 4 });
  assert.deepStrictEqual(f.calls.map((c) => c.node.name), ['Drafter', 'Critic', 'Drafter', 'Critic', 'Writer']);
  assert.ok(f.calls.slice(0, 4).every((c) => c.negotiation === true && c.raw === true));
  assert.strictEqual(r.results[0].outcome, 'agreed');
  assert.ok(f.calls[4].prompt.includes('draft v3'), 'later sibling receives the agreed draft');
  assert.strictEqual(r.halt, undefined);

  // Never agrees within the cap: halt, Writer never runs.
  f = fakeHooks((req) => ({ code: 0, out: req.node.name === 'Critic' ? 'VERDICT: REVISE' : 'draft', timedOut: false }));
  r = await runRound('Root', 'plan', f.hooks, { nodes: NEG, paused: [], maxNegotiationRounds: 2 });
  assert.strictEqual(f.calls.length, 4);
  assert.strictEqual(r.results[0].outcome, 'no agreement');
  assert.match(r.halt, /without agreement/);

  // A failed turn ends the negotiation and halts.
  f = fakeHooks(() => ({ code: 1, out: '', timedOut: false }));
  r = await runRound('Root', 'plan', f.hooks, { nodes: NEG, paused: [], maxNegotiationRounds: 3 });
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(r.results[0].outcome, 'failed');
  assert.ok(r.halt);

  // A paused pair member: no hops at all, halt.
  f = fakeHooks(() => ({ code: 0, out: 'x', timedOut: false }));
  r = await runRound('Root', 'plan', f.hooks, { nodes: NEG, paused: ['Critic'], maxNegotiationRounds: 3 });
  assert.strictEqual(f.calls.length, 0);
  assert.strictEqual(r.results[0].outcome, 'skipped');
  assert.match(r.halt, /paused/);
});
