'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { capabilitiesFor, buildResumeArgs, CAPABILITIES } = require('../dist/core/session-capabilities.js');

/**
 * @sps test.buildResumeArgsSuite
 * @what Verify resume-arg construction for continue and by-id modes, id
 * substitution, and null results for unsupported runtime/mode combinations.
 * @sideEffects none
 * @returns {void}
 */
test('session-capabilities: resume arg construction', () => {
  const claude = capabilitiesFor('claude');
  const codex = capabilitiesFor('codex');
  const none = capabilitiesFor('ollama');

  assert.deepStrictEqual(buildResumeArgs(claude, 'continue'), ['--continue']);
  assert.deepStrictEqual(buildResumeArgs(claude, 'by-id', 'abc-123'), ['--resume', 'abc-123']);
  // Whitespace ids are trimmed; empty ids cannot resume by id.
  assert.deepStrictEqual(buildResumeArgs(claude, 'by-id', '  abc  '), ['--resume', 'abc']);
  assert.strictEqual(buildResumeArgs(claude, 'by-id', ''), null);
  assert.strictEqual(buildResumeArgs(claude, 'by-id'), null);
  // Codex supports continue-last but not resume-by-id.
  assert.deepStrictEqual(buildResumeArgs(codex, 'continue'), ['resume']);
  assert.strictEqual(buildResumeArgs(codex, 'by-id', 'abc-123'), null);
  // Unsupported runtimes never produce args.
  assert.strictEqual(buildResumeArgs(none, 'continue'), null);
  assert.strictEqual(buildResumeArgs(none, 'by-id', 'abc-123'), null);
  // The returned array is a copy — mutating it must not corrupt the registry.
  const args = buildResumeArgs(claude, 'continue');
  args.push('MUTATED');
  assert.deepStrictEqual(CAPABILITIES.claude.resume.continueLast, ['--continue']);
});
