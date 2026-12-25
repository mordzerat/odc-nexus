'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');
const openai = require('../dist/core/openai-client.js');
const { startToolTurn, trimHistory, API_TOOL_STEPS } = require('../dist/main/tool-turns.js');

const CWD = path.join(__dirname, '..');

/**
 * @sps test.toolTurnsProc
 * @what Build a fake child process whose stdin writes are recorded; an optional handler answers each written line.
 * @params {(line: string, proc: EventEmitter) => void} [onLine] - Called per complete stdin line.
 * @sideEffects none
 * @returns {EventEmitter} Fake ChildProcess-shaped object.
 */
function fakeProc(onLine) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.input = '';
  proc.killed = 0;
  proc.exitCode = null;
  proc.stdin = {
    ended: false,
    // @sps test.toolTurnsProc.on
    // @what Accept an event listener on the fake stdin and ignore it.
    // @params none
    // @sideEffects none
    // @returns {object} The fake stdin.
    on() { return this; },
    // @sps test.toolTurnsProc.write
    // @what Record text written to stdin and hand each complete line to the handler.
    // @params {string} s - The text.
    // @sideEffects Appends to proc.input; calls onLine.
    // @returns {boolean} Always true, as when Node's buffer has room.
    write(s) { proc.input += s; if (onLine) for (const l of s.split('\n').filter(Boolean)) onLine(l, proc); return true; },
    // @sps test.toolTurnsProc.end
    // @what Record the last text and mark stdin as ended.
    // @params {string} [s] - The last text.
    // @sideEffects Sets ended; may append to proc.input.
    // @returns {void}
    end(s) { if (s) this.write(s); this.ended = true; },
  };
  // @sps test.toolTurnsProc.kill
  // @what Count a kill; the test itself decides when the process closes.
  // @params none
  // @sideEffects Increments proc.killed.
  // @returns {boolean} Always true.
  proc.kill = () => { proc.killed += 1; return true; };
  return proc;
}

/**
 * @sps test.toolTurnsRequest
 * @what Build a turn request that records everything reported back.
 * @params {object} over - Fields to override.
 * @sideEffects none
 * @returns {object} The request, with its record under `seen`.
 */
function request(over) {
  const seen = { tools: [], texts: [], notes: [], usage: [] };
  return {
    cfg: { id: 'x', exe: 'nexus-test-no-such-cli' }, driver: 'claude', cwd: CWD, prompt: 'do it', context: '', access: 'write', title: 'ODC loop: t', seen,
    // @sps test.toolTurnsRequest.onTool
    // @what Record one tool event (its siblings on the same line record text, notes, and usage).
    // @params {object} e - The tool event.
    // @sideEffects Appends to seen.tools.
    // @returns {number} The new length.
    onTool: (e) => seen.tools.push([e.tool, e.detail, e.state]), onText: (t) => seen.texts.push(t), onNote: (n) => seen.notes.push(n), onUsage: (u) => seen.usage.push(u.total), ...over,
  };
}

/**
 * @sps test.toolTurnsWithSpawn
 * @what Run a test body with child_process.spawn replaced by one fake process.
 * @params {EventEmitter} proc - The fake process.
 * @params {(calls: Array) => Promise<void>} body - The test body; receives the recorded spawn calls.
 * @sideEffects Patches child_process.spawn while the body runs.
 * @returns {Promise<void>} Resolves when the body has finished.
 */
async function withSpawn(proc, body) {
  const real = cp.spawn;
  const calls = [];
  // @sps test.toolTurnsWithSpawn.spawn
  // @what Record the call and return the fake process.
  // @params {unknown[]} a - Spawn arguments (recorded, never executed).
  // @sideEffects Appends to calls.
  // @returns {EventEmitter} The fake process.
  cp.spawn = (...a) => { calls.push(a); return proc; };
  try { await body(calls); } finally { cp.spawn = real; }
}

/**
 * @sps test.toolTurnsClaudeSuite
 * @what Verify the Claude Code driver: prompt on stdin, no shell, scoped environment, report and usage back, honest failure, and Stop.
 * @sideEffects Patches child_process.spawn during the test.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('tool-turns: Claude Code', async () => {
  const ok = fakeProc();
  await withSpawn(ok, async (calls) => {
    const req = request({ context: 'CONTEXT' });
    const turn = startToolTurn(req);
    assert.deepStrictEqual(calls[0][1].slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
    assert.strictEqual(calls[0][2].shell, false);
    assert.strictEqual(Object.keys(calls[0][2].env).some((k) => /KEY|TOKEN/i.test(k)), false);
    assert.strictEqual(ok.input, 'CONTEXT\n\ndo it\n');
    assert.ok(!calls[0][1].some((a) => a.includes('do it')), 'the prompt is not a command-line argument');
    ok.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'report', usage: { input_tokens: 1, output_tokens: 2 } }));
    ok.emit('close', 0);
    assert.deepStrictEqual(await turn.done, { code: 0, text: 'report' });
    assert.deepStrictEqual(req.seen.usage, [3]);
  });

  const broken = fakeProc();
  await withSpawn(broken, async () => {
    const req = request({});
    const turn = startToolTurn(req);
    broken.stderr.emit('data', 'not logged in');
    broken.emit('close', 0);
    assert.strictEqual((await turn.done).code, 1, 'no result means failed, whatever the exit code');
    assert.match(req.seen.notes[0], /without a result .*not logged in/);
  });

  const stopped = fakeProc();
  await withSpawn(stopped, async () => {
    const req = request({});
    const turn = startToolTurn(req);
    turn.stop();
    stopped.emit('close', 1);
    assert.deepStrictEqual(await turn.done, { code: null, text: '' });
    assert.strictEqual(stopped.killed, 1);
    assert.deepStrictEqual(req.seen.notes, [], 'a stop is not reported as an error');
  });
});

/**
 * @sps test.toolTurnsCodexSuite
 * @what Verify the Codex driver against a scripted app-server: a named thread in the workspace sandbox, approvals declined, the final answer as the report, and failures explained.
 * @sideEffects Patches child_process.spawn during the test.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('tool-turns: Codex app-server', async () => {
  // @sps test.toolTurnsCodexScript
  // @what Build a fake app-server that answers the handshake and leaves the turn itself to the test.
  // @params {(send: Function, proc: EventEmitter) => void} finish - Called when the turn starts.
  // @sideEffects none
  // @returns {{proc: EventEmitter, got: object[]}} The fake process and the messages it received.
  const script = (finish) => {
    const got = [];
    // @sps test.toolTurnsCodexOut
    // @what Send one app-server message to the driver.
    // @params {EventEmitter} proc - The fake process.
    // @params {object} m - The message.
    // @sideEffects Emits data on the fake stdout.
    // @returns {boolean} Whether anything listened.
    const out = (proc, m) => proc.stdout.emit('data', JSON.stringify(m) + '\n');
    const proc = fakeProc((line, p) => {
      const m = JSON.parse(line);
      got.push(m);
      if (m.method === 'initialize') out(p, { id: m.id, result: {} });
      if (m.method === 'thread/start') out(p, { id: m.id, result: { thread: { id: 'th1' } } });
      if (m.method === 'thread/name/set') out(p, { id: m.id, error: { message: 'unknown method' } });
      if (m.method === 'turn/start') { out(p, { id: m.id, result: {} }); finish((x) => out(p, x), p); }
    });
    return { proc, got };
  };

  const good = script((send) => {
    send({ id: 77, method: 'item/commandExecution/requestApproval', params: { threadId: 'th1' } });
    send({ method: 'item/started', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'npm test' } } });
    send({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'npm test', exitCode: 0, status: 'completed' } } });
    send({ method: 'item/completed', params: { threadId: 'other', item: { type: 'agentMessage', text: 'a sub-agent', phase: 'final_answer' } } });
    send({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', text: 'the report', phase: 'final_answer' } } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', tokenUsage: { total: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } });
    send({ method: 'turn/completed', params: { threadId: 'other', turn: { status: 'failed' } } });
    send({ method: 'turn/completed', params: { threadId: 'th1', turn: { status: 'completed' } } });
  });
  await withSpawn(good.proc, async (calls) => {
    const req = request({ driver: 'codex', cfg: { id: 'codex', exe: 'nexus-test-no-such-cli', model: 'm1' } });
    assert.deepStrictEqual(await startToolTurn(req).done, { code: 0, text: 'the report' });
    assert.deepStrictEqual(calls[0][1], ['app-server']);
    const start = good.got.find((m) => m.method === 'thread/start').params;
    assert.deepStrictEqual(start, { cwd: CWD, approvalPolicy: 'never', sandbox: 'workspace-write', model: 'm1' });
    assert.strictEqual(good.got.find((m) => m.method === 'thread/name/set').params.name, 'ODC loop: t');
    assert.deepStrictEqual(good.got.find((m) => m.id === 77).result, { decision: 'decline' });
    assert.deepStrictEqual(req.seen.tools, [['command', 'npm test', 'running'], ['command', 'npm test', 'ok']]);
    assert.deepStrictEqual(req.seen.texts, ['the report']);
    assert.deepStrictEqual(req.seen.usage, [15]);
    assert.strictEqual(good.proc.stdin.ended, true, 'Codex is asked to exit');
  });

  const failing = script((send) => { send({ method: 'turn/completed', params: { threadId: 'th1', turn: { status: 'failed', error: { message: 'usage limit reached' } } } }); });
  await withSpawn(failing.proc, async () => {
    const req = request({ driver: 'codex', access: 'read' });
    assert.strictEqual((await startToolTurn(req).done).code, 1);
    assert.match(req.seen.notes[0], /usage limit reached/);
    assert.strictEqual(failing.got.find((m) => m.method === 'thread/start').params.sandbox, 'read-only');
  });

  const dying = script((_send, p) => { p.stderr.emit('data', 'boom'); p.emit('close', 2); });
  await withSpawn(dying.proc, async () => {
    const req = request({ driver: 'codex' });
    assert.strictEqual((await startToolTurn(req).done).code, 1);
    assert.match(req.seen.notes[0], /exit code 2\): boom/);
  });
});

/**
 * @sps test.toolTurnsApiSuite
 * @what Verify the API driver with a scripted model: ODC runs the tools and
 *       returns safe results, a repeated call and an empty reply are handled,
 *       the step limit ends in a report, and Stop aborts the request.
 * @sideEffects Patches the API client during the test; reads package.json.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('tool-turns: API model with tools ODC runs', async () => {
  const real = { step: openai.chatToolStep, context: openai.modelContext };
  // @sps test.toolTurnsCall
  // @what Build one tool call as a model returns it.
  // @params {string} id - Call id.
  // @params {string} name - Tool name.
  // @params {object | string} args - Arguments; text is used as it is.
  // @sideEffects none
  // @returns {object} The call.
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
  const cfg = { id: 'strata-api', exe: '', api: true, provider: 'openai', baseUrl: 'http://127.0.0.1:1/v1' };
  // @sps test.toolTurnsScript
  // @what Replace the client with a scripted model; every request is recorded as it was at that moment.
  // @params {Array} steps - One entry per request: a step result or a function of the request.
  // @sideEffects Patches the API client.
  // @returns {Array} The recorded requests.
  const model = (steps) => {
    const asked = [];
    // @sps test.toolTurnsScript.context
    // @what Stand in for the context-size lookup.
    // @params none
    // @sideEffects none
    // @returns {Promise<number>} Always 32768.
    openai.modelContext = async () => 32768;
    // @sps test.toolTurnsScript.step
    // @what Answer one request with the next scripted step; the last step repeats.
    // @params {object} c - Provider config (unused).
    // @params {object[]} messages - The conversation, recorded as a copy.
    // @params {object[]} tools - Offered tools, recorded by name.
    // @params {(text: string) => void} onDelta - Text sink.
    // @params {object} opts - Request options, including the abort signal.
    // @sideEffects Appends to asked; calls onDelta.
    // @returns {Promise<{text: string, calls: object[]}>} The scripted step.
    openai.chatToolStep = async (c, messages, tools, onDelta, opts) => {
      asked.push({ messages: structuredClone(messages), tools: tools.map((t) => t.function.name), signal: opts.signal });
      const s = steps[Math.min(asked.length, steps.length) - 1];
      const r = typeof s === 'function' ? await s(opts) : s;
      if (r.text) onDelta(r.text);
      return { text: r.text ?? '', calls: r.calls ?? [] };
    };
    return asked;
  };
  try {
    let asked = model([
      { text: 'Reading.', calls: [call('a', 'read_file', { path: 'package.json' }), call('b', 'read_file', '{"path": "pack')] },
      { calls: [call('c', 'read_file', { path: '../../LICENSE-not-here' })] },
      {},
      { text: 'the report' },
    ]);
    let req = request({ driver: 'api', cfg, access: 'read', context: 'CONTEXT' });
    assert.deepStrictEqual(await startToolTurn(req).done, { code: 0, text: 'the report' });
    assert.deepStrictEqual(asked[0].tools, ['list_files', 'read_file', 'search_text']);
    assert.match(asked[0].messages[0].content, /CONTEXT$/);
    const second = asked[1].messages;
    assert.deepStrictEqual(second.slice(2).map((m) => m.role), ['assistant', 'tool', 'tool']);
    assert.match(second[3].content, /^package\.json, lines 1-/);
    assert.match(second[4].content, /not valid JSON/);
    assert.strictEqual(second[2].tool_calls[1].function.arguments, '{}', 'unreadable arguments are not sent back');
    assert.match(asked[2].messages.at(-1).content, /not done: .*outside the workspace/);
    assert.match(asked[3].messages.at(-1).content, /^Continue:/, 'an empty reply gets one more chance');
    assert.deepStrictEqual(req.seen.tools.map((t) => t[2]), ['running', 'ok', 'running', 'failed', 'running', 'denied']);

    // The same call over and over is refused; the step limit ends in a report.
    asked = model([(o) => (asked.length > API_TOOL_STEPS - 1 ? { text: 'out of steps' } : { calls: [call('x', 'list_files', {})] })]);
    req = request({ driver: 'api', cfg });
    assert.deepStrictEqual(await startToolTurn(req).done, { code: 0, text: 'out of steps' });
    assert.strictEqual(asked.length, API_TOOL_STEPS);
    assert.deepStrictEqual(asked.at(-1).tools, [], 'no tools are offered for the final report');
    assert.strictEqual(req.seen.tools.filter((t) => t[2] === 'ok').length, 3);

    // A failure carries its reason.
    model([() => { throw new Error('no answer from 127.0.0.1:1'); }]);
    req = request({ driver: 'api', cfg });
    assert.strictEqual((await startToolTurn(req).done).code, 1);
    assert.deepStrictEqual(req.seen.notes, ['no answer from 127.0.0.1:1']);

    // Stop aborts the request that is under way.
    let aborted = false;
    asked = model([(o) => new Promise((_r, reject) => o.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }))]);
    req = request({ driver: 'api', cfg });
    const turn = startToolTurn(req);
    await new Promise((r) => setTimeout(r, 20));
    turn.stop();
    assert.deepStrictEqual(await turn.done, { code: null, text: '' });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(aborted, true);
    assert.deepStrictEqual(req.seen.notes, []);
  } finally {
    openai.chatToolStep = real.step;
    openai.modelContext = real.context;
  }
});

/**
 * @sps test.toolTurnsTrimSuite
 * @what Verify that only old tool results are dropped, and only when the conversation outgrows its budget.
 * @sideEffects none
 * @returns {void}
 */
test('tool-turns: old results are dropped to fit the context', () => {
  // @sps test.toolTurnsTrimTool
  // @what Build a tool result of 1000 characters.
  // @params {number} n - Digit to fill it with; also its call id.
  // @sideEffects none
  // @returns {object} The message.
  const tool = (n) => ({ role: 'tool', tool_call_id: 'c' + n, content: String(n).repeat(1000) });
  const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: 'u'.repeat(500) }, tool(1), tool(2), tool(3), tool(4), tool(5), tool(6), tool(7)];
  const before = structuredClone(msgs);
  trimHistory(msgs, 100000);
  assert.deepStrictEqual(msgs, before);
  trimHistory(msgs, 7000);
  assert.deepStrictEqual(msgs.map((m) => m.content.length === 1000), [false, false, false, false, false, true, true, true, true]);
  assert.strictEqual(msgs[1].content, before[1].content, 'the task itself is never dropped');
});
