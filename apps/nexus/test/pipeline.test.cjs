'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  SECTION_CAPS, RELAY_CAPS, STATE_LOG_MAX,
  emptyPipelineState, truncateSection, parseContract, normalizeTokens,
  scoreEntry, retrieveSlice, composeRelayPackage, composeSynthPrompt, applySynthesis,
} = require('../dist/core/pipeline.js');

/**
 * @sps test.pipelineSuite
 * @what Verify the relay-cycle primitives: contract parsing with caps applied
 *       before persistence, deterministic retrieval, budgeted relay packages,
 *       and versioned state with a proposal decision ledger (owner-locked
 *       details 1-5).
 * @sideEffects none
 * @returns {void}
 */
test('pipeline: contract, retrieval, relay, state versioning', () => {
  // 1. Full contract parses; status normalises.
  const full = [
    'SUMMARY: world updated with two events',
    'DATA: {"events": 2}',
    'STATE_CHANGES: weather=rain',
    'STATUS: success',
  ].join('\n');
  let b = parseContract('World', full);
  assert.strictEqual(b.node, 'World');
  assert.strictEqual(b.summary, 'world updated with two events');
  assert.strictEqual(b.data, '{"events": 2}');
  assert.strictEqual(b.stateChanges, 'weather=rain');
  assert.strictEqual(b.status, 'success');
  assert.strictEqual(b.truncated, false);

  b = parseContract('X', 'SUMMARY: s\nSTATUS: FAILURE while checking');
  assert.strictEqual(b.status, 'failure');
  b = parseContract('X', 'SUMMARY: s\nSTATUS: maybe');
  assert.strictEqual(b.status, 'incomplete');

  // Owner-locked detail 1: malformed output never bypasses storage limits.
  const huge = 'x'.repeat(SECTION_CAPS.SUMMARY + 500);
  b = parseContract('X', huge);
  assert.strictEqual(b.status, 'incomplete');
  assert.strictEqual(b.summary.length, SECTION_CAPS.SUMMARY);
  assert.strictEqual(b.truncated, true);

  // Each section truncates independently at its own cap.
  const big = [
    'SUMMARY: ' + 'a'.repeat(SECTION_CAPS.SUMMARY + 10),
    'DATA: ' + 'd'.repeat(SECTION_CAPS.DATA + 10),
    'STATE_CHANGES: ' + 's'.repeat(SECTION_CAPS.STATE_CHANGES + 10),
    'STATUS: success',
  ].join('\n');
  b = parseContract('X', big);
  assert.strictEqual(b.summary.length, SECTION_CAPS.SUMMARY);
  assert.strictEqual(b.data.length, SECTION_CAPS.DATA);
  assert.strictEqual(b.stateChanges.length, SECTION_CAPS.STATE_CHANGES);
  assert.strictEqual(b.truncated, true);

  // truncateSection edge.
  assert.deepStrictEqual(truncateSection('abc', 10), { text: 'abc', truncated: false });

  // 3. Retrieval determinism and ordering.
  const prior = [
    { pass: 1, node: 'World', summary: 'rain falls on the market district' },
    { pass: 1, node: 'Character', summary: 'the baker seeks revenge on the guild' },
    { pass: 2, node: 'World', summary: 'unrelated quiet morning in the temple' },
  ];
  const r1 = retrieveSlice(prior, 'market district baker', RELAY_CAPS.RETRIEVAL);
  const r2 = retrieveSlice(prior, 'market district baker', RELAY_CAPS.RETRIEVAL);
  assert.strictEqual(r1, r2); // identical inputs -> identical retrieval
  assert.ok(r1.length <= RELAY_CAPS.RETRIEVAL);
  assert.ok(r1.indexOf('World') < r1.indexOf('Character'), 'more relevant entry ranks first');
  // Zero-score entries are excluded entirely.
  assert.ok(retrieveSlice(prior, 'temple quiet', RELAY_CAPS.RETRIEVAL).indexOf('Character') === -1);
  // Tie-breaking: equal scores order by pass asc then node asc.
  const tie = retrieveSlice([
    { pass: 2, node: 'B', summary: 'guild guild guild' },
    { pass: 1, node: 'A', summary: 'guild guild guild' },
  ], 'guild', 1500);
  assert.ok(tie.indexOf('cycle 1') < tie.indexOf('cycle 2'));
  // Cap respected even with many matches.
  const many = Array.from({ length: 50 }, (_, i) => ({ pass: i, node: 'N' + i, summary: 'guild token here' }));
  assert.ok(retrieveSlice(many, 'guild token', 300).length <= 300);
  assert.strictEqual(retrieveSlice([], 'guild', 100), '');
  // normalizeTokens determinism.
  assert.deepStrictEqual(normalizeTokens('The Baker AND guild!'), ['baker', 'guild']);
  assert.strictEqual(scoreEntry(['guild', 'guild', 'guild'], ['guild']), 2);

  // 4. Relay package: budgets, ordering, deterministic.
  const blocks = [
    { node: 'God', block: parseContract('God', 'SUMMARY: story rule check passed\nDATA: {}\nSTATUS: success') },
    { node: 'World', block: parseContract('World', 'SUMMARY: rain event added\nDATA: {"e":1}\nSTATUS: success') },
  ];
  const pkg1 = composeRelayPackage({
    instructions: 'update the world and events',
    plan: 'cycle plan: introduce rain',
    state: 'state v3: dry season',
    prior: blocks,
    retrieval: retrieveSlice(prior, 'world rain', RELAY_CAPS.RETRIEVAL),
  });
  const pkg2 = composeRelayPackage({
    instructions: 'update the world and events',
    plan: 'cycle plan: introduce rain',
    state: 'state v3: dry season',
    prior: blocks,
    retrieval: retrieveSlice(prior, 'world rain', RELAY_CAPS.RETRIEVAL),
  });
  assert.strictEqual(pkg1, pkg2);
  assert.ok(pkg1.length <= RELAY_CAPS.PACKAGE);
  assert.ok(pkg1.includes('[INSTRUCTIONS]') && pkg1.includes('[CYCLE PLAN]') && pkg1.includes('[CURRENT STATE]'));
  assert.ok(pkg1.includes('[RELAY — earlier engines this cycle]') && pkg1.includes('SUMMARY: story rule check passed'));
  assert.ok(pkg1.includes('[MEMORY RETRIEVAL]') && pkg1.includes('[OUTPUT CONTRACT]'));
  // Package cap holds even with oversized inputs.
  const bigPkg = composeRelayPackage({
    instructions: 'i'.repeat(RELAY_CAPS.INSTRUCTIONS + 5000),
    plan: 'p'.repeat(RELAY_CAPS.PLAN + 5000),
    state: 's'.repeat(RELAY_CAPS.STATE + 5000),
    prior: Array.from({ length: 20 }, (_, i) => ({ node: 'N' + i, block: parseContract('N' + i, 'SUMMARY: ' + 'z'.repeat(3000) + '\nDATA: ' + 'y'.repeat(3000) + '\nSTATUS: success') })),
    retrieval: 'r'.repeat(5000),
  });
  assert.ok(bigPkg.length <= RELAY_CAPS.PACKAGE);

  // 5. State versioning + decision ledger.
  let st = emptyPipelineState();
  assert.strictEqual(st.version, 1);
  const proposals = [
    { node: 'World', changes: 'weather=rain' },
    { node: 'Character', changes: 'baker goal: find guild' },
    { node: 'Writing', changes: 'chapter 2 opens in rain' },
  ];
  const synth = [
    'STATE: dry season ends; rain begins over the market district.',
    'DECISIONS:',
    'ACCEPT World :: consistent with story rules',
    'MODIFY Character :: narrow goal to the guild ledger',
    // Writing proposal deliberately gets no verdict -> REJECT by default.
  ].join('\n');
  st = applySynthesis(st, 'c1', synth, proposals);
  assert.strictEqual(st.version, 2);
  assert.strictEqual(st.cycleId, 'c1');
  assert.strictEqual(st.text, 'dry season ends; rain begins over the market district.');
  assert.strictEqual(st.log.length, 1);
  assert.strictEqual(st.log[0].accepted.length, 1);
  assert.strictEqual(st.log[0].modified.length, 1);
  assert.strictEqual(st.log[0].rejected.length, 1);
  assert.ok(st.log[0].rejected[0].includes('Writing'));
  assert.ok(st.log[0].rejected[0].includes('no verdict given'));
  // Missing STATE: keeps the previous text (deterministic fallback).
  const before = st.text;
  st = applySynthesis(st, 'c2', 'DECISIONS:\nACCEPT World :: ok', [{ node: 'World', changes: 'x' }]);
  assert.strictEqual(st.version, 3);
  assert.strictEqual(st.text, before);
  // Log stays bounded.
  for (let i = 0; i < STATE_LOG_MAX + 5; i++) st = applySynthesis(st, 'c' + (i + 3), 'STATE: t', []);
  assert.strictEqual(st.log.length, STATE_LOG_MAX);

  // Synthesis prompt carries every report and the contract.
  const sp = composeSynthPrompt(st, blocks, 'plan tail');
  assert.ok(sp.includes('— God (success)') && sp.includes('— World (success)'));
  assert.ok(sp.includes('STATE:') && sp.includes('DECISIONS:'));
});

/**
 * @sps test.pipelineLoopTruthSuite
 * @what The faults found in the 2026-12-24 review of the shipped trees stay fixed: the newest report is never the one dropped, every session is told the objective and the pass, a long result travels whole, Markdown markers and a result written before the markers are read, and the package cap never drops the contract.
 * @sideEffects none
 * @returns {void}
 */
test('pipeline: what a stage works on reaches it', () => {
  const { relayList, describeWork, captureCap, mergePipelineCaps, isNone } = require('../dist/core/pipeline.js');
  // @sps test.pipelineLoopTruthSuite.item
  // @what One engine's report with sections of a given size.
  // @params {string} node - Engine name (repeated as the text).
  // @params {number} s - SUMMARY length.
  // @params {number} d - DATA length.
  // @sideEffects none
  // @returns {{node: string, block: object}} The relay item.
  const item = (node, s, d) => ({ node, block: parseContract(node, `SUMMARY: ${(node + ' ').repeat(s).slice(0, s)}\nDATA: ${(node + 'data ').repeat(d).slice(0, d)}\nSTATUS: success`) });
  const prior = [item('Plan', 1400, 9000), item('Design', 1400, 9000), item('Write', 1400, 11000)];
  const list = relayList(prior, RELAY_CAPS.RELAY);
  assert.ok(list.length <= RELAY_CAPS.RELAY);
  assert.ok(list.includes(prior[2].block.data) && list.includes(prior[2].block.summary), 'the newest report is complete');
  assert.ok(relayList(prior, 6000).includes(prior[1].block.summary.slice(0, 500)), 'older summaries keep their share when the newest report is long');
  assert.ok(list.indexOf('— Plan') < list.indexOf('— Design') && list.indexOf('— Design') < list.indexOf('— Write'), 'listed in tree order');
  assert.ok(list.includes('SUMMARY: Plan') && list.includes('SUMMARY: Design'), 'older summaries still get a share');
  assert.ok(list.includes('DATA: [omitted: relay budget]') && !list.includes('Plandata'));
  const tight = relayList(prior, 1000);
  assert.ok(tight.length <= 1000 && tight.includes('SUMMARY: Write') && tight.includes('[cut: relay budget]') && tight.includes('— Plan: [omitted: relay budget]'));
  for (const budget of [120, 400, 2000, 5000, 9000, 14000]) assert.ok(relayList(prior, budget).length <= budget, 'budget ' + budget);
  assert.strictEqual(relayList([], 500), '');

  // Everything at its cap at once: the contract, the instructions and the newest report survive.
  const about = { objective: 'Write a novel', pass: 2, maxPasses: 5, note: 'Make it darker' };
  const full = composeRelayPackage({ instructions: 'i'.repeat(9000), plan: 'p'.repeat(9000), state: 's'.repeat(9000), prior, retrieval: 'r'.repeat(9000), about });
  assert.ok(full.length <= RELAY_CAPS.PACKAGE);
  for (const part of ['[OBJECTIVE]\nWrite a novel', 'pass 2 of up to 5', 'Do not start again', 'Make it darker', '[OUTPUT CONTRACT]', prior[2].block.data, 'Never make up sources']) assert.ok(full.includes(part), part.slice(0, 40));
  const small = composeRelayPackage({ instructions: 'x', plan: 'y', state: '', prior, retrieval: '' }, mergePipelineCaps({ relay: { PACKAGE: 3000 } }));
  assert.ok(small.length <= 3000 && small.includes('STATUS: success | failure | incomplete') && small.includes('[package truncated: budget]'));
  assert.ok(!composeRelayPackage({ instructions: 'x', plan: 'y', state: '', prior: [], retrieval: '', about: { ...about, pass: 1, note: undefined } }).includes('Do not start again'));
  // An agent knows who works before and after it, and is told to leave them their part.
  // @sps test.pipelinePlaced
  // @what Compose the package of agent "Plan" at a level with the given agents.
  // @params {string[]} order - The agents in running order.
  // @sideEffects none
  // @returns {string} The package.
  const placed = (order) => composeRelayPackage({ instructions: 'x', plan: 'y', state: '', prior: [], retrieval: '', about: { ...about, team: { me: 'Plan', order } } });
  assert.match(placed(['Assess', 'Plan', 'Teach']), /You are Plan\. .*: Assess, Plan, Teach\. Do your own part only/);
  assert.ok(!placed(['Plan']).includes('You are Plan'));

  // Markdown markers, a deliverable before the markers, and no markers at all.
  for (const text of ['**SUMMARY:** did it\n**DATA:** the text\n**STATE CHANGES:** none\n**STATUS:** success', '## SUMMARY\ndid it\n### DATA:\nthe text\n## STATUS\nsuccess']) {
    const b = parseContract('X', text);
    assert.deepStrictEqual([b.summary, b.data, b.status], ['did it', 'the text', 'success']);
  }
  const heading = parseContract('X', 'SUMMARY: s\nDATA: intro\n## Summary of changes\n## DATA flow\nmore\nSTATUS: success');
  assert.strictEqual(heading.data, 'intro\n## Summary of changes\n## DATA flow\nmore', 'headings of the text itself are not markers');
  const chapter = 'Chapter one. ' + 'word '.repeat(300);
  const before = parseContract('X', chapter + '\nSUMMARY: wrote chapter one\nSTATUS: success');
  assert.strictEqual(before.data, chapter.trim());
  assert.strictEqual(parseContract('X', 'Sure, here it is:\nSUMMARY: s\nSTATUS: success').data, '');
  const bare = parseContract('X', 'y'.repeat(SECTION_CAPS.SUMMARY + 700));
  assert.deepStrictEqual([bare.summary.length, bare.data.length, bare.status], [SECTION_CAPS.SUMMARY, 700, 'incomplete']);

  assert.ok(captureCap(mergePipelineCaps()) >= SECTION_CAPS.SUMMARY + SECTION_CAPS.DATA + SECTION_CAPS.STATE_CHANGES);
  assert.ok(captureCap(mergePipelineCaps({ sections: { DATA: 90000 } })) > 90000, 'raised limits are not undone by the capture');
  assert.strictEqual(describeWork({ access: 'write', calls: 3, failed: 1, denied: 1 }), '3 tool calls, 1 failed, 1 refused');
  assert.strictEqual(describeWork({ access: 'read', calls: 1, failed: 0, denied: 0 }), '1 tool call, read only');
  assert.match(describeWork({ access: 'write', calls: 0, failed: 0, denied: 0 }), /changed nothing/);
  assert.deepStrictEqual(['none', 'None.', '', ' - ', 'n/a', 'No changes'].map(isNone), [true, true, true, true, true, true]);
  assert.ok(!isNone('none of the tests pass') && !isNone('weather=rain'));
});

/**
 * @sps test.pipelineWrapUpSuite
 * @what The wrap-up session knows the objective, its own role, and what the app saw each agent do; it is offered the OWNER line only when the owner allows pausing; and its decisions are read in the forms models write them.
 * @sideEffects none
 * @returns {void}
 */
test('pipeline: wrap-up prompt, owner requests, decision forms', () => {
  const { ownerAsk, OWNER_ASK_MAX } = require('../dist/core/pipeline.js');
  const block = parseContract('Coder', 'SUMMARY: fixed it\nDATA: ' + 'd'.repeat(9000) + '\nSTATUS: success');
  block.work = 'used no tools, so it changed nothing';
  const about = { objective: 'Fix the bug', pass: 1, maxPasses: 3, role: 'Judge hard.' };
  const plain = composeSynthPrompt(emptyPipelineState(), [{ node: 'Coder', block }], 'plan', '', undefined, about);
  for (const part of ['Fix the bug', 'Judge hard.', 'wrap-up of pass 1 of up to 3', 'Coder (success; used no tools, so it changed nothing)']) assert.ok(plain.includes(part), part);
  assert.ok(!plain.includes('OWNER:'));
  assert.ok(composeSynthPrompt(emptyPipelineState(), [], 'plan', '', undefined, { ...about, mayPause: true }).includes('OWNER: add this line only when'));
  const many = Array.from({ length: 8 }, (_, i) => ({ node: 'N' + i, block }));
  assert.ok(composeSynthPrompt(emptyPipelineState(), many, 'plan').length < RELAY_CAPS.PACKAGE + 8000, 'reports share the package budget');

  assert.strictEqual(ownerAsk('Good pass.\nSTATE: s\nDECISIONS:\nACCEPT A :: ok\nOWNER: Please answer the\nfive questions.'), 'Please answer the\nfive questions.');
  assert.strictEqual(ownerAsk('**OWNER:** pick a title'), 'pick a title');
  for (const none of ['STATE: Owner: Kim', 'OWNER: none', 'OWNER: N/A.', 'OWNER:', 'nothing here']) assert.strictEqual(ownerAsk(none), '', none);
  assert.strictEqual(ownerAsk('OWNER: ' + 'q'.repeat(OWNER_ASK_MAX * 2)).length, OWNER_ASK_MAX);

  const names = ['A', 'B_2', 'C', 'D'].map((node) => ({ node, changes: 'x' }));
  const st = applySynthesis(emptyPipelineState(), 'c1', '**STATE:** new state\nOwner: Kim keeps the list\n## DECISIONS\n- ACCEPT A :: fine\n* **MODIFY** B_2: smaller\n1. REJECT C — wrong\nOWNER: none', names);
  assert.strictEqual(st.text, 'new state\nOwner: Kim keeps the list');
  assert.deepStrictEqual([st.log[0].accepted, st.log[0].modified, st.log[0].rejected], [['A — fine'], ['B_2 — smaller'], ['C — wrong', 'D — no verdict given']]);
});
