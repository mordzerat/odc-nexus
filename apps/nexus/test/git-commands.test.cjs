'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { commitAll, push, diffFile, initRepo } = require('../dist/core/git-commands.js');

/**
 * @sps test.gitCommandsSuite
 * @what Verify the owner-confirmed git write commands with an injected runner:
 *       commit staging order, message validation, push failure honesty, and
 *       the diff path guard (owner Q4).
 * @sideEffects none
 * @returns {void}
 */
test('git-commands: commit, push, diff', () => {
  const calls = [];
  // @sps test.recordingRunner
  // @what Fake git runner recording calls and scripting per-argument responses.
  // @params {string} cwd - Working directory (recorded).
  // @params {string[]} args - Git arguments (recorded).
  // @sideEffects Appends to calls.
  // @returns {{code: number, stdout: string}} Scripted result.
  const runner = (cwd, args) => {
    calls.push({ cwd, args });
    if (args[0] === 'commit' && args[2] === 'boom') return { code: 1, stdout: 'nothing to commit' };
    if (args[0] === 'push') return { code: 128, stdout: 'fatal: no configured remote' };
    return { code: 0, stdout: 'ok' };
  };

  // Commit: add -A first, then commit -m <message>; message is trimmed.
  let r = commitAll('/repo', '  my message  ', runner);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(calls[0].args, ['add', '-A']);
  assert.deepStrictEqual(calls[1].args, ['commit', '-m', 'my message']);
  assert.strictEqual(calls[0].cwd, '/repo');

  // Empty messages are refused before any git call.
  calls.length = 0;
  r = commitAll('/repo', '   ', runner);
  assert.strictEqual(r.ok, false);
  assert.ok(r.output.includes('must not be empty'));
  assert.strictEqual(calls.length, 0);

  // A failing commit surfaces git's output honestly.
  r = commitAll('/repo', 'boom', runner);
  assert.strictEqual(r.ok, false);
  assert.ok(r.output.includes('nothing to commit'));

  // Push: single git push call; failure output is passed through.
  calls.length = 0;
  r = push('/repo', runner);
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(calls[0].args, ['push']);
  assert.ok(r.output.includes('no configured remote'));

  // Diff: read-only diff against HEAD for the given path.
  calls.length = 0;
  r = diffFile('/repo', 'src/x.ts', runner);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(calls[0].args, ['diff', 'HEAD', '--', 'src/x.ts']);

  // Path traversal is refused.
  calls.length = 0;
  r = diffFile('/repo', '../../etc/passwd', runner);
  assert.strictEqual(r.ok, false);
  assert.ok(r.output.includes('invalid path'));
  assert.strictEqual(calls.length, 0);
  r = diffFile('/repo', '', runner);
  assert.strictEqual(r.ok, false);
  r = diffFile('/repo', 'C' + ':/elsewhere/x', runner);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(calls.length, 0, 'an absolute path never reaches git');
});

/**
 * @sps test.gitDiffNewFile
 * @what Verify that a file git does not know yet is shown as additions, an unchanged tracked file as nothing, and that
 *       a repository is only created where there is none.
 * @sideEffects none
 * @returns {void}
 */
test('git-commands: new files and new repositories', () => {
  // @sps test.gitDiffNewFile.fake
  // @what Build a runner that answers from a table and records what was asked.
  // @params {Record<string, {code: number, stdout: string}>} table - Answers by joined arguments.
  // @params {string[]} asked - Receives the joined arguments.
  // @sideEffects none (the returned runner mutates asked).
  // @returns {(cwd: string, args: string[]) => {code: number, stdout: string}} The runner.
  const fake = (table, asked = []) => (cwd, args) => { asked.push(args.join(' ')); return table[args.join(' ')] || { code: 0, stdout: '' }; };
  const added = '@@ -0,0 +1 @@\n+hello\n';
  assert.deepStrictEqual(diffFile('/repo', 'new.txt', fake({ 'diff --no-index -- /dev/null new.txt': { code: 1, stdout: added } })), { ok: true, output: added });
  const asked = [];
  assert.deepStrictEqual(diffFile('/repo', 'old.txt', fake({ 'ls-files -- old.txt': { code: 0, stdout: 'old.txt\n' } }, asked)), { ok: true, output: '' });
  assert.ok(!asked.some((a) => a.includes('--no-index')), 'an unchanged file is not shown as new');

  const made = [];
  assert.strictEqual(initRepo('/plain', fake({ 'rev-parse --is-inside-work-tree': { code: 128, stdout: '' } }, made)).ok, true);
  assert.ok(made.includes('init'));
  const kept = [];
  assert.strictEqual(initRepo('/repo', fake({ 'rev-parse --is-inside-work-tree': { code: 0, stdout: 'true\n' } }, kept)).ok, false);
  assert.ok(!kept.includes('init'));
});
const { listBranches, createBranch, switchBranch, uncommittedCount, redactUrl } = require('../dist/core/git-commands.js');
const { getGitStatus } = require('../dist/core/git-status.js');

/**
 * @sps test.gitBranchesSuite
 * @what Verify owner Q10b branch commands with a scripted runner: listing, name
 *       validation, duplicate refusal, the clean-tree rule for switching (no
 *       stash/discard), create-and-switch, and credential redaction of remotes.
 * @sideEffects none
 * @returns {void}
 */
test('git-commands: branches and remotes (Q10b)', () => {
  let dirty = '';
  const calls = [];
  // @sps test.branchRunner
  // @what Fake git runner for branch commands with a toggleable dirty tree.
  // @params {string} cwd - Working directory (ignored).
  // @params {string[]} args - Git arguments (recorded).
  // @sideEffects Appends to calls.
  // @returns {{code: number, stdout: string}} Scripted result.
  const run = (cwd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'rev-parse') return { code: 0, stdout: 'main\n' };
    if (args[0] === 'for-each-ref') return { code: 0, stdout: 'main\nfeature/x\n' };
    if (args[0] === 'status') return { code: 0, stdout: dirty };
    return { code: 0, stdout: '' };
  };
  assert.deepStrictEqual(listBranches('/r', run), { ok: true, current: 'main', branches: ['feature/x', 'main'] });
  assert.strictEqual(listBranches('/r', () => ({ code: 128, stdout: '' })).ok, false);

  assert.strictEqual(createBranch('/r', 'bad..name', false, run).ok, false);
  assert.match(createBranch('/r', 'main', false, run).output, /already exists/);
  calls.length = 0;
  assert.strictEqual(createBranch('/r', 'feat/new', false, run).ok, true);
  assert.ok(calls.includes('branch feat/new'));
  calls.length = 0;
  assert.strictEqual(createBranch('/r', 'feat/new', true, run).ok, true);
  assert.ok(calls.includes('switch -c feat/new'));

  assert.match(switchBranch('/r', 'nope', run).output, /no local branch/);
  assert.match(switchBranch('/r', 'main', run).output, /already on/);
  calls.length = 0;
  assert.strictEqual(switchBranch('/r', 'feature/x', run).ok, true);
  assert.ok(calls.includes('switch feature/x'));

  // Clean-tree rule: dirty work blocks switching (and create-and-switch) and nothing else runs.
  dirty = ' M a.txt\n?? b.txt\n';
  assert.strictEqual(uncommittedCount('/r', run), 2);
  calls.length = 0;
  const sw = switchBranch('/r', 'feature/x', run);
  assert.strictEqual(sw.ok, false);
  assert.match(sw.output, /2 uncommitted/);
  assert.ok(!calls.some((c) => c.startsWith('switch') || c.startsWith('stash') || c.startsWith('checkout')));
  assert.strictEqual(createBranch('/r', 'other', true, run).ok, false);
  assert.strictEqual(uncommittedCount('/r', () => ({ code: 1, stdout: '' })), 1);

  // Remotes: credentials never shown.
  assert.strictEqual(redactUrl('https://user:tok@github.com/o/r.git'), 'https://***@github.com/o/r.git');
  assert.strictEqual(redactUrl('git@github.com:o/r.git'), 'git@github.com:o/r.git');
  // @sps test.statusRunner
  // @what Fake runner for getGitStatus returning a remote URL with credentials.
  // @params {string} cwd - Working directory (ignored).
  // @params {string[]} args - Git arguments.
  // @sideEffects none
  // @returns {{code: number, stdout: string}} Scripted result.
  const statusRun = (cwd, args) => {
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { code: 0, stdout: 'true' };
    if (args[0] === 'remote') return { code: 0, stdout: 'origin\thttps://u:secret@host/r.git (fetch)\n' };
    return { code: 0, stdout: '' };
  };
  const st = getGitStatus('/r', statusRun);
  assert.ok(st.remotes.length === 1 && !st.remotes[0].includes('secret') && st.remotes[0].includes('***@host'));
});
