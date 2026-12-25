'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { DelegationLedger, composePrompt } = require('../dist/core/delegation.js');

/**
 * @sps test.delegationLedgerSuite
 * @what Verify delegation recording and status transitions.
 * @sideEffects none
 * @returns {void}
 */
test('delegation: ledger lifecycle', () => {
  const ledger = new DelegationLedger();
  const rec = ledger.delegate('Orchestrator', 'Implementer', 'task', 'add parser');
  assert.strictEqual(rec.status, 'pending');
  assert.strictEqual(ledger.transition(rec.id, 'running'), true);
  assert.strictEqual(ledger.transition(rec.id, 'done'), true);
  assert.strictEqual(ledger.transition(999, 'done'), false);

  const rev = ledger.delegate('Implementer', 'Reviewer', 'review', 'check the change');
  assert.strictEqual(ledger.history().length, 2);
  assert.strictEqual(rev.kind, 'review');
});

/**
 * @sps test.composePromptSuite
 * @what Verify reviewer guardrails, manual task instructions, and the text-relay variant (inline delivery, no file work) in composed prompts.
 * @sideEffects none
 * @returns {void}
 */
test('delegation: prompt composition', () => {
  const review = composePrompt('check src/a.ts', 'review', 'Implementer');
  assert.match(review, /REVIEW MODE/);
  assert.match(review, /Do NOT modify any files/);
  assert.match(review, /delegated by Implementer/);
  assert.doesNotMatch(review, /Text relay/);

  const task = composePrompt('add feature', 'task');
  assert.match(task, /^TASK\./);
  assert.match(task, /Report what you changed/);
  assert.doesNotMatch(task, /REVIEW MODE/);

  // Relay hops: the app carries only the reply text onward — the child must
  // deliver inline and never do file work (owner bug report 2026-12-11).
  const relayTask = composePrompt('Write the chapter.', 'task', 'Plot', true);
  assert.match(relayTask, /^\[delegated by Plot\] TASK\./);
  assert.match(relayTask, /Text relay/);
  assert.match(relayTask, /COMPLETE output inline/);
  assert.match(relayTask, /Do not create or modify files/);
  assert.doesNotMatch(relayTask, /Work in the current workspace/);

  const relayReview = composePrompt('Review the chapter.', 'review', 'Write', true);
  assert.match(relayReview, /REVIEW MODE/);
  assert.match(relayReview, /Work only from the text provided in this message/);
  assert.match(relayReview, /never claim or attempt file access/);
});
