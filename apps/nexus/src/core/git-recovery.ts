/**
 * git-recovery.ts — Advanced git mismatch recovery (FOUNDATION.MD §4.3
 * "mismatch recovery", §5 Phase 3 item 4). Detects divergences between
 * the app's expectations and real git state — prunable worktrees, worktrees
 * on deleted branches, detached HEAD, vanished upstreams, diverged branches,
 * broken worktree links — and offers guided, **safe** fixes. Only local git
 * commands are ever run; destructive operations (reset --hard, pull/rebase,
 * push) are never executed here — they surface as manual guidance.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { WorktreeInfo, listWorktrees } from './worktree';
import { scopedChildEnv } from './child-env';

/** Injectable runner (same shape as worktree.ts — tests never invoke real git). */
export type RecoveryRunner = (cwd: string, args: string[]) => { code: number; stdout: string };

/** A snapshot of the repository state used for mismatch analysis. */
export interface GitStateSnapshot {
  isRepo: boolean;
  /** Current branch name; null when HEAD is detached. */
  branch: string | null;
  /** Short HEAD commit id. */
  head: string | null;
  worktrees: WorktreeInfo[];
  /** Local branch names. */
  branches: string[];
  /** Upstream ref (e.g. 'origin/master') when resolvable. */
  upstream: string | null;
  /** Upstream configured in branch config but the tracking ref is gone. */
  upstreamGone: boolean;
  /** Commits ahead of / behind the upstream. */
  ahead: number;
  behind: number;
}

/** Kinds of mismatch the analyzer can detect. */
export type FindingKind =
  | 'prunable-worktree'
  | 'missing-branch'
  | 'broken-worktree-link'
  | 'detached-head'
  | 'upstream-gone'
  | 'diverged';

/** A guided fix attached to a finding. */
export interface RecoveryFix {
  /** Human label for the fix action. */
  label: string;
  /** Local git command to run (empty = manual guidance only). */
  command: string[];
  /** Parameters for applyRecovery (e.g. branch/head for a recreated branch). */
  params?: Record<string, string>;
  /** True when the fix can discard data (UI must require confirmation; never auto-run). */
  destructive: boolean;
  /** Manual guidance text when no command is provided. */
  guidance?: string;
}

/** One detected mismatch. */
export interface RecoveryFinding {
  kind: FindingKind;
  severity: 'info' | 'warn' | 'error';
  detail: string;
  fix: RecoveryFix;
}

/** Conservative branch-name guard (no shell metacharacters, no '..'). */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/;

/**
 * @sps gitRecovery.defaultRunner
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
 * @sps gitRecovery.collectGitState
 * @what Gather the repository state needed for mismatch analysis using
 * local git commands only (no network operations).
 * @params {string} cwd - Repository directory.
 * @params {RecoveryRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs the runner (spawns git by default); checks worktree directories on disk.
 * @returns {GitStateSnapshot} The state snapshot.
 */
export function collectGitState(cwd: string, run: RecoveryRunner = defaultRunner): GitStateSnapshot {
  const probe = run(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || !probe.stdout.includes('true')) {
    return { isRepo: false, branch: null, head: null, worktrees: [], branches: [], upstream: null, upstreamGone: false, ahead: 0, behind: 0 };
  }
  const headRes = run(cwd, ['rev-parse', '--short', 'HEAD']);
  const branchRes = run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
  const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : null; // 'HEAD' ⇒ detached
  const branches = run(cwd, ['branch', '--format=%(refname:short)'])
    .stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const upstreamRes = run(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : null;
  // Upstream configured but tracking ref gone?
  let upstreamGone = false;
  if (!upstream && branch) {
    const cfgRes = run(cwd, ['config', '--get', `branch.${branch}.merge`]);
    upstreamGone = cfgRes.code === 0 && !!cfgRes.stdout.trim();
  }
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = run(cwd, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    const m = /(\d+)\s+(\d+)/.exec(counts.stdout);
    if (m) { behind = Number(m[1]); ahead = Number(m[2]); }
  }
  const worktrees = listWorktrees(cwd, run);
  return {
    isRepo: true,
    branch,
    head: headRes.code === 0 ? headRes.stdout.trim().slice(0, 8) : null,
    worktrees,
    branches,
    upstream,
    upstreamGone,
    ahead,
    behind,
  };
}

/**
 * @sps gitRecovery.analyzeGitState
 * @what Detect mismatches in a repository snapshot and attach safe guided
 * fixes. Destructive recovery is never proposed as an auto-run command.
 * @params {GitStateSnapshot} state - The snapshot to analyze.
 * @params {(p: string) => boolean} [dirExists=fs.existsSync] - Directory probe (injectable for tests).
 * @sideEffects none
 * @returns {RecoveryFinding[]} Findings, most severe first.
 */
export function analyzeGitState(state: GitStateSnapshot, dirExists: (p: string) => boolean = fs.existsSync): RecoveryFinding[] {
  const findings: RecoveryFinding[] = [];
  if (!state.isRepo) return findings;
  // Worktrees whose directory is gone: prune the registration.
  for (const wt of state.worktrees) {
    if (!dirExists(wt.path)) {
      findings.push({
        kind: 'prunable-worktree',
        severity: 'warn',
        detail: `worktree directory missing: ${wt.path}${wt.branch ? ` (branch ${wt.branch})` : ''}`,
        fix: { label: 'Prune worktree registrations', command: ['worktree', 'prune'], destructive: false },
      });
    } else if (!dirExists(path.join(wt.path, '.git'))) {
      // Directory exists but the .git link file is gone: repair the link.
      findings.push({
        kind: 'broken-worktree-link',
        severity: 'error',
        detail: `worktree .git link missing: ${wt.path}`,
        fix: { label: 'Repair worktree links', command: ['worktree', 'repair'], destructive: false },
      });
    } else if (wt.branch && !state.branches.includes(wt.branch)) {
      // Worktree references a branch that no longer exists locally.
      findings.push({
        kind: 'missing-branch',
        severity: 'warn',
        detail: `worktree ${wt.path} references branch '${wt.branch}' which no longer exists${wt.head ? ` (was at ${wt.head})` : ''}`,
        fix: {
          label: 'Recreate branch at recorded head',
          command: ['branch', wt.branch, wt.head ?? 'HEAD'],
          params: { branch: wt.branch, head: wt.head ?? 'HEAD' },
          destructive: false,
        },
      });
    }
  }
  // Detached HEAD.
  if (!state.branch) {
    findings.push({
      kind: 'detached-head',
      severity: 'warn',
      detail: 'HEAD is detached' + (state.head ? ` at ${state.head}` : ''),
      fix: { label: 'Create recovery branch', command: [], destructive: false, guidance: 'Run: git switch -c <new-branch> (keeps your current changes).' },
    });
  }
  // Upstream configured but tracking ref gone.
  if (state.upstreamGone) {
    findings.push({
      kind: 'upstream-gone',
      severity: 'warn',
      detail: `branch '${state.branch ?? '?'}' has an upstream configured that no longer exists`,
      fix: { label: 'Clear upstream tracking', command: ['branch', '--unset-upstream'], destructive: false },
    });
  }
  // Diverged from upstream: manual rebase guidance (network op — never auto-run).
  if (state.ahead > 0 && state.behind > 0) {
    findings.push({
      kind: 'diverged',
      severity: 'info',
      detail: `branch '${state.branch ?? '?'}' diverged from ${state.upstream}: ${state.ahead} ahead, ${state.behind} behind`,
      fix: {
        label: 'Manual rebase guidance',
        command: [],
        destructive: false,
        guidance: 'Divergence involves network sync. Review first, then run: git fetch, git rebase (or git merge), and resolve conflicts manually.',
      },
    });
  }
  const rank = { error: 0, warn: 1, info: 2 } as const;
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/**
 * @sps gitRecovery.applyRecovery
 * @what Execute one safe recovery command. Only the known local,
 * non-destructive operations are accepted; anything else is refused.
 * @params {string} cwd - Repository directory.
 * @params {FindingKind} kind - The finding kind being fixed.
 * @params {Record<string, string>} [params] - Fix parameters (e.g. branch, head).
 * @params {RecoveryRunner} [run=defaultRunner] - Runner (injectable for tests).
 * @sideEffects Runs the local git recovery command.
 * @returns {{ok: boolean, error?: string}} Result.
 * @throws {Error} Never — failures are returned as {ok:false}.
 */
export function applyRecovery(cwd: string, kind: FindingKind, params: Record<string, string> = {},
  run: RecoveryRunner = defaultRunner): { ok: boolean; error?: string } {
  let args: string[];
  switch (kind) {
    case 'prunable-worktree':
      args = ['worktree', 'prune'];
      break;
    case 'broken-worktree-link':
      args = ['worktree', 'repair'];
      break;
    case 'missing-branch': {
      const branch = (params.branch ?? '').trim();
      const head = (params.head ?? 'HEAD').trim();
      if (!BRANCH_RE.test(branch)) return { ok: false, error: 'invalid branch name' };
      if (!/^[A-Za-z0-9._-]+$/.test(head)) return { ok: false, error: 'invalid head ref' };
      args = ['branch', branch, head];
      break;
    }
    case 'upstream-gone':
      args = ['branch', '--unset-upstream'];
      break;
    default:
      return { ok: false, error: `no automatic recovery for '${kind}'` };
  }
  const res = run(cwd, args);
  if (res.code !== 0) return { ok: false, error: res.stdout.trim() || `git ${args.join(' ')} failed` };
  return { ok: true };
}