'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { AutomationStore, parseWorkflowSteps, pickNamed, matchTriggers } = require('../dist/core/automation.js');

const TEST_FILE = path.join(scratchDir('automation'), 'automation.json');

/**
 * @sps test.automationSuite
 * @what Verify workflow step parsing, trigger matching, connector
 * validation, workflow/trigger lifecycle, and persistence (test file
 * cleaned up).
 * @sideEffects Writes and deletes data/automation-test.json inside the app directory.
 * @returns {void}
 */
test('automation: connectors, workflows, triggers', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }

  // Step parsing: "action key=value" lines; comments/blank/unknown skipped.
  const steps = parseWorkflowSteps([
    '# a comment',
    '',
    'notify text=hello_world',
    'create-card boardId=b1 title=Follow-up columnId=c2',
    'append-note boardId=b1 cardId=c1 text=done',
    'start-agent connectorId=local-api prompt=review_diff',
    'bogus action x=1',
    'notify',
  ].join('\n'));
  assert.strictEqual(steps.length, 5);
  assert.deepStrictEqual(steps[0], { action: 'notify', params: { text: 'hello_world' } });
  assert.deepStrictEqual(steps[1].params, { boardId: 'b1', title: 'Follow-up', columnId: 'c2' });
  assert.deepStrictEqual(steps[3], { action: 'start-agent', params: { connectorId: 'local-api', prompt: 'review_diff' } });
  assert.deepStrictEqual(steps[4], { action: 'notify', params: {} });

  // Values may contain spaces and "=" and run to the next known key.
  assert.deepStrictEqual(parseWorkflowSteps('create-card board=Launch plan title=Check x = 1 in {agent}\nnotify  text=All is done, really').map((s) => s.params), [
    { board: 'Launch plan', title: 'Check x = 1 in {agent}' }, { text: 'All is done, really' },
  ]);

  // Steps name boards, columns and cards as people do; without a name the first is meant.
  const boards = [{ id: 'b1', name: 'Launch Plan' }, { id: 'b2', name: 'Ideas' }];
  // @sps test.automationNameOf
  // @what Read a board's name.
  // @params {{name: string}} b - The board.
  // @sideEffects none
  // @returns {string} The name.
  const nameOf = (b) => b.name;
  assert.deepStrictEqual(['b2', 'launch plan ', undefined, 'gone'].map((w) => pickNamed(boards, w, nameOf)?.id), ['b2', 'b1', 'b1', undefined]);

  // Trigger matching: enabled + event only.
  const t1 = { id: '1', event: 'session-exit', workflowId: 'w', enabled: true };
  const t2 = { id: '2', event: 'session-exit', workflowId: 'w', enabled: false };
  assert.deepStrictEqual(matchTriggers([t1, t2], 'session-exit').map((t) => t.id), ['1']);
  assert.deepStrictEqual(matchTriggers([t1], 'other'), []);

  const store = new AutomationStore(TEST_FILE);

  // Connectors: explicit configuration with validation.
  assert.throws(() => store.setConnector('projA', { id: '', kind: 'openai-compat', baseUrl: 'http://x', model: '', enabled: true, note: '' }), /empty/);
  assert.throws(() => store.setConnector('projA', { id: 'c', kind: 'ftp', baseUrl: 'http://x', model: '', enabled: true, note: '' }), /kind/);
  assert.throws(() => store.setConnector('projA', { id: 'c', kind: 'openai-compat', baseUrl: 'ftp://x', model: '', enabled: true, note: '' }), /http/);
  store.setConnector('projA', { id: 'local-api', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:47831/v1', model: 'm1', enabled: false, note: 'strata' });
  let conns = store.listConnectors('projA');
  assert.strictEqual(conns.length, 1);
  assert.strictEqual(conns[0].enabled, false);
  // Upsert by id.
  store.setConnector('projA', { id: 'local-api', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:47831/v1', model: 'm2', enabled: true, note: '' });
  conns = store.listConnectors('projA');
  assert.strictEqual(conns.length, 1);
  assert.strictEqual(conns[0].model, 'm2');
  assert.strictEqual(conns[0].enabled, true);
  assert.strictEqual(store.removeConnector('projA', 'ghost'), false);

  // Workflows.
  assert.throws(() => store.createWorkflow('projA', '  ', ''), /empty/);
  const wf = store.createWorkflow('projA', 'On exit', 'notify text=agent finished');
  assert.strictEqual(wf.steps.length, 1);
  store.setWorkflowSteps('projA', wf.id, 'notify text=second\ncreate-card boardId=b title=Task');
  let wfs = store.listWorkflows('projA');
  assert.strictEqual(wfs[0].steps.length, 2);
  assert.throws(() => store.setWorkflowSteps('projA', 'ghost', 'notify'), /not found/);

  // Triggers: event validation, workflow existence, enable toggle.
  assert.throws(() => store.addTrigger('projA', 'nope', wf.id), /unknown/);
  assert.throws(() => store.addTrigger('projA', 'session-exit', 'ghost'), /not found/);
  const trig = store.addTrigger('projA', 'session-exit', wf.id);
  assert.strictEqual(trig.enabled, true);
  store.setTriggerEnabled('projA', trig.id, false);
  assert.strictEqual(store.listTriggers('projA')[0].enabled, false);
  assert.strictEqual(matchTriggers(store.listTriggers('projA'), 'session-exit').length, 0);

  // Removing a workflow removes its triggers.
  assert.strictEqual(store.removeWorkflow('projA', wf.id), true);
  assert.deepStrictEqual(store.listTriggers('projA'), []);

  // Persistence: reload reflects connectors.
  const reloaded = new AutomationStore(TEST_FILE);
  assert.strictEqual(reloaded.listConnectors('projA').length, 1);
  assert.strictEqual(reloaded.listConnectors('projA')[0].model, 'm2');

  fs.unlinkSync(TEST_FILE);
});