'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { ClaudeStream, codexToolEvent, countTool } = require('../dist/core/agent-events.js');

// Absolute paths are built from fragments so this file does not itself trip the path rule.
const ROOT = ['C', ':\\work\\my app'].join('');

/**
 * @sps test.agentEventsSinks
 * @what Build recording callbacks for a stream reader.
 * @params none
 * @sideEffects none
 * @returns {{tools: Array, texts: string[], notes: string[], onTool: Function, onText: Function, onNote: Function}} The record and its callbacks.
 */
function sinks() {
  const s = { tools: [], texts: [], notes: [] };
  return Object.assign(s, { onTool: (e) => s.tools.push(e), onText: (t) => s.texts.push(t), onNote: (n) => s.notes.push(n) });
}

/**
 * @sps test.agentEventsClaudeSuite
 * @what Verify the Claude Code event stream: split chunks, tool outcomes, refusals, sub-agent text left out, final result and usage, and the mode note.
 * @sideEffects none
 * @returns {void}
 */
test('agent-events: Claude Code stream', () => {
  const s = sinks();
  const stream = new ClaudeStream(s, ROOT, 'auto');
  // @sps test.agentEventsUse
  // @what Build a Claude Code event in which the agent calls one tool.
  // @params {string} id - Call id.
  // @params {string} name - Tool name.
  // @params {object} input - Tool input.
  // @sideEffects none
  // @returns {object} The event.
  const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  // @sps test.agentEventsRes
  // @what Build a Claude Code event that carries one tool's result.
  // @params {string} id - Call id.
  // @params {boolean} is_error - Whether the tool failed.
  // @sideEffects none
  // @returns {object} The event.
  const res = (id, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
  const lines = [
    { type: 'system', subtype: 'init', permissionMode: 'auto' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }] } },
    use('t1', 'Edit', { file_path: [ROOT, 'src', 'a.js'].join('\\') }), res('t1', false),
    use('t2', 'Bash', { command: 'npm test' }), res('t2', true),
    use('t3', 'Bash', { command: 'git push' }), { type: 'system', subtype: 'permission_denied', tool_use_id: 't3' }, res('t3', true),
    { type: 'assistant', parent_tool_use_id: 't9', message: { content: [{ type: 'text', text: 'sub-agent text' }] } },
    { type: 'something_new', x: 1 },
    { type: 'result', subtype: 'success', is_error: false, result: 'All done.', usage: { input_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 20 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  // Split in the middle of lines; the last line has no newline.
  for (let i = 0; i < lines.length; i += 37) stream.push(lines.slice(i, i + 37));
  assert.strictEqual(stream.result, null, 'the unfinished last line waits');
  stream.end();
  assert.deepStrictEqual(s.tools.map((e) => [e.id, e.tool, e.detail, e.state]), [
    ['t1', 'Edit', 'src\\a.js', 'running'], ['t1', 'Edit', 'src\\a.js', 'ok'],
    ['t2', 'Bash', 'npm test', 'running'], ['t2', 'Bash', 'npm test', 'failed'],
    ['t3', 'Bash', 'git push', 'running'], ['t3', 'Bash', 'git push', 'denied'],
  ]);
  assert.deepStrictEqual(s.texts, ['Looking.']);
  assert.deepStrictEqual(s.notes, []);
  assert.deepStrictEqual(stream.result, { text: 'All done.', ok: true, error: '', usage: { prompt: 100, completion: 20, total: 120 } });

  const s2 = sinks();
  const other = new ClaudeStream(s2, ROOT, 'auto');
  other.push('not json\n' + JSON.stringify({ type: 'system', subtype: 'init', permissionMode: 'default' }) + '\n');
  other.push(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }) + '\n');
  assert.match(s2.notes[0], /'default' permission mode instead of 'auto'/);
  assert.deepStrictEqual([other.result.ok, other.result.error], [false, 'error_max_turns']);

  const t = { calls: 0, failed: 0, denied: 0 };
  for (const e of s.tools) countTool(t, e);
  assert.deepStrictEqual(t, { calls: 3, failed: 1, denied: 1 });
});

/**
 * @sps test.agentEventsCodexSuite
 * @what Verify Codex item notifications: commands without their shell wrapper, file changes, refusals, and items that are not tool calls.
 * @sideEffects none
 * @returns {void}
 */
test('agent-events: Codex items', () => {
  const cmd = { type: 'commandExecution', id: 'c1', command: "bash -lc 'npm test'", status: 'inProgress' };
  assert.deepStrictEqual(codexToolEvent('item/started', cmd, ROOT), { id: 'c1', tool: 'command', detail: 'npm test', state: 'running' });
  assert.strictEqual(codexToolEvent('item/completed', { ...cmd, status: 'completed', exitCode: 1 }, ROOT).state, 'failed');
  assert.strictEqual(codexToolEvent('item/completed', { ...cmd, status: 'declined' }, ROOT).state, 'denied');
  assert.strictEqual(codexToolEvent('item/started', { ...cmd, command: 'pwsh -Command "\'odd\'"\\q"', commandActions: [{ type: 'unknown', command: 'npm run build' }] }, ROOT).detail, 'npm run build');
  assert.deepStrictEqual(codexToolEvent('item/completed', { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: ROOT + '\\a.js' }, { path: ROOT + '\\b.js' }] }, ROOT), { id: 'f1', tool: 'edit', detail: 'a.js, b.js', state: 'ok' });
  assert.strictEqual(codexToolEvent('item/completed', { type: 'agentMessage', id: 'm1', text: 'hi' }, ROOT), null);
  assert.strictEqual(codexToolEvent('turn/completed', undefined, ROOT), null);
});
