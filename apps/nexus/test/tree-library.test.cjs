'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { treeInfo } = require('../dist/core/tree-library.js');

/**
 * @sps test.treeInfoSuite
 * @what Verify what a tree file says about itself: every header line, the suggested loop setup, and the fallbacks for a file that says nothing.
 * @sideEffects none
 * @returns {void}
 */
test('tree-library: a tree describes itself in its header', () => {
  const info = treeInfo([
    '# title: Story',
    '# about: One chapter per pass.',
    '# example: A keeper gets letters.',
    '# files: story/',
    '# you: read the chapter',
    '# web: Look, Check',
    '# loop: tools=write pause=yes',
    '# gate: npm test',
    '[node A] runtime=default',
    '# title: not this one',
  ].join('\n'), 'story.nexus');
  assert.deepStrictEqual(info, {
    title: 'Story', about: 'One chapter per pass.', example: 'A keeper gets letters.', files: 'story/', web: ['Look', 'Check'], owner: 'read the chapter',
    loop: { tools: 'write', pause: true }, gates: ['npm test'],
  });
  const bare = treeInfo('# My notes\n# go here\nproject: MyTeam\n[node A] runtime=default', 'x.nexus');
  assert.deepStrictEqual([bare.title, bare.about, bare.loop], ['My Team', 'My notes go here', null]);
  assert.strictEqual(treeInfo('', 'my-first_tree.nexus').title, 'My first tree');
  assert.deepStrictEqual(treeInfo('# loop: tools=everything', 'x.nexus').loop, { tools: 'off', pause: false }, 'an unknown tools value suggests text only');
});
