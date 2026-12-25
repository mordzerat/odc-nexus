'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { collectGitState, analyzeGitState, applyRecovery } = require('../dist/core/git-recovery.js');

/**
 * @sps test.fakeRunner
 * @what Build a fake runner from a response map; records every invocation.
 * @params {Object<string, {code: number, stdout: string}>} responses - Command → result map.
 * @sideEffects none
 * @returns {{run: Function, calls: string[]}} Runner and recorded command lines.
 */
function fakeRunner(responses) {
  const calls = [];
  // @sps test.fakeRunner.run
  // @what Look up a command in the response map (unknown commands fail).
  // @params {string} cwd - Working directory (ignored).
  // @params {string[]} args - Git arguments.
  // @sideEffects Records the invocation.
  // @returns {{code: number, stdout: string}} The mapped result or a failure.
  const run = (cwd, args) => {
    calls.push(args.join(' '));
    const key = args.join(' ');
    if (responses[key]) return responses[key];
    return { code: 1, stdout: '' };
  };
  return { run, calls };
}

const REPO_BASE = {
  'rev-parse --is-inside-work-tree': { code: 0, stdout: 'true\n' },
  'rev-parse --short HEAD': { code: 0, stdout: 'abc1234\n' },
  'rev-parse --abbrev-ref HEAD': { code: 0, stdout: 'master\n' },
  'branch --format=%(refname:short)': { code: 0, stdout: 'master\nnexus-task1\n' },
  'worktree list --porcelain': { code: 0, stdout: '' },
  'rev-parse --abbrev-ref --symbolic-full-name @{u}': { code: 1, stdout: '' },
};

/**
 * @sps test.gitRecoverySuite
 * @what Verify state collection, mismatch detection (prunable worktrees,
 * missing branches, broken links, detached HEAD, vanished upstream,
 * divergence), and safe fix execution with validation.
 * @sideEffects none
 * @returns {void}
 */
test('git-recovery: mismatch analysis and safe fixes', () => {
  // Non-repo short-circuits.
  const notRepo = collectGitState('/x', fakeRunner({}).run);
  assert.strictEqual(notRepo.isRepo, false);
  assert.deepStrictEqual(analyzeGitState(notRepo), []);

  // Clean repo: no findings.
  const clean = collectGitState('/repo', fakeRunner(REPO_BASE).run);
  assert.strictEqual(clean.isRepo, true);
  assert.strictEqual(clean.branch, 'master');
  assert.deepStrictEqual(analyzeGitState(clean, () => true), []);

  // Prunable worktree: registered but directory gone.
  const prunable = collectGitState('/repo', fakeRunner({
    ...REPO_BASE,
    'worktree list --porcelain': { code: 0, stdout: 'worktree /repo\nworktree /gone/wt1\nbranch refs/heads/nexus-task1\nHEAD abc12345\n' },
  }).run);
  // @sps test.gitRecoverySuite.repoProbe
  // @params {string} p - Path to probe (normalized to forward slashes).
  // @what Accept the main repo and its .git link as existing.
  // @sideEffects none
  // @returns {boolean} True for the main worktree paths.
  const repoProbe = (p) => { const n = p.replace(/\\/g, '/'); return n === '/repo' || n === '/repo/.git'; };
  let f = analyzeGitState(prunable, repoProbe);
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].kind, 'prunable-worktree');
  assert.deepStrictEqual(f[0].fix.command, ['worktree', 'prune']);
  assert.strictEqual(f[0].fix.destructive, false);

  // Missing branch: worktree dir exists but its branch is gone.
  const missing = collectGitState('/repo', fakeRunner({
    ...REPO_BASE,
    'worktree list --porcelain': { code: 0, stdout: 'worktree /repo\nworktree /repo/wt2\nbranch refs/heads/deleted-branch\nHEAD deadbeef\n' },
  }).run);
  f = analyzeGitState(missing, () => true);
  const mb = f.find((x) => x.kind === 'missing-branch');
  assert.ok(mb);
  assert.deepStrictEqual(mb.fix.command, ['branch', 'deleted-branch', 'deadbeef']);
  // Fix executes with validated args.
  const rec = fakeRunner({ 'branch deleted-branch deadbeef': { code: 0, stdout: '' } });
  assert.deepStrictEqual(applyRecovery('/repo', 'missing-branch', { branch: 'deleted-branch', head: 'deadbeef' }, rec.run), { ok: true });
  assert.deepStrictEqual(rec.calls, ['branch deleted-branch deadbeef']);
  // Invalid names are refused.
  assert.strictEqual(applyRecovery('/repo', 'missing-branch', { branch: '../evil', head: 'abc' }, fakeRunner({}).run).ok, false);
  assert.strictEqual(applyRecovery('/repo', 'missing-branch', { branch: 'ok', head: 'abc; rm' }, fakeRunner({}).run).ok, false);

  // Detached HEAD.
  const detached = collectGitState('/repo', fakeRunner({ ...REPO_BASE, 'rev-parse --abbrev-ref HEAD': { code: 0, stdout: 'HEAD\n' } }).run);
  f = analyzeGitState(detached, () => true);
  const dh = f.find((x) => x.kind === 'detached-head');
  assert.ok(dh);
  assert.strictEqual(dh.fix.command.length, 0); // guidance only
  assert.ok(dh.fix.guidance.includes('git switch -c'));

  // Upstream gone: branch config has merge but @{u} unresolvable.
  const gone = collectGitState('/repo', fakeRunner({
    ...REPO_BASE,
    'config --get branch.master.merge': { code: 0, stdout: 'refs/heads/master\n' },
  }).run);
  assert.strictEqual(gone.upstreamGone, true);
  f = analyzeGitState(gone, () => true);
  assert.ok(f.find((x) => x.kind === 'upstream-gone'));
  const upRec = fakeRunner({ 'branch --unset-upstream': { code: 0, stdout: '' } });
  assert.deepStrictEqual(applyRecovery('/repo', 'upstream-gone', {}, upRec.run), { ok: true });
  assert.deepStrictEqual(upRec.calls, ['branch --unset-upstream']);

  // Diverged: ahead and behind → info + manual guidance (never auto-run).
  const div = collectGitState('/repo', fakeRunner({
    ...REPO_BASE,
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': { code: 0, stdout: 'origin/master\n' },
    'rev-list --left-right --count origin/master...HEAD': { code: 0, stdout: '2\t3\n' },
  }).run);
  assert.strictEqual(div.ahead, 3);
  assert.strictEqual(div.behind, 2);
  f = analyzeGitState(div, () => true);
  const dv = f.find((x) => x.kind === 'diverged');
  assert.ok(dv);
  assert.strictEqual(dv.severity, 'info');
  assert.strictEqual(dv.fix.command.length, 0);
  assert.ok(dv.fix.guidance.includes('git rebase'));

  // Unsupported kinds refuse execution.
  assert.strictEqual(applyRecovery('/repo', 'diverged', {}, fakeRunner({}).run).ok, false);
});