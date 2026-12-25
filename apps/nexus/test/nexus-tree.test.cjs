'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseNexus, serializeNexus } = require('../dist/core/nexus-tree.js');
const { headerGates } = require('../dist/core/relay.js');

/**
 * @sps test.nexusTreeSuite
 * @what Verify .nexus parsing, validation errors, and serialize round-trip.
 * @sideEffects none
 * @returns {void}
 */
test('nexus-tree: parse, validate, round-trip', () => {
  const src = [
    'project: Demo',
    '[node Root] runtime=strata role=orchestrator',
    '[node Child] parent=Root runtime=claude prompt="do work"',
  ].join('\n');
  const { doc, errors } = parseNexus(src);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(doc.nodes.length, 2);
  assert.strictEqual(doc.nodes[1].prompt, 'do work');
  const again = parseNexus(serializeNexus(doc));
  assert.deepStrictEqual(again.errors, []);
  assert.deepStrictEqual(again.doc, doc);
});

/**
 * @sps test.nexusTreeErrors
 * @what Verify structural error detection: cycles, missing parents, missing runtime.
 * @sideEffects none
 * @returns {void}
 */
test('nexus-tree: structural errors', () => {
  const cyc = parseNexus('[node A] runtime=strata parent=B\n[node B] runtime=strata parent=A');
  assert.ok(cyc.errors.some((e) => e.includes('cycle')));
  const missing = parseNexus('[node A] runtime=strata parent=Ghost');
  assert.ok(missing.errors.some((e) => e.includes('does not exist')));
  const noRt = parseNexus('[node A] role=x');
  assert.ok(noRt.errors.some((e) => e.includes('missing runtime')));
});

/**
 * @sps test.nexusTreeWorktree
 * @what Verify the worktree= attribute: parse, serialize round-trip, and
 *       rejection of unsafe branch names.
 * @sideEffects none
 * @returns {void}
 */
test('nexus-tree: worktree attribute round-trip and validation', () => {
  const src = [
    '[node Root] runtime=strata worktree=nexus-feature-x',
    '[node Child] parent=Root runtime=claude worktree=feature/y',
  ].join('\n');
  const { doc, errors } = parseNexus(src);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(doc.nodes[0].worktree, 'nexus-feature-x');
  assert.strictEqual(doc.nodes[1].worktree, 'feature/y');
  const again = parseNexus(serializeNexus(doc));
  assert.deepStrictEqual(again.errors, []);
  assert.deepStrictEqual(again.doc, doc);
  const bad = parseNexus('[node A] runtime=strata worktree=../evil');
  assert.ok(bad.errors.some((e) => e.includes('invalid worktree branch')));
  const bad2 = parseNexus('[node A] runtime=strata worktree=.hidden');
  assert.ok(bad2.errors.some((e) => e.includes('invalid worktree branch')));
});

/**
 * @sps test.nexusTreeKeepsText
 * @what Verify that saving a tree keeps its gate and description lines and the comment above a node, and that quotes, line breaks, and backslashes in a prompt survive a round-trip.
 * @sideEffects none
 * @returns {void}
 */
test('nexus-tree: a save keeps comments, gates, and prompt text', () => {
  const src = [
    '# ODC NEXUS agent tree (declarative — FOUNDATION.MD D9)',
    '# about: Checks things.',
    'project: Keep',
    '# gate: npm test',
    '',
    '[node Root] runtime=claude',
    '# the second pair of eyes',
    '[node Child] parent=Root runtime=claude prompt="hand-written \\d stays"',
    '# last words',
  ].join('\n');
  const { doc, errors } = parseNexus(src);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(doc.header, ['# about: Checks things.', '# gate: npm test', '# last words']);
  assert.deepStrictEqual(doc.nodes[1].comments, ['# the second pair of eyes']);
  assert.strictEqual(doc.nodes[1].prompt, 'hand-written \\d stays');
  doc.nodes[0].prompt = 'Say "hi".\nThen stop = now \\ done';
  const saved = serializeNexus(doc);
  assert.strictEqual(saved.split('\n').filter((l) => l.startsWith('# ODC NEXUS')).length, 1);
  assert.deepStrictEqual(headerGates(saved), ['npm test']);
  const again = parseNexus(saved);
  assert.deepStrictEqual(again.errors, []);
  assert.deepStrictEqual(again.doc, doc);
  assert.strictEqual(serializeNexus(again.doc), saved);
});
