'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { assertSendable, scanPayload } = require('../dist/core/egress.js');

/**
 * @sps test.egressSuite
 * @what Verify the app chokepoint blocks secrets and local paths, passes clean payloads.
 * @sideEffects none
 * @returns {void}
 */
test('egress: chokepoint filtering', () => {
  assert.strictEqual(assertSendable('a clean message'), 'a clean message');
  // Built from fragments so this test file does not itself trip the secret pattern.
  const secretPayload = ['token here: ', 'sk-', 'abcdefgh12345678'].join('');
  assert.throws(() => assertSendable(secretPayload), /egress blocked/);
  // Built from fragments so this test file does not itself trip the path pattern.
  const pathPayload = ['read ', 'C', ':\\Users\\someone\\file.txt'].join('');
  assert.throws(() => assertSendable(pathPayload), /egress blocked/);
  const scan = scanPayload({ message: 'ok' });
  assert.deepStrictEqual(scan.secrets, []);
  assert.deepStrictEqual(scan.localPaths, []);
});