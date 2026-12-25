'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const { EventEmitter } = require('events');

// G5 exit-contract suite: fake spawn + fake API client, no real processes or
// network. The patches are installed before session.js loads and restored
// afterwards so no other suite is affected.
const realSpawn = cp.spawn;
const openai = require('../dist/core/openai-client.js');
const realChat = openai.chatCompletion;
const realStreamChat = openai.chatCompletionStream;

/**
 * @sps test.fakeSpawnProc
 * @what Build a fake child process recording stdin writes and emitting close.
 * @params none
 * @sideEffects none
 * @returns {EventEmitter} Fake ChildProcess-shaped object.
 */
function fakeSpawnProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { writes: [], ended: false, write(s) { this.writes.push(s); }, end() { this.ended = true; }, on() { return this; } };
  proc.killCalls = 0;
  // @sps test.fakeKill
  // @what Fake kill: counts the call and emits the close event with null.
  // @params none
  // @sideEffects Emits 'close' on the fake process.
  // @returns {boolean} True, as Node's kill does.
  proc.kill = () => { proc.killCalls += 1; proc.emit('close', null); return true; };
  return proc;
}

const CLI_CFG = { id: 'codex', exe: 'codex' };
const API_CFG = { id: 'strata-api', exe: '', api: true, baseUrl: 'http://127.0.0.1:1/v1' };

/**
 * @sps test.sessionExitSuite
 * @what Verify the one-shot exit contract: CLI stdin closes, API turns fire the
 *       exit callback once, interactive sessions stay open, and stop() cannot
 *       double-fire.
 * @sideEffects Temporarily patches child_process.spawn and the openai client's chatCompletion.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('session: one-shot exit contract', async () => {
  const spawned = [];
  // @sps test.spawnRecorder
  // @what Replace child_process.spawn with a recorder returning fake processes.
  // @params {unknown[]} args - Spawn arguments (recorded, never executed).
  // @sideEffects Appends the fake process to spawned.
  // @returns {EventEmitter} The fake process.
  cp.spawn = (...args) => { const p = fakeSpawnProc(); spawned.push({ args, proc: p }); return p; };
  let chatCalls = 0;
  // @sps test.chatReplyStub
  // @what Fake API reply function (reassigned per scenario).
  // @params none
  // @sideEffects none
  // @returns {Promise<string>} The canned reply.
  let chatReply = async () => 'api reply';
  // @sps test.chatCompletionStub
  // @what Replace the OpenAI client with a counting delegator to chatReply.
  // @params {unknown[]} args - chatCompletion arguments.
  // @sideEffects Increments chatCalls.
  // @returns {Promise<string>} Whatever chatReply resolves.
  openai.chatCompletion = (...args) => { chatCalls += 1; return chatReply(...args); };
  // apiTurn streams first (G14): stub the stream path too so the suite never
  // touches the network. A throwing chatReply rejects here as well.
  // @sps test.streamReplyStub
  // @what Fake streaming completion delegating to the scripted chatReply.
  // @params {object} cfg - Provider config (unused).
  // @params {Array} msgs - Request messages (unused).
  // @params {(text: string) => void} onDelta - Delta sink.
  // @sideEffects Increments chatCalls; emits the reply as one delta.
  // @returns {Promise<string>} The scripted reply (may reject).
  openai.chatCompletionStream = async (cfg, msgs, onDelta) => { chatCalls += 1; const r = await chatReply(); onDelta(r); return r; };
  try {
    const { AgentSession } = require('../dist/main/session.js');
    // @sps test.noopOutput
    // @what Output callback that discards everything.
    // @params none
    // @sideEffects none
    // @returns {void} Nothing.
    const noop = () => {};

    // 1. CLI one-shot without a launch template: prompt goes to stdin, then
    //    stdin closes (EOF) so interactive CLIs exit instead of hanging.
    {
      const s = new AgentSession(process.cwd());
      let exitCode;
      let exits = 0;
      s.start(CLI_CFG, 'do the task', noop, (code) => { exits += 1; exitCode = code; }, undefined, true);
      const { proc } = spawned[spawned.length - 1];
      assert.deepStrictEqual(proc.stdin.writes, ['do the task\n']);
      assert.strictEqual(proc.stdin.ended, true);
      proc.emit('close', 0);
      assert.strictEqual(exits, 1);
      assert.strictEqual(exitCode, 0);
      // A second close must not double-fire the callback.
      proc.emit('close', 0);
      assert.strictEqual(exits, 1);
    }

    // 2. CLI one-shot with a {prompt} launch template: the prompt rides in the
    //    args, stdin carries nothing and is closed; close drives the callback.
    {
      const s = new AgentSession(process.cwd());
      let exitCode;
      s.start({ id: 'claude', exe: 'claude', launchArgs: ['-p', '{prompt}'] }, 'task text', noop, (code) => { exitCode = code; }, undefined, true);
      const { args, proc } = spawned[spawned.length - 1];
      assert.ok(args[1].includes('-p'), 'template arg present');
      assert.ok(args[1].includes('task text'), 'prompt substituted into the template');
      assert.strictEqual(proc.stdin.writes.length, 0);
      // stdin is always closed so a CLI never waits for more input.
      assert.strictEqual(proc.stdin.ended, true);
      proc.emit('close', 3);
      assert.strictEqual(exitCode, 3);
    }

    // 3. API one-shot: the reply fires onExit(0) exactly once.
    {
      const s = new AgentSession(process.cwd());
      const outputs = [];
      let exitCode;
      let exits = 0;
      s.start(API_CFG, 'hello', (stream, text) => outputs.push(text), (code) => { exits += 1; exitCode = code; }, undefined, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(exits, 1);
      assert.strictEqual(exitCode, 0);
      assert.ok(outputs.join('').includes('api reply'));
      // The session closed itself: stop() is a no-op and cannot double-fire.
      assert.strictEqual(s.stop(), false);
      assert.strictEqual(exits, 1);
    }

    // 4. API one-shot error path: onExit(1), no reply invented.
    {
      // @sps test.chatReplyFails
      // @what Scenario stub: every API call throws (provider down).
      // @params none
      // @sideEffects none
      // @returns {Promise<never>} Always rejects.
      chatReply = async () => { throw new Error('provider down'); };
      const s = new AgentSession(process.cwd());
      let exitCode;
      let exits = 0;
      s.start(API_CFG, 'hello', noop, (code) => { exits += 1; exitCode = code; }, undefined, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(exits, 1);
      assert.strictEqual(exitCode, 1);
      // @sps test.chatReplyRestored
      // @what Scenario stub: restore the successful canned reply.
      // @params none
      // @sideEffects none
      // @returns {Promise<string>} The canned reply.
      chatReply = async () => 'api reply';
    }

    // 5. API one-shot with an empty prompt ends immediately (no traffic).
    {
      const before = chatCalls;
      const s = new AgentSession(process.cwd());
      let exitCode;
      s.start(API_CFG, '   ', noop, (code) => { exitCode = code; }, undefined, true);
      assert.strictEqual(exitCode, 0);
      assert.strictEqual(chatCalls, before);
    }

    // 6. Interactive API session (no one-shot): the reply does NOT end it, and
    //    stop() fires the exit callback exactly once.
    {
      const s = new AgentSession(process.cwd());
      let exits = 0;
      s.start(API_CFG, 'hello', noop, () => { exits += 1; });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(exits, 0, 'interactive session must stay open after its reply');
      assert.strictEqual(s.stop(), true);
      assert.strictEqual(exits, 1);
      assert.strictEqual(s.stop(), false);
      assert.strictEqual(exits, 1);
    }

    // 7. Starting twice throws.
    {
      const s = new AgentSession(process.cwd());
      s.start(API_CFG, '', noop);
      assert.throws(() => s.start(API_CFG, '', noop), /already running/);
    }

    // 8. Owner directive (2026-12-09): no persistent CLI. An interactive CLI
    //    session spawns nothing at start; each Send runs one headless turn;
    //    the turn's close ends the turn (not the session); Sends while busy
    //    queue; stop() ends the session exactly once.
    {
      const before = spawned.length;
      const s = new AgentSession(process.cwd());
      let exits = 0;
      s.start(CLI_CFG, '', noop, () => { exits += 1; });
      assert.strictEqual(spawned.length, before, 'start must not spawn a CLI child');
      s.send('first turn');
      assert.strictEqual(spawned.length, before + 1, 'first Send spawns one headless turn');
      s.send('queued turn');
      assert.strictEqual(spawned.length, before + 1, 'Send while busy queues, never spawns a second child');
      const { proc } = spawned[spawned.length - 1];
      proc.emit('close', 0);
      assert.strictEqual(exits, 0, 'turn close must not end the session');
      assert.strictEqual(spawned.length, before + 2, 'queued turn spawns next');
      spawned[spawned.length - 1].proc.emit('close', 0);
      assert.strictEqual(exits, 0, 'session stays open between turns');
      assert.strictEqual(s.stop(), true);
      assert.strictEqual(exits, 1);
      assert.strictEqual(s.stop(), false);
      assert.strictEqual(exits, 1);
    }
  } finally {
    cp.spawn = realSpawn;
    openai.chatCompletion = realChat;
    openai.chatCompletionStream = realStreamChat;
  }
});
/**
 * @sps test.sessionFreshTurnSuite
 * @what Verify every headless Claude Code Send is a new conversation (no
 *       --session-id / --resume / --continue unless the owner explicitly
 *       resumed), the prompt goes on stdin for a template without {prompt},
 *       a late event from an older turn cannot clobber the current turn, a
 *       synchronous spawn failure frees the turn slot, and stop() fires the
 *       callbacks of dropped queued relay turns.
 * @sideEffects Temporarily patches child_process.spawn.
 * @returns {void}
 */
test('session: fresh Claude conversation per Send, stdin prompt, stale events', () => {
  const spawned = [];
  let throwNext = false;
  // @sps test.sessionFreshTurnSuite.spawn
  // @what Fake spawn: records the call, or throws once when throwNext is set.
  // @params {unknown[]} args - Spawn arguments.
  // @sideEffects Appends to spawned; may throw.
  // @returns {EventEmitter} The fake process.
  cp.spawn = (...args) => {
    if (throwNext) { throwNext = false; throw new Error('spawn EINVAL'); }
    const p = fakeSpawnProc(); spawned.push({ args, proc: p }); return p;
  };
  try {
    const { AgentSession } = require('../dist/main/session.js');
    const CLAUDE = { id: 'claude', exe: 'claude', launchArgs: ['-p'] };
    // @sps test.sessionFreshTurnSuite.noop
    // @what Discard session output.
    // @params none
    // @sideEffects none
    const noop = () => {};
    const s = new AgentSession(process.cwd());
    assert.strictEqual(s.start(CLAUDE, '', noop), true);
    assert.strictEqual(spawned.length, 0, 'an interactive start spawns nothing');

    // Turn 1: just `-p`, prompt on stdin, stdin closed.
    s.send('remember PELICAN');
    let { args, proc } = spawned[0];
    assert.deepStrictEqual(args[1], ['-p'], 'a fresh conversation: no session/resume flags');
    assert.deepStrictEqual(proc.stdin.writes, ['remember PELICAN\n']);
    assert.strictEqual(proc.stdin.ended, true);
    proc.emit('close', 0);

    // Turn 2: again a new conversation carrying only its own prompt.
    s.send('what word?');
    ({ args, proc } = spawned[1]);
    assert.deepStrictEqual(args[1], ['-p'], 'no earlier context is carried');
    assert.deepStrictEqual(proc.stdin.writes, ['what word?\n']);
    // A Send while busy queues; an error followed by close from the same
    // child settles the turn once and starts exactly one queued turn.
    s.send('third');
    proc.emit('error', new Error('boom'));
    assert.strictEqual(spawned.length, 3, 'queued turn started after the failure');
    proc.emit('close', 1); // late close of the failed child
    const third = spawned[2].proc;
    // The late close must not have freed the slot: a new Send queues.
    s.send('fourth');
    assert.strictEqual(spawned.length, 3, 'late close of an old turn did not free the current slot');
    third.emit('close', 0);
    assert.strictEqual(spawned.length, 4);
    spawned[3].proc.emit('close', 0);

    // A synchronous spawn failure frees the slot instead of wedging the chat.
    throwNext = true;
    s.send('five');
    s.send('six');
    assert.strictEqual(spawned.length, 5, 'next Send runs after a spawn throw');
    spawned[4].proc.emit('close', 0);

    // stop(): queued relay turns that never ran get their callback.
    s.send('busy');
    const ends = [];
    assert.strictEqual(s.sendTurn('queued relay turn', (code, out) => ends.push([code, out])), true);
    s.stop();
    assert.deepStrictEqual(ends, [[-1, '']]);

    // Explicit owner resume (agent:resume) is the only way to continue; other runtimes keep their templates.
    const s3 = new AgentSession(process.cwd());
    s3.start(CLAUDE, '', noop, undefined, ['--continue']);
    s3.send('x');
    assert.deepStrictEqual(spawned[spawned.length - 1].args[1], ['--continue', '-p']);
    s3.stop();
    const s4 = new AgentSession(process.cwd());
    s4.start({ id: 'other-cli', exe: 'nexus-test-no-such-cli', launchArgs: ['exec', '{prompt}'] }, '', noop);
    s4.send('y');
    assert.deepStrictEqual(spawned[spawned.length - 1].args[1], ['exec', 'y']);
    s4.stop();
  } finally {
    cp.spawn = realSpawn;
  }
});
