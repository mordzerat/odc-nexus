'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  normalizeToolAccess, strictestPermission, toolAccessFor, toolDriverFor, webAccess, claudeToolArgs, codexSandbox, loopRuntimeFor, loopPreview, readNote,
} = require('../dist/core/loop-tools.js');

/**
 * @sps test.loopToolsAccessSuite
 * @what Verify the one access rule: only working steps may edit, the stricter
 *       Permissions wins, and anything unknown means no tools.
 * @sideEffects none
 * @returns {void}
 */
test('loop-tools: who may do what', () => {
  assert.deepStrictEqual(['off', 'read', 'write', 'WRITE', undefined, 1].map(normalizeToolAccess), ['off', 'read', 'write', 'off', 'off', 'off']);

  assert.strictEqual(strictestPermission('auto', 'auto'), 'auto');
  assert.strictEqual(strictestPermission('auto', 'read'), 'read');
  assert.strictEqual(strictestPermission('ask', 'read'), 'ask');
  assert.strictEqual(strictestPermission('nonsense', 'auto'), 'chat', 'an unknown mode is the strictest');

  for (const step of ['task', 'solo']) assert.strictEqual(toolAccessFor('write', 'auto', step), 'write');
  for (const step of ['lead', 'review', 'negotiate', 'synthesize']) assert.strictEqual(toolAccessFor('write', 'auto', step), 'read', step + ' never edits');
  assert.strictEqual(toolAccessFor('write', 'read', 'task'), 'read', 'Read only caps a task');
  assert.strictEqual(toolAccessFor('read', 'auto', 'task'), 'read');
  for (const perm of ['chat', 'ask', 'nonsense']) assert.strictEqual(toolAccessFor('write', perm, 'task'), 'off', perm + ' means no tools');
  assert.strictEqual(toolAccessFor('off', 'auto', 'task'), 'off');

  assert.strictEqual(readNote('negotiate', 'off'), '');
  assert.strictEqual(readNote('task', 'write'), '');
  assert.match(readNote('synthesize', 'read'), /check the reports against the real files/);
});

/**
 * @sps test.loopToolsNativeSuite
 * @what Verify each runtime's native mode: never a bypass or full-access mode, read access without editing tools, and the owner's launch args respected.
 * @sideEffects none
 * @returns {void}
 */
test('loop-tools: native modes per runtime', () => {
  assert.strictEqual(toolDriverFor({ id: 'claude' }), 'claude');
  assert.strictEqual(toolDriverFor({ id: 'codex' }), 'codex');
  assert.strictEqual(toolDriverFor({ id: 'strata-api', api: true, provider: 'openai' }), 'api');
  const strata = { id: 'strata-api', api: true, provider: 'openai', agentTools: ['files', 'search'] };
  assert.strictEqual(toolDriverFor(strata), 'strata', 'with its own agent');
  // @sps test.loopToolsWeb
  // @what Who can look things up on the web without tools, when it may only read, and when it may work.
  // @params {object} rt - The runtime.
  // @sideEffects none
  // @returns {string[]} The three answers.
  const web = (rt) => [webAccess(rt, 'off'), webAccess(rt, 'read'), webAccess(rt, 'write')];
  assert.deepStrictEqual([strata, { ...strata, agentTools: ['files'] }, { id: 'claude' }, { id: 'codex' }, { id: 'maya-api', api: true }].map(web),
    [['no', 'yes', 'yes'], ['no', 'no', 'no'], ['no', 'no', 'yes'], ['no', 'no', 'maybe'], ['no', 'no', 'no']]);
  assert.strictEqual(toolDriverFor({ id: 'anthropic', api: true, provider: 'anthropic' }), null);
  assert.strictEqual(toolDriverFor({ id: 'opencode' }), null);

  const write = claudeToolArgs('write', ['--model', 'haiku', '--verbose']);
  assert.deepStrictEqual(write, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--permission-mode', 'auto']);
  assert.strictEqual(claudeToolArgs('write', ['--permission-mode=acceptEdits']).at(-1), 'acceptEdits', "the owner's mode is kept");
  const read = claudeToolArgs('read', ['--permission-mode', 'acceptEdits']);
  assert.strictEqual(read[read.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.strictEqual(read.at(-1), 'dontAsk', 'read access is not widened by launch args');
  assert.ok(![...write, ...read].some((a) => /bypass|dangerously/i.test(a)));

  assert.strictEqual(codexSandbox('write'), 'workspace-write');
  assert.strictEqual(codexSandbox('read'), 'read-only');
});

/**
 * @sps test.loopToolsPreviewSuite
 * @what Verify the runtime rule (machine default first, or each node's own) and the preview's order, access, and text-only marks.
 * @sideEffects none
 * @returns {void}
 */
test('loop-tools: runtime choice and preview', () => {
  // @sps test.loopToolsPreferred
  // @what Stand-in for the machine-default-first rule.
  // @params none
  // @sideEffects none
  // @returns {string} The machine default.
  const preferred = () => 'strata-api';
  assert.strictEqual(loopRuntimeFor('codex', false, preferred), 'strata-api');
  assert.strictEqual(loopRuntimeFor('codex', true, preferred), 'codex');
  assert.strictEqual(loopRuntimeFor('default', true, preferred), 'strata-api', "'default' always follows the machine");

  const nodes = [
    { name: 'Lead', runtime: 'claude' },
    { name: 'Coder', parent: 'Lead', runtime: 'codex' },
    { name: 'Helper', parent: 'Coder', runtime: 'strata-api' },
    { name: 'Away', parent: 'Lead', runtime: 'codex' },
    { name: 'Check', parent: 'Lead', runtime: 'opencode', role: 'reviewer' },
    { name: 'Draft', parent: 'Lead', runtime: 'claude', negotiate: 'Critic' },
    { name: 'Critic', parent: 'Lead', runtime: 'codex' },
  ];
  const drivers = { claude: 'claude', codex: 'codex', 'strata-api': 'api' };
  const base = {
    mode: 'write', paused: ['Away'],
    // @sps test.loopToolsPermissionOf
    // @what Every node on Auto except Helper.
    // @params {string} n - Node name.
    // @sideEffects none
    // @returns {string} The permission mode.
    permissionOf: (n) => (n === 'Helper' ? 'read' : 'auto'),
    // @sps test.loopToolsRuntimeOf
    // @what Each node's own runtime.
    // @params {{runtime: string}} n - The node.
    // @sideEffects none
    // @returns {string} The runtime id.
    runtimeOf: (n) => n.runtime,
    // @sps test.loopToolsDriverOf
    // @what Driver lookup.
    // @params {string} id - Runtime id.
    // @sideEffects none
    // @returns {string | null} The driver.
    driverOf: (id) => drivers[id] ?? null,
  };
  assert.deepStrictEqual(loopPreview(nodes[0], nodes, base).map((r) => [r.node, r.step, r.access, r.textOnly]), [
    ['Lead', 'lead', 'read', false],
    ['Coder', 'task', 'write', false],
    ['Helper', 'task', 'read', false],
    ['Check', 'review', 'off', true],
    ['Draft', 'negotiate', 'read', false],
    ['Critic', 'negotiate', 'read', false],
  ]);
  assert.deepStrictEqual(loopPreview(nodes[2], nodes, { ...base, paused: [] }).map((r) => [r.step, r.access]), [['solo', 'read']]);
  assert.strictEqual(loopPreview(nodes[0], nodes, { ...base, mode: 'off' }).some((r) => r.access !== 'off' || r.textOnly), false);
});
