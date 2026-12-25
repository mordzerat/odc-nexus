'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseInline, parseNotes } = require('../dist/core/notes.js');

/**
 * @sps test.notesSuite
 * @what Verify rich-notes parsing: headings, lists, fenced code,
 * paragraphs, and inline bold/italic/code tokens.
 * @sideEffects none
 * @returns {void}
 */
test('notes: rich notes parsing', () => {
  // Inline tokens: bold, italic, code, plain.
  assert.deepStrictEqual(parseInline('a **b** *c* `d` e'), [
    { t: 'text', x: 'a ' },
    { t: 'b', x: 'b' },
    { t: 'text', x: ' ' },
    { t: 'i', x: 'c' },
    { t: 'text', x: ' ' },
    { t: 'c', x: 'd' },
    { t: 'text', x: ' e' },
  ]);
  // Unclosed markers stay literal.
  assert.deepStrictEqual(parseInline('oops **half'), [{ t: 'text', x: 'oops **half' }]);
  assert.deepStrictEqual(parseInline(''), []);

  // Headings.
  const a = parseNotes('## Section two');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].kind, 'h');
  assert.strictEqual(a[0].level, 2);
  assert.deepStrictEqual(a[0].lines[0], [{ t: 'text', x: 'Section two' }]);

  // Bullet list (including literal task lines).
  const b = parseNotes('- one\n- [ ] two\n* three');
  assert.strictEqual(b.length, 1);
  assert.strictEqual(b[0].kind, 'ul');
  assert.strictEqual(b[0].items.length, 3);
  assert.deepStrictEqual(b[0].items[1], [{ t: 'text', x: '[ ] two' }]);

  // Ordered list.
  const c = parseNotes('1. first\n2) second');
  assert.strictEqual(c[0].kind, 'ol');
  assert.strictEqual(c[0].items.length, 2);

  // Fenced code block keeps raw text; parsing resumes after.
  const d = parseNotes('before\n```\nlet x = 1;\n**not bold**\n```\nafter');
  assert.deepStrictEqual(d.map((x) => x.kind), ['p', 'code', 'p']);
  assert.strictEqual(d[1].text, 'let x = 1;\n**not bold**');

  // Paragraph: consecutive plain lines, line breaks preserved.
  const e = parseNotes('line one\nline two\n\nnew para');
  assert.strictEqual(e.length, 2);
  assert.strictEqual(e[0].kind, 'p');
  assert.strictEqual(e[0].lines.length, 2);
  assert.strictEqual(e[1].lines.length, 1);

  // A lone star in a sum or a file pattern stays a star; emphasis before a full stop still works.
  const line = 'files src/*.ts and test/*.ts, 2 * 3 * 4';
  assert.deepStrictEqual(parseInline(line), [{ t: 'text', x: line }]);
  assert.deepStrictEqual(parseInline('this is *it*.').map((t) => t.t), ['text', 'i', 'text']);

  // Sources an agent found on the web are links, also inside bold text; code and other addresses are not.
  const at = 'https://en.example.org/wiki/Table_(sport)';
  assert.deepStrictEqual(parseInline(`per [**BBC** Sport](${at}), **see [this](${at})** or ${at}.`), [
    { t: 'text', x: 'per ' }, { t: 'a', x: 'BBC Sport', href: at }, { t: 'text', x: ', ' },
    { t: 'b', x: 'see ' }, { t: 'a', x: 'this', href: at }, { t: 'text', x: ' or ' }, { t: 'a', x: at, href: at }, { t: 'text', x: '.' },
  ]);
  assert.deepStrictEqual(parseInline('`https://a.example` [x](file:notes.md) [y](javascript:z)').map((t) => t.t), ['c', 'text']);

  // Agent replies: nested lists keep their levels, a list that goes on keeps its numbers.
  const g = parseNotes('1. first\n   - detail\n   - more\n2. second\n- a\n  - b\n    - c');
  assert.deepStrictEqual(g.map((x) => x.kind), ['ol', 'ul', 'ol', 'ul']);
  assert.deepStrictEqual(g[1].depth, [1, 1]);
  assert.strictEqual(g[0].start, undefined);
  assert.strictEqual(g[2].start, 2);
  assert.deepStrictEqual(g[3].depth, [0, 1, 2]);

  // Tables and rules.
  const t = parseNotes('Result:\n| Name | **Cost** |\n|---|:-:|\n| a \\| b | 3 |\n\n---\nend');
  assert.deepStrictEqual(t.map((x) => x.kind), ['p', 'table', 'hr', 'p']);
  assert.strictEqual(t[1].rows.length, 2);
  assert.deepStrictEqual(t[1].rows[0][1], [{ t: 'b', x: 'Cost' }]);
  assert.deepStrictEqual(t[1].rows[1][0], [{ t: 'text', x: 'a | b' }]);

  // Every line that is not blank ends up in a block (no endless loop on odd input).
  for (const odd of ['|', '| a', '- ', '1.', '***', '* * *', '```', '#', '|---|', 'a|b\n---', '-\n-']) assert.ok(parseNotes(odd).length >= 1, odd);

  // Empty input.
  assert.deepStrictEqual(parseNotes(''), []);
  assert.deepStrictEqual(parseNotes(null), []);

  // Mixed document order preserved.
  const f = parseNotes('# T\n\ntext **bold**\n\n- a\n- b\n\n```\ncode\n```');
  assert.deepStrictEqual(f.map((x) => x.kind), ['h', 'p', 'ul', 'code']);
});