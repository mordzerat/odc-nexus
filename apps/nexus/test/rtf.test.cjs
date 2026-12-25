'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { escapeRtfText, toRtf } = require('../dist/core/rtf.js');

/**
 * @sps test.rtfSuite
 * @what Verify RTF escaping (backslash, braces, newlines, non-ASCII) and
 * complete-document structure.
 * @sideEffects none
 * @returns {void}
 */
test('rtf: escaping and document structure', () => {
  // Special characters are escaped per the RTF spec.
  assert.strictEqual(escapeRtfText('a\\b{c}d'), 'a\\\\b\\{c\\}d');
  // Newlines become paragraph breaks (CRLF collapses to one).
  assert.strictEqual(escapeRtfText('one\ntwo'), 'one\\par\ntwo');
  assert.strictEqual(escapeRtfText('one\r\ntwo'), 'one\\par\ntwo');
  // Non-ASCII becomes signed \uN?? escapes.
  assert.strictEqual(escapeRtfText('é'), '\\u233?');
  // Non-BMP: UTF-16 surrogate pair → two signed escapes (RTF spec form).
  assert.strictEqual(escapeRtfText('\u{1F600}'), '\\u-10179?\\u-8704?');
  // ASCII passes through untouched.
  assert.strictEqual(escapeRtfText('plain text 123'), 'plain text 123');

  // Document structure: header, font table, bold title, body, closing brace.
  const doc = toRtf('My Note', 'line one\nline two');
  assert.ok(doc.startsWith('{\\rtf1\\ansi\\ansicpg1252\\deff0'));
  assert.ok(doc.includes('{\\fonttbl{\\f0 Arial;}}'));
  assert.ok(doc.includes('{\\b My Note\\b0}'));
  assert.ok(doc.includes('line one\\par\nline two\\par'));
  assert.ok(doc.trimEnd().endsWith('}'));

  // Empty inputs still produce a valid, parseable-looking document.
  const empty = toRtf('', '');
  assert.ok(empty.startsWith('{\\rtf1'));
  assert.ok(empty.trimEnd().endsWith('}'));

  // Null-ish input is tolerated.
  const nullDoc = toRtf(null, undefined);
  assert.ok(nullDoc.includes('{\\b \\b0}'));
});