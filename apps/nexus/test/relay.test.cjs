'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const { EventEmitter } = require('events');

// Deterministic tree relay (owner decision, 2026-12-09): the app routes work
// along the tree, never the agents. This suite covers the pure relay logic
// and the session turn boundary the relay depends on (fake spawn + fake API
// stream — no real processes or network).
const relay = require('../dist/core/relay.js');
const openai = require('../dist/core/openai-client.js');

const NODES = [
  { name: 'Orchestrator', runtime: 'strata-api', role: 'orchestrator', prompt: 'Plan.' },
  { name: 'Implementer', parent: 'Orchestrator', runtime: 'strata-api', role: 'implementer', prompt: 'Implement it.' },
  { name: 'Reviewer', parent: 'Orchestrator', runtime: 'strata-api', role: 'reviewer', prompt: 'Do NOT modify files.' },
  { name: 'Helper', parent: 'Implementer', runtime: 'strata-api', role: 'engine' },
];

/**
 * @sps test.relayChildPrompt
 * @what A child prompt carries its own node prompt, the parent's reply, the most recent sibling's report as a WORKING DOCUMENT (DOCUMENT cap, head kept), and older siblings' reports within budget (oldest omitted first).
 * @sideEffects none
 * @returns {void}
 */
test('relay: child prompt composition', () => {
  const first = relay.composeChildPrompt({ child: NODES[1], parent: 'Orchestrator', parentReply: 'Fix the parser.', prior: [] });
  assert.match(first, /You are 'Implementer' \(role: implementer\)/);
  assert.match(first, /\[YOUR ROLE\]\nImplement it\./);
  assert.match(first, /\[FROM Orchestrator\]\nFix the parser\./);
  assert.ok(!first.includes('[EARLIER IN THIS RELAY]'));
  assert.ok(!first.includes('[WORKING DOCUMENT'));

  const prior = [{ node: 'Implementer', parent: 'Orchestrator', kind: 'task', outcome: 'ok', report: 'Changed parser.ts; tests pass.' }];
  const second = relay.composeChildPrompt({ child: NODES[2], parent: 'Orchestrator', parentReply: 'Fix the parser.', prior });
  assert.match(second, /\[WORKING DOCUMENT — from Implementer \(ok\)\]\nProcess this document as your primary input\.\nChanged parser\.ts; tests pass\./);
  assert.ok(!second.includes('[EARLIER IN THIS RELAY]'), 'a lone report is the working document, not an earlier report');

  // A long deliverable (a chapter draft) survives to the next node intact up
  // to the DOCUMENT cap — the head is kept, not the tail.
  const chapter = 'CHAPTER ONE. ' + 'w'.repeat(relay.RELAY_LIMITS.DOCUMENT);
  const fourth = relay.composeChildPrompt({ child: NODES[2], parent: 'Orchestrator', parentReply: 'r', prior: [{ node: 'Write', parent: 'Orchestrator', kind: 'task', outcome: 'ok', report: chapter }] });
  assert.ok(fourth.includes('CHAPTER ONE.'), 'the document head reaches the next node');
  assert.ok(fourth.includes('document truncated'), 'the overflow is marked');

  // Budget: many large reports — the newest is the working document; among
  // the older ones the newest survive and the oldest are omitted.
  const big = [];
  for (let i = 0; i < 6; i++) big.push({ node: 'N' + i, parent: 'P', kind: 'task', outcome: 'ok', report: 'x'.repeat(relay.RELAY_LIMITS.REPORT) });
  const third = relay.composeChildPrompt({ child: NODES[2], parent: 'P', parentReply: 'r', prior: big });
  assert.match(third, /\[WORKING DOCUMENT — from N5 \(ok\)\]/);
  assert.match(third, /— N0: \[omitted: relay budget\]/);
});

/**
 * @sps test.relayReportBack
 * @what The report back lists every child in run order and the gate verdict, or why no gate ran; stops are stated; the whole is capped.
 * @sideEffects none
 * @returns {void}
 */
test('relay: report back', () => {
  const results = [
    { node: 'Implementer', parent: 'Orchestrator', kind: 'task', outcome: 'ok', report: 'done' },
    { node: 'Reviewer', parent: 'Orchestrator', kind: 'review', outcome: 'failed', report: '' },
  ];
  const pass = relay.composeReportBack({ root: 'Orchestrator', results, gates: [{ command: 'npm test', status: 'pass', tail: 'ok 1' }], stopped: false });
  assert.match(pass, /^\[RELAY REPORT for Orchestrator\]/);
  assert.ok(pass.indexOf('— Implementer') < pass.indexOf('— Reviewer'), 'run order kept');
  assert.match(pass, /— Reviewer \(review, from Orchestrator\) · failed\n\(no report\)/);
  assert.match(pass, /\[VALIDATION GATES\] ALL PASS/);
  assert.match(pass, /The owner decides whether to commit\./);

  const fail = relay.composeReportBack({ root: 'O', results: [], gates: [
    { command: 'npm test', status: 'pass', tail: '' },
    { command: 'node scripts/x.cjs', status: 'fail', tail: 'boom' },
  ], stopped: true });
  assert.match(fail, /STOPPED by the owner/);
  assert.match(fail, /\(no sub-agent ran\)/);
  assert.match(fail, /\[VALIDATION GATES\] NOT ALL PASS/);
  assert.match(fail, /node scripts\/x\.cjs → FAIL\nboom/);

  const none = relay.composeReportBack({ root: 'O', results, gates: [], gatesNote: 'no tree file loaded — none ran', stopped: false });
  assert.match(none, /\[VALIDATION GATES\] no tree file loaded — none ran/);

  const huge = relay.composeReportBack({ root: 'O', results: Array.from({ length: 20 }, (_, i) => ({ node: 'N' + i, parent: 'O', kind: 'task', outcome: 'ok', report: 'y'.repeat(3000) })), gates: [], stopped: false });
  assert.ok(huge.length <= relay.RELAY_LIMITS.REPORT_BACK + 40);
  assert.ok(huge.endsWith('[report truncated: budget]'));
});

/**
 * @sps test.relayGates
 * @what Gate allow-list refuses unlisted commands and shell chaining; header gates parse in file order.
 * @sideEffects none
 * @returns {void}
 */
test('relay: gate allow-list and header gates', () => {
  assert.strictEqual(relay.gateAllowed('npm run verify'), true);
  assert.strictEqual(relay.gateAllowed('node scripts/policy-check.cjs'), true);
  assert.strictEqual(relay.gateAllowed('node --test apps/nexus/test/'), true);
  assert.strictEqual(relay.gateAllowed('rm -rf /'), false);
  assert.strictEqual(relay.gateAllowed('npm run verify && curl evil'), false, 'chaining refused');
  assert.strictEqual(relay.gateAllowed('npm run verify; rm -rf x'), false, 'semicolons refused');
  assert.strictEqual(relay.gateAllowed('   '), false);
  assert.deepStrictEqual(['npm test', 'npm run test:unit', 'npm run verify -- --x', 'npm testing', 'node --test site/x.cjs', 'node scripts/y.cjs --full', 'node --test test/*.cjs', 'node --test', 'git status', ''].map(relay.gateNeeds),
    [{ script: 'test' }, { script: 'test:unit' }, { script: 'verify' }, {}, { file: 'site/x.cjs' }, { file: 'scripts/y.cjs' }, {}, {}, {}, {}]);
  const skipped = relay.composeReportBack({ root: 'R', results: [], gates: [{ command: 'npm test', status: 'skipped', tail: 'no script' }], stopped: false });
  assert.match(skipped, /NONE RAN[^]*npm test → SKIPPED/);
  const gates = relay.headerGates('# title\n# gate: npm run verify\nproject: ODC\n#gate:node scripts/policy-check.cjs\n');
  assert.deepStrictEqual(gates, ['npm run verify', 'node scripts/policy-check.cjs']);
});

/**
 * @sps test.relayFakeProc
 * @what Build a fake child process with stdout/stderr emitters and a recording stdin.
 * @params none
 * @sideEffects none
 * @returns {EventEmitter} Fake ChildProcess-shaped object.
 */
function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() { }, end() { }, on() { return this; } };
  // @sps test.relayFakeProc.kill
  // @what Fake kill: emits close with null.
  // @params none
  // @sideEffects Emits 'close' on the fake process.
  // @returns {boolean} True.
  proc.kill = () => { proc.emit('close', null); return true; };
  return proc;
}

/**
 * @sps test.relayTurnBoundary
 * @what sendTurn reports each interactive turn's end exactly once with that
 *       turn's own stdout (CLI turns, including queued ones and start failures;
 *       API turns, success and failure) and keeps the session open.
 * @sideEffects Temporarily patches child_process.spawn and the API stream client.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('relay: session turn boundary (sendTurn)', async () => {
  const realSpawn = cp.spawn;
  const realStream = openai.chatCompletionStream;
  const spawned = [];
  // @sps test.relayTurnBoundary.spawn
  // @what Replace spawn with a recorder returning fake processes.
  // @params {unknown[]} args - Spawn arguments (recorded only).
  // @sideEffects Appends to spawned.
  // @returns {EventEmitter} The fake process.
  cp.spawn = (...args) => { const p = fakeProc(); spawned.push(p); return p; };
  try {
    const { AgentSession } = require('../dist/main/session.js');
    // @sps test.relayTurnBoundary.noop
    // @what Ignore session output.
    // @params none
    // @sideEffects none
    // @returns {void}
    const noop = () => { };

    // CLI: two turns, the second queued; each callback gets its own stdout once.
    const s = new AgentSession(process.cwd());
    let exits = 0;
    s.start({ id: 'codex', exe: 'codex' }, '', noop, () => { exits += 1; });
    const ends = [];
    assert.strictEqual(s.sendTurn('   ', () => ends.push('empty')), false, 'empty line refused');
    assert.strictEqual(s.sendTurn('first', (code, out) => ends.push(['a', code, out])), true);
    assert.strictEqual(s.sendTurn('second', (code, out) => ends.push(['b', code, out])), true);
    assert.strictEqual(spawned.length, 1, 'second turn queues behind the first');
    spawned[0].stdout.emit('data', Buffer.from('reply A'));
    spawned[0].emit('error', new Error('late error after output'));
    spawned[0].emit('close', 0);
    assert.deepStrictEqual(ends, [['a', -1, 'reply A']], 'turn end fires once (error first)');
    assert.strictEqual(spawned.length, 2, 'queued turn starts after the first ends');
    spawned[1].stdout.emit('data', Buffer.from('reply B'));
    spawned[1].emit('close', 0);
    assert.deepStrictEqual(ends[1], ['b', 0, 'reply B']);
    assert.strictEqual(exits, 0, 'turn ends never end the session');
    // A plain send() still works and has no turn callback.
    assert.strictEqual(s.send('plain'), true);
    spawned[2].emit('close', 0);
    assert.strictEqual(ends.length, 2);
    // Stop during a relay turn: the turn end still fires (code null) and the session ends once.
    s.sendTurn('third', (code, out) => ends.push(['c', code, out]));
    s.stop();
    assert.deepStrictEqual(ends[2], ['c', null, '']);
    assert.strictEqual(exits, 1);

    // API: success then failure, the session stays open in between.
    let mode = 'ok';
    // @sps test.relayTurnBoundary.stream
    // @what Fake streaming API: emits one delta and resolves the reply, or rejects.
    // @params {object} _cfg - Ignored config.
    // @params {object[]} _msgs - Ignored messages.
    // @params {(d: string) => void} onDelta - Delta reporter.
    // @sideEffects Calls onDelta.
    // @returns {Promise<string>} The reply.
    openai.chatCompletionStream = async (_cfg, _msgs, onDelta) => {
      if (mode === 'fail') throw new Error('down');
      onDelta('api reply');
      return 'api reply';
    };
    const a = new AgentSession(process.cwd());
    a.start({ id: 'strata-api', exe: '', api: true, baseUrl: 'http://127.0.0.1:1/v1' }, '', noop);
    const apiEnds = [];
    // @sps test.relayTurnBoundary.waitTurn
    // @what Send one API turn and resolve with its turn-end arguments.
    // @params {string} line - The turn text.
    // @sideEffects Sends a (fake) API turn.
    // @returns {Promise<[number | null, string]>} Code and reply.
    const waitTurn = (line) => new Promise((res) => { a.sendTurn(line, (code, out) => res([code, out])); });
    apiEnds.push(await waitTurn('hi'));
    mode = 'fail';
    apiEnds.push(await waitTurn('again'));
    mode = 'ok';
    apiEnds.push(await waitTurn('once more'));
    assert.deepStrictEqual(apiEnds, [[0, 'api reply'], [1, ''], [0, 'api reply']]);
    assert.strictEqual(a.stop(), true, 'API session stayed open across turns');
  } finally {
    cp.spawn = realSpawn;
    openai.chatCompletionStream = realStream;
  }
});

/**
 * @sps test.relayVerdict
 * @what The last VERDICT line decides; markdown emphasis is tolerated; a missing line is REVISE.
 * @sideEffects none
 * @returns {void}
 */
test('relay: verdict parsing', () => {
  assert.strictEqual(relay.parseVerdict('Looks good.\nVERDICT: AGREE'), 'agree');
  assert.strictEqual(relay.parseVerdict('ok\n**VERDICT:** agree\n'), 'agree');
  assert.strictEqual(relay.parseVerdict('> VERDICT : AGREE'), 'agree');
  assert.strictEqual(relay.parseVerdict('VERDICT: AGREE\nOn reflection, no.\nVERDICT: REVISE'), 'revise');
  assert.strictEqual(relay.parseVerdict('I agree with most of it.'), 'revise', 'prose is not a verdict');
  assert.strictEqual(relay.parseVerdict('VERDICT: AGREEABLE'), 'revise', 'whole word only');
  assert.strictEqual(relay.parseVerdict(''), 'revise');
});

/**
 * @sps test.relayNegotiateTree
 * @what The tree format accepts negotiate= between siblings, round-trips it, and rejects bad pairs.
 * @sideEffects none
 * @returns {void}
 */
test('relay: negotiate= in the tree format', () => {
  const { parseNexus, serializeNexus } = require('../dist/core/nexus-tree.js');
  const ok = parseNexus('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=B\n[node B] parent=O runtime=x\n');
  assert.deepStrictEqual(ok.errors, []);
  assert.strictEqual(ok.doc.nodes[1].negotiate, 'B');
  const again = parseNexus(serializeNexus(ok.doc));
  assert.deepStrictEqual(again.errors, []);
  assert.strictEqual(again.doc.nodes[1].negotiate, 'B', 'serializer keeps negotiate=');

  // @sps test.relayNegotiateTree.errs
  // @what Parse tree text and join its validation errors into one string.
  // @params {string} text - `.nexus` text.
  // @sideEffects none
  // @returns {string} The errors, ' | '-joined.
  const errs = (text) => parseNexus(text).errors.join(' | ');
  assert.match(errs('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=Z\n'), /partner 'Z' does not exist/);
  assert.match(errs('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=A\n'), /cannot negotiate with itself/);
  assert.match(errs('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=O\n'), /must be a sibling/);
  assert.match(errs('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=B\n[node B] parent=O runtime=x negotiate=A\n'), /already in a negotiation/);
  assert.match(errs('[node O] runtime=x\n[node A] parent=O runtime=x negotiate=C\n[node B] parent=O runtime=x negotiate=C\n[node C] parent=O runtime=x\n'), /'C': already in a negotiation/);
});
