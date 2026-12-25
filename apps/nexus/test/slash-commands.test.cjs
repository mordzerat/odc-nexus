'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseInput, isAppCommand, APP_COMMANDS } = require('../dist/core/slash-commands.js');

/**
 * @sps test.slashCommandsSuite
 * @what Verify input classification: plain messages, app-level commands
 * (case-insensitive, with args), native commands, and edge cases (lone slash,
 * empty input) that fall back to plain.
 * @sideEffects none
 * @returns {void}
 */
test('slash-commands: input parsing', () => {
  // Plain messages.
  assert.strictEqual(parseInput('hello there').kind, 'plain');
  assert.strictEqual(parseInput('').kind, 'plain');
  assert.strictEqual(parseInput('   ').kind, 'plain');
  // A lone slash has no command name -> plain.
  assert.strictEqual(parseInput('/').kind, 'plain');

  // App commands (case-insensitive, args captured, raw preserved).
  const help = parseInput('/help');
  assert.strictEqual(help.kind, 'app');
  assert.strictEqual(help.name, 'help');
  assert.strictEqual(help.args, '');
  const resume = parseInput('/Resume  abc-123 ');
  assert.strictEqual(resume.kind, 'app');
  assert.strictEqual(resume.name, 'resume');
  assert.strictEqual(resume.args, 'abc-123');
  assert.strictEqual(resume.raw, '/Resume  abc-123 ');
  assert.strictEqual(parseInput('/clear').kind, 'app');
  assert.strictEqual(parseInput('/new').kind, 'app');
  assert.strictEqual(parseInput('/stop').kind, 'app');
  assert.strictEqual(parseInput('/status').kind, 'app');
  assert.strictEqual(parseInput('/continue').kind, 'app');

  // Native (non-app) commands are forwarded, not handled by Nexus.
  const model = parseInput('/model gpt-4');
  assert.strictEqual(model.kind, 'native');
  assert.strictEqual(model.name, 'model');
  assert.strictEqual(model.args, 'gpt-4');
  assert.strictEqual(parseInput('/compact').kind, 'native');

  // isAppCommand + the exported command list stay in sync.
  assert.ok(isAppCommand('help'));
  assert.ok(!isAppCommand('model'));
  assert.ok(!isAppCommand(''));
  APP_COMMANDS.forEach((c) => assert.ok(isAppCommand(c), c));
});