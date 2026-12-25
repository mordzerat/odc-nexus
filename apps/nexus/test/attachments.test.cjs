'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { inspectAttachment, attachmentLabel, formatAttachment, composeMessage, ATTACH_LIMITS } = require('../dist/core/attachments.js');

/**
 * @sps test.attachmentsSuite
 * @what Verify owner Q10e attachment rules: size/binary/UTF-8/empty refusals,
 *       labels never disclose absolute paths, fences cannot be closed early,
 *       and message composition enforces the count and total caps.
 * @sideEffects none
 * @returns {void}
 */
test('attachments: inspect, label, format, compose (Q10e)', () => {
  assert.deepStrictEqual(inspectAttachment(Buffer.from('hello\n'), 6), { ok: true, text: 'hello\n' });
  assert.match(inspectAttachment(Buffer.alloc(0), ATTACH_LIMITS.FILE_BYTES + 1).error, /limited/);
  assert.match(inspectAttachment(Buffer.from([0x61, 0x00, 0x62]), 3).error, /binary/);
  assert.match(inspectAttachment(Buffer.from([0xff, 0xfe, 0x41]), 3).error, /UTF-8/);
  assert.match(inspectAttachment(Buffer.from('   \n'), 4).error, /empty/);

  const ws = path.resolve('ws-root');
  assert.strictEqual(attachmentLabel(path.join(ws, 'src', 'a.ts'), ws), 'src/a.ts');
  assert.strictEqual(attachmentLabel(path.resolve('elsewhere', 'notes.md'), ws), 'notes.md');
  assert.strictEqual(attachmentLabel(path.resolve('elsewhere', 'notes.md'), null), 'notes.md');

  const plain = formatAttachment('a.md', 'text\n\n');
  assert.strictEqual(plain, '[ATTACHMENT a.md]\n```\ntext\n```');
  const tricky = formatAttachment('b.md', 'before\n```\ninside\n```');
  assert.ok(tricky.startsWith('[ATTACHMENT b.md]\n````\n') && tricky.endsWith('\n````'));

  assert.deepStrictEqual(composeMessage('hi', []), { ok: true, text: 'hi', error: undefined });
  assert.strictEqual(composeMessage('  ', []).ok, false);
  assert.strictEqual(composeMessage('look', ['B1', 'B2']).text, 'look\n\nB1\n\nB2');
  assert.strictEqual(composeMessage('', ['B1']).text, 'See the attached file(s).\n\nB1');
  assert.match(composeMessage('x', ['1', '2', '3', '4']).error, /at most 3/);
  assert.match(composeMessage('x', ['y'.repeat(ATTACH_LIMITS.TOTAL_CHARS + 1)]).error, /limit/);
});
