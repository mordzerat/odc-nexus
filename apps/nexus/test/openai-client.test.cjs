'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { endpoint, listModels, chatCompletion, chatCompletionStream, extractUsage, sseLineDelta, sseLineUsage } = require('../dist/core/openai-client.js');

/**
 * @sps test.openaiClientSuite
 * @what Verify URL joining, models parsing, and chat completion via injected transport.
 * @sideEffects none
 * @returns {void}
 */
test('openai-client: endpoint, models, chat', async () => {
  assert.strictEqual(endpoint('http://127.0.0.1:47831/v1/', '/models'), 'http://127.0.0.1:47831/v1/models');

  const models = await listModels({ baseUrl: 'http://x/v1' }, async () => ({
    code: 200, body: JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }),
  }));
  assert.deepStrictEqual(models, ['m1', 'm2']);

  let seenBody = '';
  const reply = await chatCompletion(
    { baseUrl: 'http://x/v1', model: 'm1', reasoningEffort: 'high', maxTokens: 512 },
    [{ role: 'user', content: 'hello' }],
    async (_url, init) => { seenBody = init.body; return { code: 200, body: JSON.stringify({ choices: [{ message: { content: 'hi' } }] }) }; },
  );
  assert.strictEqual(reply, 'hi');
  assert.match(seenBody, /"model":"m1"/);
  assert.match(seenBody, /"role":"user"/);
  assert.match(seenBody, /"reasoning_effort":"high"/);
  assert.match(seenBody, /"max_tokens":512/);

  // Built from fragments so this test file does not itself trip the path pattern.
  const leaky = ['read ', 'C', ':\\Users\\private\\file.txt', ' now'].join('');
  const blocked = await chatCompletion(
    { baseUrl: 'http://x/v1' },
    [{ role: 'user', content: leaky }],
    async () => ({ code: 200, body: '{}' }),
  ).then(() => 'sent').catch((e) => e.message);
  assert.match(blocked, /egress blocked/);
});

/**
 * @sps test.openaiClientStreamSuite
 * @what Verify G14 API quality: SSE delta/usage parsing, streaming chat with
 *       injected StreamTransport (deltas in order, usage captured, plain-200
 *       fallback), and real token extraction from non-stream responses.
 * @sideEffects none
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('openai-client: streaming, usage, fallback', async () => {
  // Pure SSE line parsing.
  assert.strictEqual(sseLineDelta('data: {"choices":[{"delta":{"content":"Hel"}}]}'), 'Hel');
  assert.strictEqual(sseLineDelta('data: {"choices":[{"delta":{}}]}'), null);
  assert.strictEqual(sseLineDelta('data: [DONE]'), null);
  assert.strictEqual(sseLineDelta(': keep-alive'), null);
  assert.strictEqual(sseLineDelta('event: ping'), null);
  assert.strictEqual(sseLineDelta('data: not json'), null);
  assert.deepStrictEqual(sseLineUsage('data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}'), { prompt: 10, completion: 5, total: 15 });
  assert.strictEqual(sseLineUsage('data: [DONE]'), null);
  assert.deepStrictEqual(extractUsage({ usage: { prompt_tokens: 3, completion_tokens: 4 } }), { prompt: 3, completion: 4, total: 7 });
  assert.strictEqual(extractUsage({}), null);
  assert.strictEqual(extractUsage(null), null);

  // Streaming: deltas arrive in order across chunk boundaries; usage captured.
  let seenBody = '';
  const deltas = [];
  let usageSeen = null;
  const sse = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'
    + 'data: {"choices":[{"delta":{"content":" world"}}]}\n\n'
    + 'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}\n\n'
    + 'data: [DONE]\n\n';
  // Split mid-line to prove the line buffer works.
  const chunks = [sse.slice(0, 40), sse.slice(40)];
  const full = await chatCompletionStream(
    { baseUrl: 'http://x/v1', model: 'm1' },
    [{ role: 'user', content: 'hi' }],
    (d) => { deltas.push(d); },
    async (_url, init, onChunk) => {
      seenBody = init.body;
      for (const c of chunks) onChunk(c);
      return { code: 200, body: sse };
    },
    (u) => { usageSeen = u; },
  );
  assert.strictEqual(full, 'Hello world');
  assert.deepStrictEqual(deltas, ['Hello', ' world']);
  assert.deepStrictEqual(usageSeen, { prompt: 9, completion: 2, total: 11 });
  assert.match(seenBody, /"stream":true/);

  // A 200 that is not an SSE stream: parsed as a plain completion (no failure).
  const plain = await chatCompletionStream(
    { baseUrl: 'http://x/v1', model: 'm1' },
    [{ role: 'user', content: 'hi' }],
    () => { /* no deltas expected */ },
    async () => ({ code: 200, body: JSON.stringify({ choices: [{ message: { content: 'plain answer' } }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }) }),
  );
  assert.strictEqual(plain, 'plain answer');

  // Non-200: empty string (the caller falls back to one plain request).
  const failed = await chatCompletionStream(
    { baseUrl: 'http://x/v1' },
    [{ role: 'user', content: 'hi' }],
    () => { /* nothing */ },
    async () => ({ code: 400, body: '{"error":"no streaming"}' }),
  );
  assert.strictEqual(failed, '');

  // Non-streaming path also reports real usage when present.
  let usage2 = null;
  const reply2 = await chatCompletion(
    { baseUrl: 'http://x/v1', model: 'm1' },
    [{ role: 'user', content: 'hi' }],
    async () => ({ code: 200, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) }),
    (u) => { usage2 = u; },
  );
  assert.strictEqual(reply2, 'ok');
  assert.deepStrictEqual(usage2, { prompt: 7, completion: 3, total: 10 });
});

/**
 * @sps test.openaiClientToolSuite
 * @what Verify a tool step: calls assembled from streamed pieces, plain-JSON
 *       answers, readable errors, and the egress filter reading the texts
 *       themselves (ordinary code passes, secrets and paths do not).
 * @sideEffects none
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('openai-client: tool steps', async () => {
  const { chatToolStep, payloadTexts, modelContext } = require('../dist/core/openai-client.js');
  const cfg = { baseUrl: 'http://127.0.0.1:9/v1' };
  const user = [{ role: 'user', content: 'go' }];
  // @sps test.openaiToolSse
  // @what Encode objects as a finished event stream.
  // @params {object[]} objs - The events' payloads.
  // @sideEffects none
  // @returns {string} The stream text.
  const sse = (objs) => objs.map((o) => 'data: ' + JSON.stringify(o) + '\n\n').join('') + 'data: [DONE]\n\n';
  // @sps test.openaiToolDelta
  // @what Build one streamed chunk.
  // @params {object} d - The chunk's delta.
  // @sideEffects none
  // @returns {object} The chunk.
  const delta = (d) => ({ choices: [{ delta: d }] });

  let init;
  const usage = [];
  // @sps test.openaiToolStreamed
  // @what Fake transport: record the request and stream text, two interleaved tool calls, and usage in 23-character pieces.
  // @params {string} _u - URL (unused).
  // @params {object} i - Request init, kept for the assertions.
  // @params {(text: string) => void} onChunk - Chunk sink.
  // @sideEffects Sets init; calls onChunk.
  // @returns {Promise<{code: number, body: string}>} HTTP 200 with the whole stream.
  const streamed = async (_u, i, onChunk) => {
    init = i;
    const text = sse([
      delta({ content: 'Let me ' }), delta({ content: 'look.' }),
      delta({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }] }),
      delta({ tool_calls: [{ index: 1, function: { name: 'list_files', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.js"}' } }] }),
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
    ]);
    for (let k = 0; k < text.length; k += 23) onChunk(text.slice(k, k + 23));
    return { code: 200, body: text };
  };
  const deltas = [];
  const step = await chatToolStep(cfg, user, [{ type: 'function' }], (d) => deltas.push(d), { transport: streamed, onUsage: (u) => usage.push(u.total) });
  assert.strictEqual(step.text, 'Let me look.');
  assert.deepStrictEqual(deltas, ['Let me ', 'look.']);
  assert.deepStrictEqual(step.calls.map((c) => [c.id, c.function.name, c.function.arguments]), [['c1', 'read_file', '{"path":"a.js"}'], ['call_1_1', 'list_files', '{}']]);
  assert.deepStrictEqual(usage, [10]);
  assert.strictEqual(JSON.parse(init.body).tools.length, 1);
  assert.ok(init.idleMs > 120000, 'a local model gets time to read a long prompt');

  // An endpoint that ignores stream=true.
  const plain = await chatToolStep(cfg, user, [], () => {}, { transport: async (_u, i) => { init = i; return { code: 200, body: JSON.stringify({ choices: [{ message: { content: 'done', tool_calls: [{ id: 'z', function: { name: 'n', arguments: { a: 1 } } }] } }] }) }; } });
  assert.deepStrictEqual([plain.text, plain.calls[0].function.arguments], ['done', '{"a":1}']);
  assert.strictEqual('tools' in JSON.parse(init.body), false, 'no empty tools list is sent');

  // Failures say what happened.
  // @sps test.openaiToolFails
  // @what Run one tool step over a transport that is expected to fail.
  // @params {Function} transport - The fake transport.
  // @sideEffects none
  // @returns {Promise<string>} The error message, or 'sent' when nothing failed.
  const fails = (transport) => chatToolStep(cfg, user, [], () => {}, { transport }).then(() => 'sent', (e) => e.message);
  assert.match(await fails(async () => ({ code: 0, body: 'connect ECONNREFUSED' })), /no answer from 127\.0\.0\.1:9 \(connect ECONNREFUSED\).*address right in Settings/);
  assert.strictEqual(await fails(async () => ({ code: 400, body: '{"error":{"message":"context too long"}}' })), '127.0.0.1:9 answered HTTP 400: context too long');
  assert.match(await fails(async () => ({ code: 200, body: '<html>' })), /could not read/);
  assert.strictEqual(await fails(async (_u, _i, onChunk) => { onChunk('data: {"error":{"message":"out of memory"}}\n'); return { code: 200, body: '' }; }), 'out of memory');

  // The filter reads what the model reads: code passes, a path or secret does not, wherever it sits.
  // @sps test.openaiToolSent
  // @what Fake transport that accepts any request.
  // @params none
  // @sideEffects none
  // @returns {Promise<{code: number, body: string}>} HTTP 200 with a one-word reply.
  const sent = async () => ({ code: 200, body: '{"choices":[{"message":{"content":"ok"}}]}' });
  // @sps test.openaiToolWithArgs
  // @what Build a conversation with one earlier write_file call and its result.
  // @params {string} args - The call's arguments as JSON text.
  // @sideEffects none
  // @returns {object[]} The messages.
  const withArgs = (args) => [...user, { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'write_file', arguments: args } }] }, { role: 'tool', tool_call_id: 'c', content: ['const o = {a:"x"};', 'case A:', '  break;'].join('\n') }];
  assert.strictEqual((await chatToolStep(cfg, withArgs(JSON.stringify({ content: 'x = {a:"b"}' })), [], () => {}, { transport: sent })).text, 'ok');
  const leak = ['C', ':\\Users\\someone\\x'].join('');
  const secret = ['tok', 'en = "', 'abcdefgh1234', '"'].join('');
  let reached = 0;
  for (const bad of [leak, secret]) {
    for (const msgs of [withArgs(JSON.stringify({ content: bad })), withArgs('{"cut off ' + bad), [{ role: 'user', content: bad }]]) {
      await assert.rejects(chatToolStep(cfg, msgs, [], () => {}, { transport: async () => { reached += 1; return sent(); } }), /egress blocked/);
    }
  }
  assert.strictEqual(reached, 0, 'a blocked request never reaches the transport');
  assert.deepStrictEqual(payloadTexts({ a: ['b', { arguments: '{"k":"v"}' }], n: 1 }), ['a', 'b', 'arguments', 'k: "v"', 'n']);
  const field = JSON.stringify({ [['pass', 'word'].join('')]: 'abcdefgh1234' });
  await assert.rejects(chatToolStep(cfg, withArgs(field), [], () => {}, { transport: sent }), /egress blocked/, 'a credential named by its field is recognised');

  // @sps test.openaiToolModels
  // @what Build a fake model-list request.
  // @params {string} body - Response body.
  // @params {number} [code=200] - HTTP status.
  // @sideEffects none
  // @returns {Function} A transport that always answers with it.
  const models = (body, code = 200) => async () => ({ code, body });
  assert.strictEqual(await modelContext({ ...cfg, model: 'm2' }, models('{"data":[{"id":"m1","context_length":1},{"id":"m2","context_length":4096}]}')), 4096);
  assert.strictEqual(await modelContext(cfg, models('{"data":[{"id":"m1","meta":{"n_ctx":8192}}]}')), 8192);
  assert.strictEqual(await modelContext(cfg, models('oops')), 0);
  assert.strictEqual(await modelContext(cfg, models('', 500)), 0);
});
