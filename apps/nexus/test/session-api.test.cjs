'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

// G14 session-quality suite: fake API clients, no real requests. The stubs
// are installed before session.js loads (it resolves them at call time).
const openai = require('../dist/core/openai-client.js');
const realStream = openai.chatCompletionStream;
const realSingle = openai.chatCompletion;

const API_CFG = { id: 'strata-api', exe: '', api: true, baseUrl: 'http://127.0.0.1:1/v1' };

/**
 * @sps test.sessionApiSuite
 * @what Verify API turn quality: streaming deltas reach the output, real token
 *       counts reach the usage reporter, a failed turn rolls its user message
 *       out of history, and the history stays capped.
 * @sideEffects Temporarily patches the OpenAI client's stream/completion exports.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('session: API turn quality (stream, rollback, cap)', async () => {
  let lastMsgs = null;
  let mode = 'stream';
  // @sps test.streamStub
  // @what Fake streaming completion: records the request messages, emits two
  //       deltas plus usage, and returns the joined reply (or '' by mode).
  // @params {object} cfg - Provider config (unused).
  // @params {Array} msgs - Request messages (recorded).
  // @params {(text: string) => void} onDelta - Delta sink.
  // @params {unknown} transport - Streaming transport (unused).
  // @params {?function} onUsage - Usage sink (called when set).
  // @sideEffects Records lastMsgs; calls onDelta/onUsage.
  // @returns {Promise<string>} The full reply.
  openai.chatCompletionStream = async (cfg, msgs, onDelta, transport, onUsage) => {
    lastMsgs = msgs;
    if (mode === 'stream') {
      onDelta('part1');
      onDelta('part2');
      if (onUsage) onUsage({ prompt: 1, completion: 2, total: 3 });
      return 'part1part2';
    }
    return '';
  };
  // @sps test.singleStub
  // @what Fake non-streaming completion: records the request messages.
  // @params {object} cfg - Provider config (unused).
  // @params {Array} msgs - Request messages (recorded).
  // @params {unknown} transport - Transport (unused).
  // @params {?function} onUsage - Usage sink (unused).
  // @sideEffects Records lastMsgs.
  // @returns {Promise<string>} '' in empty mode, else a canned reply.
  openai.chatCompletion = async (cfg, msgs, transport, onUsage) => {
    lastMsgs = msgs;
    return mode === 'empty' ? '' : 'single reply';
  };
  try {
    const { AgentSession, winTreeKillArgs } = require('../dist/main/session.js');
    // @sps test.noopSink
    // @what Callback stub that discards everything.
    // @params none
    // @sideEffects none
    // @returns {void} Nothing.
    const noop = () => {};

    // 1. Streaming: deltas are reported as they arrive; the full reply lands
    //    in history once; real token counts reach the usage reporter.
    {
      const s = new AgentSession(process.cwd());
      const out = [];
      let usageSeen = null;
      s.setUsageReporter((u) => { usageSeen = u; });
      s.start(API_CFG, '', (stream, text) => out.push(text), noop);
      s.send('hello');
      await new Promise((r) => setTimeout(r, 20));
      // The session-start banner precedes the streamed deltas.
      assert.deepStrictEqual(out.slice(-3), ['part1', 'part2', '\n']);
      assert.ok(out[0].includes('API session'));
      assert.deepStrictEqual(usageSeen, { prompt: 1, completion: 2, total: 3 });
      s.stop();
    }

    // 2. Failed turn: the user message is rolled back out of history, so the
    //    next request never carries two user turns in a row.
    {
      mode = 'empty';
      const s = new AgentSession(process.cwd());
      const out = [];
      s.start(API_CFG, '', (stream, text) => out.push(text), noop);
      s.send('doomed turn');
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(out.some((t) => t.includes('empty or failed API response')), 'failure must be reported');
      s.send('second turn');
      await new Promise((r) => setTimeout(r, 20));
      const userMsgs = (lastMsgs || []).filter((m) => m.role === 'user');
      assert.strictEqual(userMsgs.length, 1, 'failed turn must be rolled back');
      assert.strictEqual(userMsgs[0].content, 'second turn');
      s.stop();
    }

    // 3. History cap: a long conversation stays bounded (G14: unbounded
    //    history eventually exceeds the context window).
    {
      mode = 'stream';
      const s = new AgentSession(process.cwd());
      s.start(API_CFG, '', noop, noop);
      for (let i = 0; i < 25; i++) {
        s.send('turn ' + i);
        await new Promise((r) => setTimeout(r, 5));
      }
      const conversationMsgs = (lastMsgs || []).filter((m) => m.role !== 'system');
      assert.ok(conversationMsgs.length <= 40, 'history must stay within the cap, got ' + conversationMsgs.length);
      assert.ok(conversationMsgs.length > 0);
      s.stop();
    }

    // 4. G15: the Windows tree-kill argument builder.
    assert.deepStrictEqual(winTreeKillArgs(4321), ['/T', '/F', '/PID', '4321']);
  } finally {
    openai.chatCompletionStream = realStream;
    openai.chatCompletion = realSingle;
  }
});