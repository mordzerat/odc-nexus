'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { getGitStatus, changedPaths } = require('../dist/core/git-status.js');

/**
 * @sps test.gitStatusSuite
 * @what Verify git status reading with an injected runner (never invokes real git).
 * @sideEffects none
 * @returns {void}
 */
test('git-status: injected runner', () => {
  const notRepo = getGitStatus('/somewhere', () => ({ code: 128, stdout: '' }));
  assert.strictEqual(notRepo.isRepo, false);

  const responses = {
    'rev-parse --is-inside-work-tree': { code: 0, stdout: 'true\n' },
    'rev-parse --abbrev-ref HEAD': { code: 0, stdout: 'master\n' },
    'status --porcelain': { code: 0, stdout: ' M src/a.ts\n?? new.txt\n' },
    'log --oneline -n 5': { code: 0, stdout: 'abc123 first\n' },
    'remote -v': { code: 0, stdout: 'origin\tsomeurl (fetch)\n' },
  };
  const st = getGitStatus('/repo', (cwd, args) => responses[args.join(' ')] || { code: 1, stdout: '' });
  assert.strictEqual(st.isRepo, true);
  assert.strictEqual(st.branch, 'master');
  assert.strictEqual(st.changes.length, 2);
  assert.strictEqual(st.commits[0], 'abc123 first');

  // New files are listed one by one; a list too long to read falls back to git's shorter one (above).
  const long = { ...responses, '-c core.quotePath=false status --porcelain --untracked-files=all': { code: 0, stdout: '?? site/a.html\n?? site/b.css\n' } };
  assert.deepStrictEqual(getGitStatus('/repo', (cwd, args) => long[args.join(' ')] || { code: 1, stdout: '' }).changes, ['?? site/a.html', '?? site/b.css']);
});

/**
 * @sps test.changedPathsSuite
 * @what Verify porcelain line parsing: token stripping, rename targets,
 * quote removal, and de-duplication.
 * @sideEffects none
 * @returns {void}
 */
test('git-status: changed path extraction', () => {
  assert.deepStrictEqual(changedPaths(['M src/a.ts', '?? new.txt', 'A  added.ts']),
    ['src/a.ts', 'new.txt', 'added.ts']);
  // Renames resolve to the target path.
  assert.deepStrictEqual(changedPaths(['R  old.ts -> dir/new.ts']), ['dir/new.ts']);
  // Merge conflicts and changed file types have codes of their own.
  assert.deepStrictEqual(changedPaths(['UU both.ts', 'T link']), ['both.ts', 'link']);
  // Quoted paths lose their quotes.
  assert.deepStrictEqual(changedPaths(['M "weird name.ts"']), ['weird name.ts']);
  // Duplicates collapse; empty input is safe.
  assert.deepStrictEqual(changedPaths(['M a.ts', 'M a.ts', '']), ['a.ts']);
  assert.deepStrictEqual(changedPaths([]), []);
});