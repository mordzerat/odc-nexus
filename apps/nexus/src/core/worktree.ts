/**
 * worktree.ts — Worktree-per-task isolation (FOUNDATION.MD §4.3).
 * Worktrees are created inside the app's own data directory so nothing is
 * written outside the application (apps/nexus/SECURITY.md §4). Only local
 * git commands are used; no network git operations ever.
 */
import { spawnSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { scopedChildEnv } from './child-env';

/** A parsed git worktree entry. */
export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
}

/** Injectable runner so tests never invoke real git. */
export type WorktreeRunner = (cwd: string, args: string[]) => { code: number; stdout: string };

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * @sps worktree.defaultRunner
 * @what Run a local git command without a shell and capture stdout.
 * @params {string} cwd - Working directory.
 * @params {string[]} args - Git arguments (local commands only).
 * @sideEffects Spawns the git executable as a child process with the scoped allow-listed environment (G7).
 * @returns {{code: number, stdout: string}} Exit code and standard output.
 */
export function defaultRunner(cwd: string, args: string[]): { code: number; stdout: string } {
  const res = spawnSync('git', args, { cwd, shell: false, windowsHide: true, timeout: 30000, env: scopedChildEnv() });
  if (res.error) return { code: 127, stdout: '' };
  return { code: res.status ?? 1, stdout: (res.stdout || '').toString() };
}

/**
 * @sps worktree.worktreesRoot
 * @what Resolve the app-internal root directory that holds task worktrees.
 * @params none
 * @sideEffects none
 * @returns {string} Absolute path <app>/data/worktrees.
 */
export function worktreesRoot(): string {
  return path.resolve(__dirname, '..', '..', 'data', 'worktrees');
}

/**
 * @sps worktree.listWorktrees
 * @what List worktrees of a repository via `git worktree list --porcelain`.
 * @params {string} cwd - Repository directory.
 * @params {WorktreeRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs the runner (spawns git by default).
 * @returns {WorktreeInfo[]} Parsed worktree entries (empty when not a repo or on failure).
 */
export function listWorktrees(cwd: string, run: WorktreeRunner = defaultRunner): WorktreeInfo[] {
  const res = run(cwd, ['worktree', 'list', '--porcelain']);
  if (res.code !== 0) return [];
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length).trim() };
      out.push(cur);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim().slice(0, 8);
    }
  }
  return out;
}

/**
 * @sps worktree.createWorktree
 * @what Create a task worktree on branch nexus-<name> under the app data dir.
 * @params {string} cwd - Repository directory.
 * @params {string} name - Task name (sanitized; alphanumeric, dash, underscore).
 * @params {string} [base] - Base ref to branch from (default: current HEAD).
 * @params {WorktreeRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @params {string} [root] - Worktrees root (defaults to the app data dir).
 * @sideEffects Creates directories and runs `git worktree add`.
 * @returns {{ok: boolean, path?: string, branch?: string, error?: string}} Result.
 */
export function createWorktree(cwd: string, name: string, base?: string,
  run: WorktreeRunner = defaultRunner, root?: string): { ok: boolean; path?: string; branch?: string; error?: string } {
  if (!SAFE_NAME_RE.test(name)) return { ok: false, error: 'invalid worktree name' };
  const rootDir = root || worktreesRoot();
  const target = path.join(rootDir, name);
  const branch = 'nexus-' + name;
  try { fs.mkdirSync(rootDir, { recursive: true }); } catch (e) { return { ok: false, error: String(e) }; }
  const args = ['worktree', 'add', '-b', branch, target];
  if (base) args.push(base);
  const res = run(cwd, args);
  if (res.code !== 0) return { ok: false, error: res.stdout.trim() || 'git worktree add failed' };
  return { ok: true, path: target, branch };
}

/**
 * @sps worktree.removeWorktree
 * @what Remove a task worktree (force) from the app data dir.
 * @params {string} cwd - Repository directory.
 * @params {string} name - Task name (sanitized).
 * @params {WorktreeRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @params {string} [root] - Worktrees root (defaults to the app data dir).
 * @sideEffects Runs `git worktree remove --force`; deletes the worktree directory.
 * @returns {{ok: boolean, error?: string}} Result.
 */
export function removeWorktree(cwd: string, name: string,
  run: WorktreeRunner = defaultRunner, root?: string): { ok: boolean; error?: string } {
  if (!SAFE_NAME_RE.test(name)) return { ok: false, error: 'invalid worktree name' };
  const target = path.join(root || worktreesRoot(), name);
  const res = run(cwd, ['worktree', 'remove', '--force', target]);
  if (res.code !== 0) return { ok: false, error: res.stdout.trim() || 'git worktree remove failed' };
  return { ok: true };
}

/** Conservative git-branch-safe pattern for `.nexus` worktree attributes. */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

/**
 * @sps worktree.isValidBranch
 * @what Check a branch name against a conservative git-safe subset, so only
 *       sane branch names are persisted in `.nexus` trees or used for worktrees.
 * @params {string} name - Branch name to check.
 * @sideEffects none
 * @returns {boolean} True when the name is safe to persist and use as a branch.
 */
export function isValidBranch(name: string): boolean {
  if (!BRANCH_RE.test(name)) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  return name.split('/').every((p) => p.length > 0 && !p.startsWith('.') && !p.endsWith('.lock'));
}

/**
 * @sps worktree.resolveWorktree
 * @what Resolve a branch name to its worktree directory: first the app data-dir
 *       convention (`nexus-<name>` worktrees created by createWorktree), then
 *       the repository's own worktree list. Read-only.
 * @params {string} cwd - Repository directory.
 * @params {string} branch - Branch name recorded on a tree node.
 * @params {WorktreeRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @params {string} [root] - Worktrees root override (tests; defaults to the app data dir).
 * @sideEffects none (existence check plus a local git list command).
 * @returns {string | null} The worktree path, or null when the branch has no worktree.
 */
export function resolveWorktree(cwd: string, branch: string,
  run: WorktreeRunner = defaultRunner, root?: string): string | null {
  const base = root || worktreesRoot();
  const dirName = branch.startsWith('nexus-') ? branch.slice('nexus-'.length) : branch;
  const candidate = path.join(base, dirName);
  if (fs.existsSync(candidate)) return candidate;
  for (const w of listWorktrees(cwd, run)) {
    if (w.branch === branch) return w.path;
  }
  return null;
}