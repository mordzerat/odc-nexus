'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { CredentialStore } = require('../dist/main/credentials.js');

const TEST_FILE = path.join(scratchDir('credentials'), 'credentials.enc');

/**
 * @sps test.credentialsSuite
 * @what Verify encrypted round-trip and persistence with an injected cipher.
 * @sideEffects Writes and deletes data/credentials-test.enc inside the app directory.
 * @returns {void}
 */
test('credentials: encrypted round-trip', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  // Built from fragments so this test file does not itself trip the secret pattern.
  const FAKE_KEY = ['sk-', 'ant', 'fake1234567890'].join('');
  // Simple reversible stand-in for safeStorage (tests must not need the OS keychain).
  const cipher = {
    // @sps test.credentialsSuite.cipher.encrypt
    // @params {string} s - Plaintext to encrypt.
    // @what Reversible test stand-in for encryption.
    // @sideEffects none
    // @returns {Buffer} Scrambled bytes.
    encrypt: (s) => Buffer.from(Buffer.from(s, 'utf8').toString('base64').split('').reverse().join(''), 'utf8'),
    // @sps test.credentialsSuite.cipher.decrypt
    // @params {Buffer} b - Scrambled bytes.
    // @what Reverse of the test encrypt stand-in.
    // @sideEffects none
    // @returns {string} Original plaintext.
    decrypt: (b) => Buffer.from(b.toString('utf8').split('').reverse().join(''), 'base64').toString('utf8'),
  };
  const store = new CredentialStore(cipher, TEST_FILE);
  assert.strictEqual(store.hasKey('anthropic'), false);

  store.setKey('anthropic', FAKE_KEY);
  assert.strictEqual(store.getKey('anthropic'), FAKE_KEY);

  const reloaded = new CredentialStore(cipher, TEST_FILE);
  assert.strictEqual(reloaded.getKey('anthropic'), FAKE_KEY);
  // The stored blob must not contain the plaintext key.
  const blob = fs.readFileSync(TEST_FILE, 'utf8');
  assert.doesNotMatch(blob, /fake1234567890/);

  fs.unlinkSync(TEST_FILE);
});