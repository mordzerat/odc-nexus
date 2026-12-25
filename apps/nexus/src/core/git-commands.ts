/**
 * git-commands.ts — Owner-confirmed git write commands (owner Q4: Git
 * commit/push UI, FOUNDATION §4.3). Review happens through the changes list
 * and per-file diffs; **Commit all** stages every change and commits with the
 * owner's message; **Push** uses the repository's configured remote.
 *
 * Disclosure (FOUNDATION D6, same principle): `git push` network traffic
 * belongs to the system git executable — it is NOT filtered by the Nexus
 * egress layer. The UI discloses this at confirmation time. Only local,
 * owner-confirmed commands run here; nothing pushes automatically.
 *
 * Branches and remotes (owner Q10b, 2026-12-11; FOUNDATION §4.3): list local
 * branches, create a branch (optionally switching to it), switch branches
 * (refused while the working tree has uncommitted changes — nothing is
 * stashed, carried, or discarded), and list remotes read-only with any
 * credentials in their URLs redacted. Adding/removing remotes is not offered.
 */
import { spawnSync } from 'child_process';
import { scopedChildEnv } from './child-env';
import { isValidBranch } from './worktree';

/** Injectable runner so tests never invoke real git. */
export type GitRunner = (cwd: string, args: string[]) => { code: number; stdout: string };

/**
 * @sps gitCommands.defaultRunner
 * @what Run a local git command without a shell and capture stdout (scoped
 *       allow-listed environment, G7).
 * @params {string} cwd - Working directory.
 * @params {string[]} args - Git arguments.
 * @sideEffects Spawns the git executable as a child process.
 * @returns {{code: number, stdout: string}} Exit code and standard output.
 */
export function defaultRunner(cwd: string, args: string[]): { code: number; stdout: string } {
  const res = spawnSync('git', args, { cwd, shell: false, windowsHide: true, timeout: 30000, env: scopedChildEnv() });
  if (res.error) return { code: 127, stdout: '' };
  return { code: res.status ?? 1, stdout: (res.stdout || '').toString() };
}

/** Outcome of a write command. */
export interface GitWriteResult {
  ok: boolean;
  output: string;
}

/**
 * @sps gitCommands.commitAll
 * @what Stage every change and commit it with the owner's message (owner
 *       confirmation happens in the UI). The message is required; a failed
 *       `git add` never reaches `git commit`.
 * @params {string} cwd - Repository directory.
 * @params {string} message - Commit message (trimmed; must be non-empty).
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git add -A` and `git commit -m` in cwd.
 * @returns {GitWriteResult} Success plus captured output.
 */
export function commitAll(cwd: string, message: string, run: GitRunner = defaultRunner): GitWriteResult {
  const msg = (message ?? '').trim();
  if (!msg) return { ok: false, output: 'commit message must not be empty' };
  const add = run(cwd, ['add', '-A']);
  if (add.code !== 0) return { ok: false, output: add.stdout || 'git add failed' };
  const commit = run(cwd, ['commit', '-m', msg]);
  return { ok: commit.code === 0, output: commit.stdout || (commit.code === 0 ? '' : 'git commit failed') };
}

/**
 * @sps gitCommands.push
 * @what Push the current branch to the configured remote — only ever from an
 *       explicit owner-confirmed UI action (owner Q4). Never automatic.
 * @params {string} cwd - Repository directory.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git push` in cwd (network traffic of the system git,
 *   not filtered by Nexus — see the module header).
 * @returns {GitWriteResult} Success plus captured output.
 */
export function push(cwd: string, run: GitRunner = defaultRunner): GitWriteResult {
  const res = run(cwd, ['push']);
  return { ok: res.code === 0, output: res.stdout || (res.code === 0 ? '' : 'git push failed (is a remote with an upstream configured?)') };
}

/**
 * @sps gitCommands.diffFile
 * @what Read-only diff of one workspace-relative path against HEAD — the
 *       review surface for the commit decision (owner Q4). A file git does not
 *       know yet is shown as all additions. Absolute paths and paths with '..'
 *       are refused.
 * @params {string} cwd - Repository directory.
 * @params {string} filePath - Workspace-relative path.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git diff HEAD -- <path>` in cwd, and for an empty result `git ls-files` and `git diff --no-index` (read-only).
 * @returns {GitWriteResult} Success plus the diff text.
 */
export function diffFile(cwd: string, filePath: string, run: GitRunner = defaultRunner): GitWriteResult {
  const p = (filePath ?? '').trim();
  if (!p || p.includes('..') || /^([\\/]|[A-Za-z]:)/.test(p)) return { ok: false, output: 'invalid path' };
  const res = run(cwd, ['diff', 'HEAD', '--', p]);
  if (res.code === 0 && res.stdout) return { ok: true, output: res.stdout };
  if (!run(cwd, ['ls-files', '--', p]).stdout.trim()) {
    const fresh = run(cwd, ['diff', '--no-index', '--', '/dev/null', p]);
    if (fresh.stdout) return { ok: true, output: fresh.stdout };
  }
  return { ok: res.code === 0, output: res.stdout };
}

/**
 * @sps gitCommands.initRepo
 * @what Start version history in a folder that has none — only from an explicit owner action. A folder that already
 *       belongs to a repository is left alone.
 * @params {string} cwd - The folder.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git rev-parse` and `git init` in cwd (local only; creates the .git folder, commits nothing).
 * @returns {GitWriteResult} Success plus captured output.
 */
export function initRepo(cwd: string, run: GitRunner = defaultRunner): GitWriteResult {
  if (run(cwd, ['rev-parse', '--is-inside-work-tree']).stdout.includes('true')) return { ok: false, output: 'this folder already belongs to a git repository' };
  const res = run(cwd, ['init']);
  return { ok: res.code === 0, output: res.stdout || (res.code === 0 ? '' : 'git init failed (is git installed?)') };
}

/** Local branches plus the checked-out one. */
export interface BranchList {
  ok: boolean;
  current: string;
  branches: string[];
  error?: string;
}

/**
 * @sps gitCommands.listBranches
 * @what List local branches (sorted by name) and the checked-out branch ('HEAD' when detached). Read-only.
 * @params {string} cwd - Repository directory.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git rev-parse --abbrev-ref HEAD` and `git for-each-ref` in cwd (read-only).
 * @returns {BranchList} Branches, current branch, ok=false with an error when git fails.
 */
export function listBranches(cwd: string, run: GitRunner = defaultRunner): BranchList {
  const head = run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const refs = run(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  if (head.code !== 0 || refs.code !== 0) return { ok: false, current: '', branches: [], error: 'not a git repository (or git unavailable)' };
  const branches = refs.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort();
  return { ok: true, current: head.stdout.trim(), branches };
}

/**
 * @sps gitCommands.createBranch
 * @what Create a local branch from the current HEAD, optionally switching to it (owner-confirmed in the UI). Refuses unsafe names (worktree isValidBranch rule) and existing branches; switching follows the same clean-tree rule as switchBranch.
 * @params {string} cwd - Repository directory.
 * @params {string} name - New branch name (trimmed).
 * @params {boolean} switchTo - Also check the new branch out.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git branch <name>` or `git switch -c <name>` in cwd (local only).
 * @returns {GitWriteResult} Success plus captured output or the refusal reason.
 */
export function createBranch(cwd: string, name: string, switchTo: boolean, run: GitRunner = defaultRunner): GitWriteResult {
  const n = (name ?? '').trim();
  if (!isValidBranch(n)) return { ok: false, output: `invalid branch name '${n}'` };
  const list = listBranches(cwd, run);
  if (!list.ok) return { ok: false, output: list.error ?? 'git failed' };
  if (list.branches.includes(n)) return { ok: false, output: `branch '${n}' already exists` };
  if (switchTo) {
    const dirty = uncommittedCount(cwd, run);
    if (dirty > 0) return { ok: false, output: `${dirty} uncommitted change(s) — commit them first; Nexus never stashes or discards work when switching` };
  }
  const res = run(cwd, switchTo ? ['switch', '-c', n] : ['branch', n]);
  return { ok: res.code === 0, output: res.stdout || (res.code === 0 ? `created '${n}'${switchTo ? ' and switched to it' : ''}` : 'git branch failed') };
}

/**
 * @sps gitCommands.switchBranch
 * @what Switch to an existing local branch (owner-confirmed in the UI). Refused when the name is unsafe or unknown, when it is already checked out, or when the working tree has uncommitted changes (nothing is stashed or discarded).
 * @params {string} cwd - Repository directory.
 * @params {string} name - Target local branch.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git switch <name>` in cwd (local only) after read-only checks.
 * @returns {GitWriteResult} Success plus captured output or the refusal reason.
 */
export function switchBranch(cwd: string, name: string, run: GitRunner = defaultRunner): GitWriteResult {
  const n = (name ?? '').trim();
  if (!isValidBranch(n)) return { ok: false, output: `invalid branch name '${n}'` };
  const list = listBranches(cwd, run);
  if (!list.ok) return { ok: false, output: list.error ?? 'git failed' };
  if (!list.branches.includes(n)) return { ok: false, output: `no local branch '${n}'` };
  if (list.current === n) return { ok: false, output: `already on '${n}'` };
  const dirty = uncommittedCount(cwd, run);
  if (dirty > 0) return { ok: false, output: `${dirty} uncommitted change(s) — commit them first; Nexus never stashes or discards work when switching` };
  const res = run(cwd, ['switch', n]);
  return { ok: res.code === 0, output: res.stdout || (res.code === 0 ? `switched to '${n}'` : 'git switch failed') };
}

/**
 * @sps gitCommands.uncommittedCount
 * @what Count porcelain status lines (staged, unstaged, and untracked changes). A failing status counts as 1 so callers refuse rather than proceed blind.
 * @params {string} cwd - Repository directory.
 * @params {GitRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs `git status --porcelain` in cwd (read-only).
 * @returns {number} Number of changed paths.
 */
export function uncommittedCount(cwd: string, run: GitRunner = defaultRunner): number {
  const res = run(cwd, ['status', '--porcelain']);
  if (res.code !== 0) return 1;
  return res.stdout.split(/\r?\n/).filter((l) => l.trim()).length;
}

/**
 * @sps gitCommands.redactUrl
 * @what Remove credentials from a remote URL before it is shown (`https://user:token@host/x` → `https://***@host/x`); scp-style and local URLs pass through.
 * @params {string} url - Remote URL as configured.
 * @sideEffects none
 * @returns {string} The URL with any userinfo replaced by `***`.
 */
export function redactUrl(url: string): string {
  return (url ?? '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, '$1***@');
}
