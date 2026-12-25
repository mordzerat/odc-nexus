'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseWorkItem, TITLE_MAX } = require('../dist/core/workitems.js');

/**
 * @sps test.workitemsSuite
 * @what Verify AI-output parsing: titles, notes preservation, follow-up
 * checklist extraction (checkbox and numbered forms), and edge cases.
 * @sideEffects none
 * @returns {void}
 */
test('workitems: AI output to work item parsing', () => {
  // Plain output: first line becomes the title, full text is notes.
  const a = parseWorkItem('Fix the login bug\n\nThe session cookie expires early.\n- check token refresh');
  assert.strictEqual(a.title, 'Fix the login bug');
  assert.strictEqual(a.notes, 'Fix the login bug\n\nThe session cookie expires early.\n- check token refresh');
  assert.deepStrictEqual(a.tasks, []);

  // Follow-up checklist lines (markdown task syntax) become tasks.
  const b = parseWorkItem([
    'Deploy plan:',
    '- [ ] build installer',
    '- [x] run tests',
    '* [ ] sign package',
    '2. [X] tag release',
  ].join('\n'));
  assert.strictEqual(b.title, 'Deploy plan:');
  assert.deepStrictEqual(b.tasks, [
    { text: 'build installer', done: false },
    { text: 'run tests', done: true },
    { text: 'sign package', done: false },
    { text: 'tag release', done: true },
  ]);

  // No plain line: first task becomes the title.
  const c = parseWorkItem('- [ ] only task here');
  assert.strictEqual(c.title, 'only task here');
  assert.strictEqual(c.tasks.length, 1);

  // Empty/garbage input still yields a usable item.
  const d = parseWorkItem('');
  assert.strictEqual(d.title, 'Work item');
  assert.strictEqual(d.notes, '');
  assert.deepStrictEqual(d.tasks, []);
  const e = parseWorkItem(null);
  assert.strictEqual(e.title, 'Work item');

  // Long titles truncate with an ellipsis.
  const f = parseWorkItem('x'.repeat(TITLE_MAX + 50));
  assert.strictEqual(f.title.length, TITLE_MAX);
  assert.ok(f.title.endsWith('…'));

  // CRLF input handled.
  const g = parseWorkItem('Title line\r\n- [ ] do thing\r\n');
  assert.strictEqual(g.title, 'Title line');
  assert.deepStrictEqual(g.tasks, [{ text: 'do thing', done: false }]);

  // Non-task checkbox-like text stays in notes only.
  const h = parseWorkItem('- just a bullet\n- [unclear]');
  assert.deepStrictEqual(h.tasks, []);
});