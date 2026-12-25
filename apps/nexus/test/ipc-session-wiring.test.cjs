'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { fakeStrata } = require('./strata-fake.cjs');

// R9 remainder (HANDOVER §6 item 9): fake-session tests for the spawn/exit
// wiring itself. The suite drives the REAL registerIpc() with a fake IpcMain,
// a fake child_process.spawn, and a fake API client — no real process and no
// network. Every double lives in this file only: the packaging ignore list
// keeps /test out of every artifact, and package-plan.test.cjs asserts no
// compiled output under dist/ references these doubles.

const CWD = path.join(__dirname, '..');
// The app folder of this fake app is dist/, so a tree file under data/ stands
// for one in the owner's own project: outside the app folder.
const APP_DIR = path.join(CWD, 'dist');
const electronId = require.resolve('electron');
require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: { app: { getAppPath: () => APP_DIR } } };
const OPTS = { reasoning: 'off', permission: 'auto', tokenLimit: 0 };

const realSpawn = cp.spawn;
const openai = require('../dist/core/openai-client.js');
const realChat = openai.chatCompletion;
const realStreamChat = openai.chatCompletionStream;
const realToolStep = openai.chatToolStep;
const realContext = openai.modelContext;
const realModels = openai.listModels;
const realExecFile = cp.execFile;

/**
 * @sps test.wiringFakeSpawnProc
 * @what Build a fake child process recording stdin writes, with stdout/stderr
 *       event sources. pid stays undefined so session.killProcessTree falls
 *       back to the plain kill path — the suite never spawns taskkill.
 * @params none
 * @sideEffects none
 * @returns {EventEmitter} Fake ChildProcess-shaped object.
 */
function wiringFakeSpawnProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { writes: [], ended: false, write(s) { this.writes.push(s); }, end(s) { if (s) this.writes.push(s); this.ended = true; }, on() { return this; } };
  proc.killCalls = 0;
  // @sps test.wiringFakeKill
  // @what Fake kill: counts the call and emits the close event with null.
  // @params none
  // @sideEffects Emits 'close' on the fake process.
  // @returns {boolean} True, as Node's kill does.
  proc.kill = () => { proc.killCalls += 1; proc.emit('close', null); return true; };
  return proc;
}

/**
 * @sps test.wiringFakeIpcMain
 * @what Build a fake IpcMain recording handle()/on() registrations so the
 *       suite can invoke the real handlers directly.
 * @params none
 * @sideEffects none
 * @returns {{handle: Function, on: Function, handlers: Map, onHandlers: Map}} The fake ipcMain.
 */
function wiringFakeIpcMain() {
  const handlers = new Map();
  const onHandlers = new Map();
  return {
    // @sps test.wiringFakeIpcMain.handle
    // @what Record a handle() registration keyed by channel name.
    // @params {string} ch - Channel name.
    // @params {Function} fn - The handler.
    // @sideEffects Stores fn in handlers.
    // @returns {void}
    handle: (ch, fn) => handlers.set(ch, fn),
    // @sps test.wiringFakeIpcMain.on
    // @what Record an on() registration keyed by channel name.
    // @params {string} ch - Channel name.
    // @params {Function} fn - The handler.
    // @sideEffects Stores fn in onHandlers.
    // @returns {void}
    on: (ch, fn) => onHandlers.set(ch, fn),
    handlers,
    onHandlers,
  };
}

/**
 * @sps test.wiringSettle
 * @what Let pending microtasks/timers of the wiring under test run.
 * @params none
 * @sideEffects none
 * @returns {Promise<void>} Resolves after a short tick.
 */
function wiringSettle() {
  return new Promise((r) => setTimeout(r, 25));
}

/**
 * @sps test.wiringUntil
 * @what Wait until something has happened, for at most ten seconds: a fixed wait is too short on a busy computer.
 * @params {() => boolean} done - Tells whether it has happened.
 * @sideEffects none
 * @returns {Promise<void>} Resolves when it has happened or the time is up (the assertions that follow then say what is missing).
 */
async function wiringUntil(done) {
  for (let i = 0; i < 400 && !done(); i++) await wiringSettle();
}

/**
 * @sps test.wiringSuite
 * @what Exercise the spawn→ledger→exit wiring through the real registerIpc:
 *       the tree-wide ceiling counts and releases live sessions, a late Stop
 *       is a no-op, delegation records run→done/failed honestly, loop role
 *       sessions register on loop:pass and release on exit, loop hops honour
 *       the machine-default runtime, and loops with tools report every tool
 *       call, keep each node's own runtime when asked, stop cleanly, pause
 *       for the owner and continue with the owner's note, and run
 *       runtime=default agents on the first usable runtime when no default is set;
 *       an open session says when it works and when it waits, and its end
 *       runs the owner's workflow; chats, tasks and relays on Strata work
 *       with Strata's own agent, and its questions reach the owner.
 * @sideEffects Patches child_process.spawn and execFile and the openai client for the
 *       duration of the test; builds stores under data/smoke-<ms>/ and
 *       deletes them at the end.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('ipc: spawn/exit session wiring (fake process, fake API client)', async () => {
  // G13 isolation: with --smoke on argv, every store registerIpc builds lives
  // in a throwaway data/smoke-<ms>/ folder this test deletes at the end.
  process.argv.push('--smoke');
  // A Strata that runs on this computer must not take part: its agent does not answer here until section J.
  fakeStrata('');
  const spawned = [];
  // @sps test.wiringSpawnRecorder
  // @what Replace child_process.spawn with a recorder returning fake processes.
  // @params {unknown[]} args - Spawn arguments (recorded, never executed).
  // @sideEffects Appends the fake process to spawned.
  // @returns {EventEmitter} The fake process.
  cp.spawn = (...args) => { const p = wiringFakeSpawnProc(); spawned.push({ args, proc: p }); return p; };
  let chatCalls = 0;
  let chatConfig = null;
  // @sps test.wiringChatStub
  // @what Fake API reply: counts the call and delivers one canned reply.
  // @params {unknown[]} args - Chat request arguments (unused).
  // @sideEffects Increments chatCalls.
  // @returns {Promise<string>} The canned reply.
  const fakeReply = (...args) => { chatCalls += 1; return Promise.resolve('fake api reply'); };
  openai.chatCompletion = fakeReply;
  // @sps test.wiringStreamStub
  // @what Fake streaming completion: one delta carrying the canned reply.
  // @params {object} cfg - Provider config, kept for the assertions.
  // @params {Array} msgs - Request messages (unused).
  // @params {(text: string) => void} onDelta - Delta sink.
  // @sideEffects Increments chatCalls; sets chatConfig; emits the reply as one delta.
  // @returns {Promise<string>} The canned reply.
  openai.chatCompletionStream = async (cfg, msgs, onDelta) => { chatConfig = cfg; const r = await fakeReply(); onDelta(r); return r; };
  const { registerIpc, cleanupSmokeData, flushAllStores } = require('../dist/main/ipc.js');
  const ipc = wiringFakeIpcMain();
  registerIpc(ipc);
  const sent = [];
  // @sps test.wiringEvent
  // @what Fake IpcMainInvokeEvent sender recording every renderer event.
  // @params {string} ch - Channel name.
  // @params {unknown} payload - Event payload.
  // @sideEffects Appends to sent.
  // @returns {void}
  const event = { sender: { send: (ch, payload) => { sent.push({ ch, payload }); } } };
  // @sps test.wiringCall
  // @what Invoke a registered handle() handler with the fake event first.
  // @params {string} ch - Channel name.
  // @params {unknown[]} args - Handler arguments after the event.
  // @sideEffects Runs the real handler.
  // @returns {Promise<unknown>} The handler's result.
  const call = (ch, ...args) => ipc.handlers.get(ch)(event, ...args);
  // @sps test.wiringFire
  // @what Fire a registered on() handler with the fake event first.
  // @params {string} ch - Channel name.
  // @params {unknown[]} args - Handler arguments after the event.
  // @sideEffects Runs the real handler.
  // @returns {void}
  const fire = (ch, ...args) => ipc.onHandlers.get(ch)(event, ...args);
  // @sps test.wiringEventsFor
  // @what Collect recorded events for one channel.
  // @params {string} ch - Channel name.
  // @sideEffects none
  // @returns {Array<{ch: string, payload: unknown}>} Matching events in order.
  const eventsFor = (ch) => sent.filter((e) => e.ch === ch);
  // @sps test.wiringLastProc
  // @what The most recently recorded fake process.
  // @params none
  // @sideEffects none
  // @returns {EventEmitter} The last fake process.
  const lastProc = () => spawned[spawned.length - 1].proc;
  // Declared up front so the failure-path cleanup below can reach them.
  let s1 = null;
  let s2 = null;
  let s3 = null;
  let d1 = null;
  let d2 = null;
  try {
    // A. Tree-wide ceiling counts live sessions; Stop releases them, and a
    //    late Stop on a finished session is a no-op (2026-12-09 leak reports).
    await call('tree-cap:set', 1);
    s1 = await call('agent:start', CWD, 'claude', 'probe one', OPTS);
    await assert.rejects(
      () => call('agent:start', CWD, 'claude', 'probe two', OPTS),
      /tree-wide session ceiling/,
    );
    fire('agent:stop', s1);
    const exitA = eventsFor('agent:exit').at(-1);
    assert.strictEqual(exitA.payload.id, s1);
    assert.strictEqual(exitA.payload.code, 0);
    // The exit released the session: the ceiling now admits a new one.
    s2 = await call('agent:start', CWD, 'claude', 'probe two', OPTS);
    assert.notStrictEqual(s2, s1);
    const beforeA = sent.length;
    fire('agent:stop', s1); // late Stop on the finished session: no-op
    assert.strictEqual(sent.length, beforeA);
    fire('agent:stop', s2);

    // B. Delegation lifecycle: the ledger record runs, ends 'done' on a clean
    //    exit, 'failed' on Stop mid-run, and a late Stop never re-marks a
    //    finished task 'failed'.
    d1 = await call('agent:delegate', CWD, 'Root', 'Worker', 'claude', 'task', 'do the work', OPTS);
    let hist = await call('delegation:history');
    assert.strictEqual(hist.at(-1).status, 'running');
    assert.strictEqual(hist.at(-1).to, 'Worker');
    assert.strictEqual(hist.at(-1).kind, 'task');
    lastProc().emit('close', 0);
    hist = await call('delegation:history');
    assert.strictEqual(hist.at(-1).status, 'done');
    const exitB = eventsFor('agent:exit').at(-1);
    assert.strictEqual(exitB.payload.id, d1.sessionId);
    assert.strictEqual(exitB.payload.timedOut, false);
    const beforeB = sent.length;
    fire('agent:stop', d1.sessionId); // session already released: no-op
    assert.strictEqual(sent.length, beforeB);
    assert.strictEqual((await call('delegation:history')).at(-1).status, 'done');
    d2 = await call('agent:delegate', CWD, 'Root', 'Worker', 'claude', 'review', 'check it', OPTS);
    fire('agent:stop', d2.sessionId);
    assert.strictEqual((await call('delegation:history')).at(-1).status, 'failed');
    assert.ok(eventsFor('agent:exit').some((e) => e.payload.id === d2.sessionId), 'stop fires the exit event');

    // C. Loop role sessions: every pass session announces itself on loop:pass
    //    and releases its bindings on exit, so the next session is never
    //    blocked by a leaked one and finished role sessions never count
    //    against the ceiling (2026-12-09 "stuck running" report).
    await call('tree-cap:set', 1);
    const loopRes = await call('loop:start', CWD, {
      objective: 'wiring probe', node: 'Root', runtime: 'claude', maxPasses: 1,
      roles: [{ name: 'Worker', runtime: 'claude' }],
    }, OPTS);
    assert.ok(loopRes.run && loopRes.run.id);
    await wiringSettle();
    let passEvents = eventsFor('loop:pass');
    assert.strictEqual(passEvents.length, 1, 'the plan session announced first');
    assert.strictEqual(passEvents[0].payload.phase, 'plan');
    assert.strictEqual(passEvents[0].payload.node, 'Root');
    lastProc().emit('close', 0); // the plan session ends cleanly
    await wiringSettle();
    passEvents = eventsFor('loop:pass');
    // The Worker hop only spawned because the plan session released its
    // bindings at exit: the ceiling is still 1, and a leaked plan session
    // would have refused this spawn.
    assert.ok(
      passEvents.some((e) => e.payload.phase === 'delegate' && e.payload.node === 'Worker'),
      'the Worker hop spawned after the plan exit',
    );
    const workerSid = passEvents.find((e) => e.payload.phase === 'delegate').payload.sessionId;
    lastProc().stdout.emit('data', Buffer.from('SUMMARY: worker done\nDATA: none\nSTATUS: success\n'));
    lastProc().emit('close', 0);
    await wiringSettle();
    // The role session's exit is announced (agent:exit) — the event the
    // renderer uses to demote the node card.
    assert.ok(eventsFor('agent:exit').some((e) => e.payload.id === workerSid), 'worker exit announced');
    passEvents = eventsFor('loop:pass');
    assert.ok(passEvents.some((e) => e.payload.phase === 'synthesize'), 'synthesis follows the round');
    lastProc().emit('close', 0);
    await wiringSettle();
    const stateEv = eventsFor('loop:state').at(-1);
    assert.strictEqual(stateEv.payload.status, 'cap-reached');
    // Every loop session released: with the ceiling still at 1 a fresh
    // session fits — no finished session leaked from the maps.
    s3 = await call('agent:start', CWD, 'claude', 'after the loop', OPTS);
    fire('agent:stop', s3);

    // D. Machine default runtime outranks a role's saved runtime for loop
    //    hops (owner 2026-12-09 sync rule): the hop runs as the machine
    //    default 'strata-api' through the fake API client — no CLI child.
    await call('default-runtime:set', 'strata-api');
    await call('tree-cap:set', 16);
    const beforeD = spawned.length;
    const chatsBefore = chatCalls;
    await call('loop:start', CWD, {
      objective: 'default runtime probe', node: 'Root', runtime: 'claude', maxPasses: 1,
      roles: [{ name: 'Writer', runtime: 'claude' }],
    }, OPTS);
    await wiringSettle();
    lastProc().emit('close', 0); // the plan session (loop node's own runtime)
    await wiringUntil(() => spawned.length >= beforeD + 2);
    // Exactly two CLI children (plan + synthesis, both the loop node's saved
    // runtime); the Writer hop runs as the machine default 'strata-api'
    // through the fake API client and spawns no child of its own.
    assert.strictEqual(spawned.length, beforeD + 2, 'plan + synthesis CLI children only');
    assert.ok(chatCalls > chatsBefore, 'the hop ran as the machine-default API runtime');
    const passD = eventsFor('loop:pass');
    assert.ok(passD.some((e) => e.payload.phase === 'delegate' && e.payload.node === 'Writer'));
    lastProc().emit('close', 0); // synthesis: the loop node's saved CLI runtime
    await wiringSettle();
    await call('default-runtime:set', '');

    // E. Loops with tools (owner 2026-12-24): each agent works on its own
    //    runtime with tools, every tool call reaches the loop's chat, only
    //    the final message travels on, and Permissions narrow the access.
    await call('default-runtime:set', 'strata-api');
    const asked = [];
    // @sps test.wiringModelContext
    // @what Stand in for the context-size lookup: the size is unknown.
    // @params none
    // @sideEffects none
    // @returns {Promise<number>} Always 0.
    openai.modelContext = async () => 0;
    // @sps test.wiringToolStep
    // @what Scripted API model: one file read, then a report with the relay contract.
    // @params {object} cfg - Provider config (unused).
    // @params {Array} messages - The conversation.
    // @params {Array} tools - Offered tools.
    // @sideEffects Appends to asked.
    // @returns {Promise<{text: string, calls: Array}>} The step.
    openai.chatToolStep = async (cfg, messages, tools) => {
      asked.push({ prompt: messages[1].content, tools: tools.map((t) => t.function.name), system: messages[0].content });
      return messages.length > 2 ? { text: 'SUMMARY: checked package.json\nDATA: none\nSTATUS: success', calls: [] }
        : { text: '', calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"package.json"}' } }] };
    };
    // @sps test.wiringClaudeTurn
    // @what Finish the newest fake Claude Code process: one tool call, some commentary, then its final message.
    // @params {string} report - The final message.
    // @sideEffects Emits output and close on the fake process.
    // @returns {Promise<void>} Resolves once the loop has moved on.
    const claudeTurn = async (report) => {
      const procs = spawned.length;
      const events = sent.length;
      for (const o of [
        { type: 'system', subtype: 'init', permissionMode: 'dontAsk' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'COMMENTARY' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
        { type: 'result', subtype: 'success', is_error: false, result: report, usage: { input_tokens: 1, output_tokens: 1 } },
      ]) lastProc().stdout.emit('data', JSON.stringify(o) + '\n');
      lastProc().emit('close', 0);
      await wiringUntil(() => spawned.length > procs || sent.slice(events).some((e) => e.ch === 'loop:state' && e.payload.status !== 'running'));
      await wiringSettle();
    };
    const beforeE = spawned.length;
    const noteStart = sent.length;
    const loopE = await call('loop:start', CWD, {
      objective: 'tool probe', node: 'Root', runtime: 'claude', maxPasses: 1, tools: 'write', ownRuntimes: true,
      roles: [{ name: 'Coder', runtime: 'strata-api' }, { name: 'Checker', runtime: 'strata-api' }],
      permissions: { Checker: 'read' },
    }, OPTS);
    assert.strictEqual(loopE.run.tools, 'write');
    const plan = spawned[beforeE];
    assert.ok(plan.args[1].includes('Read,Grep,Glob'), 'a planning node with sub-agents only reads');
    assert.match(plan.proc.stdin.writes.join(''), /do the work with their own tools: Coder, Checker/);
    await claudeTurn('PLAN: Coder edits a.js');
    assert.strictEqual(asked.length, 4, 'both sub-agents ran on their own runtime (two steps each), not on a CLI');
    assert.ok(asked[0].tools.includes('write_file'), 'the task may edit');
    assert.match(asked[0].prompt, /PLAN: Coder edits a\.js/);
    assert.match(asked[0].system, /Today is \w+day, \d{4}-\d\d-\d\d\./, 'an agent without a clock is told the date');
    assert.doesNotMatch(asked[0].prompt, /COMMENTARY/, 'only the final message travels on');
    assert.deepStrictEqual(asked[2].tools, ['list_files', 'read_file', 'search_text'], "Checker's Read only permission holds");
    assert.match(asked[2].prompt, /not change them/);
    await claudeTurn('SUMMARY: done\nSTATUS: success');
    const notes = sent.slice(noteStart).filter((e) => e.ch === 'loop:note').map((e) => e.payload.meta);
    const work = notes.filter((m) => m?.kind === 'work');
    assert.deepStrictEqual(work.map((m) => [m.node, m.runtime, m.access, m.outcome ?? 'started']), [
      ['Root', 'claude', 'read', 'started'], ['Root', 'claude', 'read', 'ok'],
      ['Coder', 'strata-api', 'write', 'started'], ['Coder', 'strata-api', 'write', 'ok'],
      ['Checker', 'strata-api', 'read', 'started'], ['Checker', 'strata-api', 'read', 'ok'],
      ['Root', 'claude', 'read', 'started'], ['Root', 'claude', 'read', 'ok'],
    ]);
    assert.ok(notes.some((m) => m?.kind === 'tool' && m.node === 'Coder' && m.detail === 'package.json' && m.outcome === 'ok'));
    const recE = eventsFor('loop:state').at(-1).payload;
    assert.strictEqual(recE.status, 'cap-reached');
    assert.deepStrictEqual(recE.passes[0].roleRecords.map((r) => [r.node, r.outcome, r.tools?.access, r.tools?.calls]), [
      ['Root', 'ok', 'read', 1], ['Coder', 'ok', 'write', 1], ['Checker', 'ok', 'read', 1], ['Root', 'ok', 'read', 1],
    ]);

    // A tree file outside the app directory (the owner's own project) counts in
    // full: grandchildren and gates run, and its path stays out of the record.
    fs.mkdirSync(path.join(CWD, 'data'), { recursive: true });
    const treeDir = fs.mkdtempSync(path.join(CWD, 'data', 'wiring-tree-'));
    const treeFile = path.join(treeDir, 'own.nexus');
    fs.writeFileSync(treeFile, '# gate: npm test\nproject: Own\n\n[node Root] runtime=claude\n[node Mid] parent=Root runtime=strata-api\n[node Deep] parent=Mid runtime=strata-api\n');
    try {
      asked.length = 0;
      const own = sent.length;
      const loopG = await call('loop:start', CWD, { objective: 'own tree', node: 'Root', runtime: 'claude', maxPasses: 1, tools: 'read', ownRuntimes: true, treeFile }, OPTS);
      await claudeTurn('PLAN');
      assert.strictEqual(asked.length, 4, 'Mid and Deep both ran');
      const gate = lastProc();
      assert.ok(spawned.at(-1).args[1].includes('test'), 'the gate command started');
      gate.emit('close', 0);
      await wiringUntil(() => lastProc() !== gate);
      await claudeTurn('SUMMARY: done\nSTATUS: success');
      assert.ok(sent.slice(own).some((e) => e.ch === 'loop:note' && e.payload.meta?.kind === 'gate' && e.payload.meta.outcome === 'pass'));
      const saved = eventsFor('loop:state').at(-1).payload;
      assert.deepStrictEqual([saved.id, saved.status], [loopG.run.id, 'cap-reached']);
      assert.ok(!JSON.stringify(saved).includes('own.nexus'));
    } finally { fs.rmSync(treeDir, { recursive: true, force: true }); }

    // Stop ends a tool-using session and the loop with it; nothing else starts.
    const loopF = await call('loop:start', CWD, { objective: 'stop probe', node: 'Root', runtime: 'claude', maxPasses: 3, tools: 'write' }, OPTS);
    const solo = lastProc();
    assert.ok(spawned.at(-1).args[1].includes('auto'), 'a node without sub-agents does the work itself');
    const countF = spawned.length;
    await call('loop:stop', loopF.run.id);
    await wiringSettle();
    assert.strictEqual(solo.killCalls, 1);
    assert.strictEqual(spawned.length, countF, 'no further pass');
    assert.strictEqual(eventsFor('loop:state').at(-1).payload.status, 'stopped');

    // F. A loop that may pause: the wrap-up asks the owner, no further pass
    //    starts, and Continue gives the same run more passes with the owner's
    //    note in every prompt. This project has no package.json, so its npm gate
    //    is skipped, not failed.
    const pauseDir = fs.mkdtempSync(path.join(CWD, 'data', 'wiring-tree-'));
    const pauseTree = path.join(pauseDir, 'learn.nexus');
    fs.writeFileSync(pauseTree, '# about: Teaches.\n# files: learning/ (plan.md first)\n# gate: npm run verify\n[node Root] runtime=claude prompt="Judge the lesson."\n[node Teach] parent=Root runtime=strata-api\n');
    try {
      const loaded = await call('tree:load', pauseTree);
      assert.deepStrictEqual([loaded.info.about, loaded.info.gates, loaded.doc.header.length], ['Teaches.', ['npm run verify'], 3]);
      const library = await call('tree:library', pauseDir);
      assert.deepStrictEqual(library.map((t) => [t.file === pauseTree, t.own, t.stages]), [[true, true, ['Teach']]]);
      asked.length = 0;
      const setup = { objective: 'teach me chess', node: 'Root', nodePrompt: 'Judge the lesson.', runtime: 'claude', maxPasses: 2, tools: 'read', ownRuntimes: true, pause: true, treeFile: pauseTree };
      const loopH = await call('loop:start', pauseDir, setup, OPTS);
      await claudeTurn('PLAN: one lesson');
      assert.match(asked[0].prompt, /\[OBJECTIVE\]\nteach me chess/);
      assert.match(asked[0].prompt, /Where the results go: learning\/ \(plan\.md first\)\./);
      assert.ok(sent.some((e) => e.ch === 'loop:note' && e.payload.runId === loopH.run.id && e.payload.meta?.kind === 'gate' && e.payload.meta.outcome === 'skipped'));
      const wrap = lastProc().stdin.writes.join('');
      for (const part of ['teach me chess', 'Judge the lesson.', 'Where the results go: learning/', 'Teach (success; 1 tool call', 'SKIPPED', 'OWNER: add this line only']) assert.ok(wrap.includes(part), part);
      const countH = spawned.length;
      await claudeTurn('Fine.\nSTATE: lesson 1 taught\nDECISIONS:\nOWNER: Answer the three questions.');
      let runH = eventsFor('loop:state').at(-1).payload;
      assert.deepStrictEqual([runH.status, runH.ask, runH.passCount], ['waiting', 'Answer the three questions.', 1]);
      assert.strictEqual(spawned.length, countH, 'a paused loop starts nothing');
      await assert.rejects(() => call('loop:start', CWD, { ...setup, continueId: loopH.run.id }, OPTS), /not in this project/);
      await assert.rejects(() => call('loop:start', pauseDir, { ...setup, node: 'Teach', continueId: loopH.run.id }, OPTS), /runs on 'Root'/);
      asked.length = 0;
      const more = await call('loop:start', pauseDir, { ...setup, maxPasses: 1, continueId: loopH.run.id, note: 'e4, d5, Nf3' }, OPTS);
      assert.deepStrictEqual([more.run.id, more.run.maxPasses, more.run.status], [loopH.run.id, 2, 'running']);
      const planH = lastProc().stdin.writes.join('');
      for (const part of ['e4, d5, Nf3', 'lesson 1 taught', 'pass 2/2', 'Where the results go: learning/']) assert.ok(planH.includes(part), part);
      await claudeTurn('PLAN: grade the answers');
      assert.match(asked[0].prompt, /e4, d5, Nf3/);
      assert.match(asked[0].prompt, /pass 2 of up to 2/);
      assert.ok(!asked[0].prompt.includes('Do your own part only'), 'an agent without colleagues hears nothing of others');
      await claudeTurn('Good.\nSTATE: graded');
      runH = eventsFor('loop:state').at(-1).payload;
      assert.deepStrictEqual([runH.id, runH.status, runH.passCount, runH.passes.length, runH.state.text], [loopH.run.id, 'cap-reached', 2, 2, 'graded']);
    } finally { fs.rmSync(pauseDir, { recursive: true, force: true }); }
    await call('default-runtime:set', '');

    // G. A fresh install has no default runtime: agents on runtime=default run
    //    on the first usable one, as the window shows. A server that stops
    //    answering during the loop never moves the work to another runtime.
    // @sps test.wiringExecFile
    // @what Stand in for the --version checks: no CLI agent is installed.
    // @params {unknown[]} args - The execFile arguments; the callback comes last.
    // @sideEffects Calls the callback with an error.
    // @returns {void}
    cp.execFile = (...args) => { args.at(-1)(new Error('not installed')); };
    // @sps test.wiringModels
    // @what Stand in for an API server that has a model loaded.
    // @params none
    // @sideEffects none
    // @returns {Promise<string[]>} One model.
    const serverUp = async () => ['m'];
    openai.listModels = serverUp;
    const found = await call('runtimes:detect');
    const firstUp = Object.keys(found).find((id) => found[id].available);
    assert.ok(firstUp && found[firstUp].version === 'api');
    const freshDir = fs.mkdtempSync(path.join(CWD, 'data', 'wiring-tree-'));
    const freshTree = path.join(freshDir, 'fresh.nexus');
    fs.writeFileSync(freshTree, '[node Root] runtime=default\n[node Worker] parent=Root runtime=default\n');
    try {
      const step = openai.chatToolStep;
      // @sps test.wiringServerGone
      // @what Answer one step, after the server has stopped answering the runtime check.
      // @params {unknown[]} args - The chatToolStep arguments.
      // @sideEffects Replaces openai.listModels; runs the real runtimes:detect handler.
      // @returns {Promise<{text: string, calls: Array}>} The scripted step.
      openai.chatToolStep = async (...args) => { openai.listModels = async () => []; await call('runtimes:detect'); return step(...args); };
      const fresh = sent.length;
      const spawnedG = spawned.length;
      await call('loop:start', freshDir, { objective: 'fresh install', node: 'Root', runtime: firstUp, maxPasses: 1, tools: 'read', treeFile: freshTree }, OPTS);
      for (let i = 0; i < 100 && !sent.slice(fresh).some((e) => e.ch === 'loop:state'); i++) await wiringSettle();
      openai.chatToolStep = step;
      const ran = sent.slice(fresh).filter((e) => e.ch === 'loop:note' && e.payload.meta?.kind === 'work' && e.payload.meta.outcome);
      assert.deepStrictEqual(ran.map((e) => [e.payload.meta.node, e.payload.meta.runtime, e.payload.meta.outcome]), [
        ['Root', firstUp, 'ok'], ['Worker', firstUp, 'ok'], ['Root', firstUp, 'ok'],
      ]);
      assert.strictEqual(spawned.length, spawnedG, 'no CLI agent was started');

      // An agent that cannot start or fails says why, in the chat and in the record; the pass goes on without it.
      const setupG = { objective: 'broken server', node: 'Root', runtime: firstUp, maxPasses: 1, tools: 'read', treeFile: freshTree };
      // @sps test.wiringWhy
      // @what Run the two-agent tree once and read what its record says about each session.
      // @params none
      // @sideEffects Runs a loop.
      // @returns {Promise<Array>} Agent, outcome, and problem per session.
      const why = async () => {
        const from = sent.length;
        await call('loop:start', freshDir, setupG, OPTS);
        await wiringUntil(() => sent.slice(from).some((e) => e.ch === 'loop:state'));
        return eventsFor('loop:state').at(-1).payload.passes[0].roleRecords.map((r) => [r.node, r.outcome, r.problem]);
      };
      const idle = (await why())[1];
      assert.deepStrictEqual(idle.slice(0, 2), ['Worker', 'failed']);
      assert.match(idle[2], /^not started: .*no local runtime is ready/);
      openai.listModels = serverUp;
      await call('runtimes:detect');
      const broken = sent.length;
      // @sps test.wiringWorkerFails
      // @what Fail the sub-agent's step as a server that reports an error does.
      // @params {object} cfg - Provider config.
      // @params {Array} messages - The conversation.
      // @params {unknown[]} rest - The other chatToolStep arguments.
      // @sideEffects none
      // @returns {Promise<{text: string, calls: Array}>} The scripted step for the other sessions.
      // @throws {Error} For the sub-agent.
      openai.chatToolStep = async (cfg, messages, ...rest) => {
        if (messages[1].content.includes('[delegated by Root]')) throw new Error('the server ran out of memory');
        return step(cfg, messages, ...rest);
      };
      const record = await why();
      openai.chatToolStep = step;
      assert.deepStrictEqual(record, [['Root', 'ok', undefined], ['Worker', 'failed', 'the server ran out of memory'], ['Root', 'ok', undefined]]);
      assert.ok(sent.slice(broken).some((e) => e.ch === 'loop:note' && e.payload.meta?.node === 'Worker' && e.payload.meta.detail === 'the server ran out of memory'));

      // Strata has moved to another port: the check finds it there, the window is told, and the loop works on that port. An address the owner enters counts at once.
      fs.mkdirSync(path.join(freshDir, 'Strata'));
      fs.writeFileSync(path.join(freshDir, 'Strata', 'shell-fallback-port.json'), '{"wanted":47831,"port":59196}');
      const realHome = process.env.LOCALAPPDATA;
      process.env.LOCALAPPDATA = freshDir;
      const moved = 'http://127.0.0.1:59196/v1';
      const asked = new Set();
      // @sps test.wiringMovedStrata
      // @what Stand in for a computer on which only the moved Strata answers.
      // @params {{baseUrl: string}} cfg - Whom the app asks.
      // @sideEffects none
      // @returns {Promise<string[]>} One model at the new address, none elsewhere.
      openai.listModels = async (cfg) => (cfg.baseUrl === moved ? ['m'] : []);
      // @sps test.wiringAskedAddress
      // @what Note where a step goes, then answer it.
      // @params {{baseUrl: string}} cfg - Provider config.
      // @params {unknown[]} rest - The other chatToolStep arguments.
      // @sideEffects Mutates the asked set.
      // @returns {Promise<{text: string, calls: Array}>} The scripted step.
      openai.chatToolStep = async (cfg, ...rest) => { asked.add(cfg.baseUrl); return step(cfg, ...rest); };
      try {
        assert.strictEqual((await call('runtimes:detect'))['strata-api'].available, true);
        // @sps test.wiringStrataAddress
        // @what Read the address of Strata as the window is told.
        // @params none
        // @sideEffects none
        // @returns {Promise<string>} The address.
        const shown = async () => (await call('runtimes:effective')).find((r) => r.id === 'strata-api').baseUrl;
        assert.strictEqual(await shown(), moved);
        setupG.runtime = 'strata-api';
        assert.deepStrictEqual((await why()).map((r) => r[1]), ['ok', 'ok', 'ok']);
        assert.deepStrictEqual([...asked], [moved]);
        assert.deepStrictEqual((await call('local-models:find')).map((s) => [s.id, s.baseUrl]), [['strata-api', moved]]);
        await call('settings:set', 'strata-api', { baseUrl: 'http://192.168.1.20:47831/v1' });
        assert.strictEqual(await shown(), 'http://192.168.1.20:47831/v1');
      } finally {
        openai.chatToolStep = step;
        if (realHome === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = realHome;
        await call('settings:set', 'strata-api', { baseUrl: undefined });
      }
    } finally { fs.rmSync(freshDir, { recursive: true, force: true }); }

    // H. An open session says once that it works, however many messages wait in
    //    line, and once that it waits again. A one-shot session says neither.
    //    A message carries the chat's current options.
    const project = path.basename(CWD);
    // @sps test.wiringTurnsOf
    // @what The busy reports of one session so far.
    // @params {number} id - Session id.
    // @sideEffects none
    // @returns {boolean[]} The reports in order.
    const turnsOf = (id) => eventsFor('agent:turn').filter((e) => e.payload.id === id).map((e) => e.payload.busy);
    const openH = await call('agent:start', CWD, 'claude', '', OPTS, undefined, undefined, undefined, 'Scout');
    assert.deepStrictEqual(turnsOf(openH), [], 'a started session waits for its first message');
    const spawnedH = spawned.length;
    fire('agent:input', openH, 'first', OPTS);
    fire('agent:input', openH, 'second', OPTS);
    assert.strictEqual(spawned.length, spawnedH + 1, 'the second message waits in line');
    spawned[spawnedH].proc.emit('close', 0);
    assert.deepStrictEqual([spawned.length, turnsOf(openH)], [spawnedH + 2, [true]]);
    spawned[spawnedH + 1].proc.emit('close', 0);
    assert.deepStrictEqual(turnsOf(openH), [true, false]);
    const apiH = await call('agent:start', CWD, 'maya-api', '', OPTS);
    fire('agent:input', apiH, 'think hard', { reasoning: 'high', permission: 'auto', tokenLimit: 777 });
    await wiringUntil(() => turnsOf(apiH).length === 2);
    assert.deepStrictEqual([turnsOf(apiH), chatConfig.reasoningEffort, chatConfig.maxTokens], [[true, false], 'high', 777]);
    fire('agent:stop', apiH);
    assert.deepStrictEqual(eventsFor('agent:turn').filter((e) => [s2, d1.sessionId].includes(e.payload.id) && e.payload.busy === false), []);

    // I. The end of a session runs the owner's workflow: steps name boards and
    //    cards as people do, a step that cannot be done says why, and a
    //    connection that was asked ends its session with its answer.
    const board = await call('boards:create', project, 'Plan');
    await call('automation:setConnector', project, { id: 'local', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:9/v1', model: '', enabled: true, note: '' });
    const flow = await call('automation:createWorkflow', project, 'after', [
      'notify text={agent} is done, look at it', 'create-card board=plan title=Check the work of {agent}', 'append-note board=Plan card=check the work of scout text=by {agent}',
      'create-card board=Gone title=x', 'start-agent connection=local prompt=Greet {agent}', 'start-agent connection=local', 'start-agent connection=other prompt=Hi',
    ].join('\n'));
    await call('automation:addTrigger', project, 'session-exit', flow.id);
    const noticed = sent.length;
    fire('agent:stop', openH);
    // @sps test.wiringNotices
    // @what The notices since the session ended.
    // @params none
    // @sideEffects none
    // @returns {object[]} Their payloads.
    const notices = () => sent.slice(noticed).filter((e) => e.ch === 'automation:notify').map((e) => e.payload);
    await wiringUntil(() => notices().some((n) => n.reply));
    assert.deepStrictEqual(notices().map((n) => n.text), [
      'Scout is done, look at it', "create-card skipped: there is no board 'Gone'", "asked 'local'", 'start-agent skipped: it has no prompt',
      "start-agent skipped: connection 'other' is missing or switched off", "'local' answered",
    ]);
    assert.strictEqual(notices().at(-1).reply, 'fake api reply');
    const cards = (await call('boards:list', project)).find((b) => b.id === board.id).cards;
    assert.deepStrictEqual(cards.map((c) => [c.title, c.notes]), [['Check the work of Scout', 'by Scout']]);
    // Nothing is left open: with room for one session a new one may start.
    await call('tree-cap:set', 1);
    const lastH = await call('agent:start', CWD, 'maya-api', '', OPTS);
    fire('agent:stop', lastH);
    await call('tree-cap:set', 16);

    // J. Strata's own agent (owner 2026-12-25): found by the check, it works
    //    in chats, for tasks, and in relays. Its steps show in the chat, a
    //    risky one waits for the owner, and reviewers and a relay's
    //    sub-agents only look.
    // @sps test.wiringStrataModels
    // @what Stand in for a computer on which only Strata answers, at its usual address.
    // @params {{baseUrl: string}} cfg - Whom the app asks.
    // @sideEffects none
    // @returns {Promise<string[]>} One model at that address, none elsewhere.
    openai.listModels = async (cfg) => (cfg.baseUrl === 'http://127.0.0.1:47831/v1' ? ['m'] : []);
    const strata = fakeStrata();
    await call('runtimes:detect');
    assert.deepStrictEqual((await call('runtimes:effective')).find((r) => r.id === 'strata-api').agentTools, ['shell', 'files', 'search', 'fetch']);
    const chatJ = await call('agent:start', CWD, 'strata-api', '', OPTS, 'House rules.', undefined, undefined, 'Root');
    const fromJ = sent.length;
    // @sps test.wiringNewEvents
    // @what The payloads of one channel since the chat with Strata was opened.
    // @params {string} ch - Channel name.
    // @sideEffects none
    // @returns {object[]} The payloads in order.
    const news = (ch) => sent.slice(fromJ).filter((e) => e.ch === ch).map((e) => e.payload);
    let allowed = null;
    strata.plays.push(async ({ say, tool, wait, done }) => {
      tool('w', 'web_search', 'done', { queries: ['table'] });
      tool('p', 'pwsh', 'proposed', { command: 'git push' });
      allowed = (await wait('p')).decision;
      tool('p', 'pwsh', 'done', { command: 'git push' });
      say('Arsenal leads.');
      done();
    });
    strata.plays.push(async ({ say, done }) => { say('From the web: 37 points.'); done(); });
    strata.plays.push(async ({ say, done }) => { say('Thanks.'); done(); });
    const nodesJ = [{ name: 'Root', runtime: 'strata-api', prompt: '' }, { name: 'Scout', parent: 'Root', runtime: 'strata-api', prompt: 'Look it up.' }];
    assert.deepStrictEqual(await call('relay:send', chatJ, 'Who leads?', { nodes: nodesJ }), { ok: true, relayed: true });
    await wiringUntil(() => news('agent:ask').length === 1);
    const question = news('agent:ask')[0];
    assert.deepStrictEqual([question.id, question.detail, question.options], [chatJ, 'git push', ['Allow', 'Do not allow']]);
    assert.strictEqual(allowed, null, 'it waits for the owner');
    fire('agent:answer', question.ask, 'Allow');
    await wiringUntil(() => news('relay:done').length === 1);
    assert.strictEqual(allowed, 'approve');
    assert.deepStrictEqual(news('relay:note').filter((n) => n.meta?.kind === 'tool' && n.sessionId === chatJ).map((n) => [n.meta.tool, n.meta.outcome]),
      [['web search', 'ok'], ['command', undefined], ['command', 'ok']]);
    const [toRoot, toScout, back] = strata.of('/stream');
    assert.deepStrictEqual([toRoot.mode, toScout.mode, back.sessionId], ['manual', 'plan', toRoot.sessionId]);
    assert.match(toScout.message, /Arsenal leads\.[\s\S]*You can read the files/);
    assert.match(back.message, /From the web: 37 points\./, 'the report of the sub-agent comes back');
    // A review only looks; a stop reaches Strata and closes what was still asked.
    strata.plays.push(async ({ frame, wait }) => { frame({ type: 'agent-question', callId: 'q', questions: [{ id: 'q1', question: 'Go on?', options: [] }] }); await wait('stop'); });
    const review = await call('agent:delegate', CWD, 'Root', 'Checker', 'strata-api', 'review', 'check it', OPTS);
    await wiringUntil(() => news('agent:ask').length === 2);
    assert.strictEqual(strata.of('/stream').at(-1).mode, 'plan');
    fire('agent:stop', review.sessionId);
    fire('agent:stop', chatJ);
    await wiringUntil(() => strata.of('/forget').some((b) => b.chatId === toRoot.sessionId));
    assert.deepStrictEqual(strata.of('/stop').map((b) => b.sessionId), [strata.of('/stream').at(-1).sessionId, toRoot.sessionId]);
  } finally {
    // Safety net for a failed run: stop every session this suite started so
    // no 30-minute session-timeout timer keeps the test process alive.
    // Stopping a finished session is a no-op (releaseBindings removed it).
    const sids = eventsFor('loop:pass').map((e) => e.payload.sessionId);
    sids.push(s1, s2, s3, d1.sessionId, d2.sessionId);
    for (const sid of sids) { try { fire('agent:stop', sid); } catch { /* already gone */ } }
    cp.spawn = realSpawn;
    openai.chatCompletion = realChat;
    openai.chatCompletionStream = realStreamChat;
    openai.chatToolStep = realToolStep;
    openai.modelContext = realContext;
    openai.listModels = realModels;
    cp.execFile = realExecFile;
    // Sessions that end after this point still save their usage, so the throwaway stores go when the process does.
    process.on('exit', () => { flushAllStores(); cleanupSmokeData(); });
  }
});