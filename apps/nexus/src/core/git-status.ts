/**
 * git-status.ts — Read-only git state for the Git Control panel
 * (FOUNDATION.MD §4.3). Only local git commands are used; network git
 * operations (push/pull/fetch/clone) are never invoked here.
 */
import { spawnSync } from 'child_process';
import { scopedChildEnv } from './child-env';

/** Snapshot of a repository's git state. */
export interface GitStatus {
  ok: boolean;
  isRepo: boolean;
  branch?: string;
  changes: string[];
  commits: string[];
  remotes: string[];
  error?: string;
}

/** Injectable runner so tests never invoke real git. */
export type GitRunner = (cwd: string, args: string[]) => { code: number; stdout: string };

/**
 * @sps gitStatus.defaultRunner
 * @what Run a local git command without a shell and capture stdout.
 * @params {string} cwd - Working directory.
 * @params {string[]} args - Git arguments (local commands only).
 * @sideEffects Spawns the git executable as a child process with the scoped allow-listed environment (G7).
 * @returns {{code: number, stdout: string}} Exit code and standard output.
 */
export function defaultRunner(cwd: string, args: string[]): { code: number; stdout: string } {
  const res = spawnSync('git', args, { cwd, shell: false, windowsHide: true, timeout: 15000, env: scopedChildEnv() });
  if (res.error) return { code: 127, stdout: '' };
  return { code: res.status ?? 1, stdout: (res.stdout || '').toString() };
}

/**
 * @sps gitStatus.getGitStatus
 * @what Collect branch, working-tree changes, recent commits, and remotes (credentials in URLs redacted) for a folder.
 * @params {string} cwd - Repository (or any) folder to inspect.
 * @params {GitRunner} [run=defaultRunner] - Runner implementation (injectable for tests).
 * @sideEffects Runs the runner (spawns git when the default is used); reads nothing else.
 * @returns {GitStatus} The status snapshot; ok=false with an error when the folder is not a repository.
 */
export function getGitStatus(cwd: string, run: GitRunner = defaultRunner): GitStatus {
  const probe = run(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || !probe.stdout.includes('true')) {
    return { ok: true, isRepo: false, changes: [], commits: [], remotes: [] };
  }
  const branchRes = run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // Every new file by itself instead of only its folder, and names as they are;
  // where that list is too long to read at once, git's shorter one.
  const everyFile = run(cwd, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all']);
  const statusRes = everyFile.code === 0 ? everyFile : run(cwd, ['status', '--porcelain']);
  const logRes = run(cwd, ['log', '--oneline', '-n', '5']);
  const remoteRes = run(cwd, ['remote', '-v']);
  // @sps gitStatus.getGitStatus.lines
  // @what Split runner output into trimmed non-empty lines.
  // @params {string} s - Raw command output.
  // @sideEffects none
  // @returns {string[]} Trimmed non-empty lines.
  const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return {
    ok: true,
    isRepo: true,
    branch: branchRes.code === 0 ? lines(branchRes.stdout)[0] : undefined,
    changes: statusRes.code === 0 ? lines(statusRes.stdout) : [],
    commits: logRes.code === 0 ? lines(logRes.stdout) : [],
    // Review 2026-12-11: never surface credentials embedded in remote URLs.
    remotes: remoteRes.code === 0 ? lines(remoteRes.stdout).map((l) => l.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/i, '$1***@')) : [],
  };
}

/**
 * @sps gitStatus.changedPaths
 * @what Extract working-tree file paths from porcelain status lines:
 * strips the status token, resolves renames to their target, removes
 * quoting, and de-duplicates.
 * @params {string[]} changes - Raw porcelain status lines.
 * @sideEffects none
 * @returns {string[]} Repository-relative paths, in status order.
 */
export function changedPaths(changes: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of changes) {
    let rest = (line ?? '').replace(/^[ACDMRTU!?]{1,2}\s+/, '');
    if (rest.includes(' -> ')) rest = rest.slice(rest.lastIndexOf(' -> ') + 4);
    rest = rest.replace(/^"+|"+$/g, '');
    if (rest && !seen.has(rest)) { seen.add(rest); out.push(rest); }
  }
  return out;
}