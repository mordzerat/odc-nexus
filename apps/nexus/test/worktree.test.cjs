'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { scratchDir } = require('./scratch.cjs');
const { listWorktrees, createWorktree, removeWorktree } = require('../dist/core/worktree.js');

/**
 * @sps test.worktreeSuite
 * @what Verify worktree porcelain parsing, creation args, and name sanitization (fake runner only).
 * @sideEffects Creates a uniquely-named worktree root under the OS temp directory
 * (createWorktree mkdirs it before the fake runner is consulted) and removes it
 * after the assertions; writes nothing else outside the temp dir.
 * @returns {void}
 */
test('worktree: list, create, sanitize', () => {
  const porcelain = [
    'worktree /repo', 'HEAD abc123def456', 'branch refs/heads/master', '',
    'worktree /app/data/worktrees/task1', 'HEAD 789abc012345', 'branch refs/heads/nexus-task1', '',
  ].join('\n');
  const list = listWorktrees('/repo', () => ({ code: 0, stdout: porcelain }));
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[1].branch, 'nexus-task1');
  assert.strictEqual(list[1].head, '789abc01');

  const calls = [];
  // @sps test.worktreeSuite.fakeRun
  // @what Record invocations and always succeed.
  // @params {string} cwd - Working directory (recorded context).
  // @params {string[]} args - Git arguments (recorded).
  // @sideEffects Appends to the calls array.
  // @returns {{code: number, stdout: string}} Always-success result.
  const fakeRun = (cwd, args) => { calls.push(args.join(' ')); return { code: 0, stdout: '' }; };
  // Unique root under the OS temp dir: on Windows the former POSIX-style
  // literal resolved against the boot-drive root and wrote outside the repo
  // (portability policy: nothing outside the repository/app dir).
  const root = scratchDir('worktree');
  try {
    const created = createWorktree('/repo', 'task1', 'master', fakeRun, root);
    assert.strictEqual(created.ok, true);
    assert.strictEqual(created.branch, 'nexus-task1');
    assert.match(calls[0], /^worktree add -b nexus-task1 /);
    assert.ok(calls[0].endsWith(' master'));

    const removed = removeWorktree('/repo', 'task1', fakeRun, root);
    assert.strictEqual(removed.ok, true);
    assert.match(calls[1], /^worktree remove --force /);

    assert.strictEqual(createWorktree('/repo', '../evil', undefined, fakeRun, root).ok, false);
    assert.strictEqual(removeWorktree('/repo', 'a b', fakeRun, root).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * @sps test.worktreeBranch
 * @what Verify branch-name validation and branch→worktree resolution: the
 *       data-dir convention first, then the repository's porcelain list.
 * @sideEffects Creates and removes one temporary worktree root under the OS temp dir.
 * @returns {void}
 */
test('worktree: branch validation and resolution', () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const { isValidBranch, resolveWorktree } = require('../dist/core/worktree.js');
  assert.strictEqual(isValidBranch('nexus-task1'), true);
  assert.strictEqual(isValidBranch('feature/x'), true);
  assert.strictEqual(isValidBranch('../evil'), false);
  assert.strictEqual(isValidBranch('feat ure'), false);
  assert.strictEqual(isValidBranch('a..b'), false);
  assert.strictEqual(isValidBranch('feat.lock'), false);
  assert.strictEqual(isValidBranch('.hidden'), false);
  assert.strictEqual(isValidBranch(''), false);

  const root = scratchDir('wt-resolve');
  try {
    // data-dir convention: a nexus-<name> worktree directory exists on disk.
    fs.mkdirSync(path.join(root, 'task1'), { recursive: true });
    // @sps test.worktreeBranch.failRun
    // @params none
    // @what Runner that always fails, so git is never consulted.
    // @sideEffects none.
    // @returns {{code: number, stdout: string}} A failing result.
    const failRun = () => ({ code: 128, stdout: '' });
    assert.strictEqual(resolveWorktree('/repo', 'nexus-task1', failRun, root), path.join(root, 'task1'));
    // porcelain fallback: the branch is listed by git worktree list.
    const porcelain = ['worktree /elsewhere', 'HEAD abc123', 'branch refs/heads/feature/z', ''].join('\n');
    // @sps test.worktreeBranch.listRun
    // @params none
    // @what Runner returning a fixed porcelain worktree listing.
    // @sideEffects none.
    // @returns {{code: number, stdout: string}} The fixed porcelain output.
    const listRun = () => ({ code: 0, stdout: porcelain });
    assert.strictEqual(resolveWorktree('/repo', 'feature/z', listRun, root), '/elsewhere');
    // unknown branch with a failing git: null (graceful).
    assert.strictEqual(resolveWorktree('/repo', 'nexus-nope', failRun, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});