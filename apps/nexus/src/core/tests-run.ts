/**
 * tests-run.ts — The Tests-tab run decision (R9, 2026-12-11): extracted from
 * the `tests:run` IPC handler in main/ipc.ts so the approval-gate and
 * workspace-binding rules (owner Q4, G4) are pure functions with unit tests.
 * The handler keeps the filesystem work (existsSync, running the suite); this
 * module decides whether a queued run may execute and where.
 */

/** What `tests:run` observes about the queued step before deciding. */
export interface TestsRunState {
  /** A queued build with a last step exists. */
  hasQueuedRun: boolean;
  /** The queued step is sensitive (queued without the auto-approve flag). */
  needsApproval: boolean;
  /** The Build gate approved the step. */
  approved: boolean;
  /** The queued step is already running. */
  running: boolean;
  /** The folder the run was queued from (G4 binding), when recorded. */
  boundCwd?: string | null;
  /** The folder the run was requested from. */
  requestCwd: string;
  /** Whether the bound workspace still exists. */
  boundCwdExists: boolean;
}

/** The verdict for a `tests:run` request. */
export type TestsRunDecision =
  /** Refused; the renderer shows this output verbatim. */
  | { ok: false; output: string }
  /** Approved to run, in this folder. */
  | { ok: true; runCwd: string };

/**
 * @sps tests-run.decideTestsRun
 * @what Decide whether a queued test run may execute: a queued run must
 *       exist; a sensitive step needs Build-gate approval (owner Q4); a
 *       running step is not started twice; and a queued run only ever
 *       executes in the folder it was queued from (G4) — which must still
 *       exist.
 * @params {TestsRunState} state - The caller's observed step state.
 * @sideEffects none
 * @returns {TestsRunDecision} The refusal output or the folder to run in.
 */
export function decideTestsRun(state: TestsRunState): TestsRunDecision {
  if (!state.hasQueuedRun) return { ok: false, output: 'no queued test run — queue one from the Tests tab' };
  if (state.needsApproval && !state.approved) {
    return { ok: false, output: 'awaiting approval — approve the step in the BUILD panel (or enable auto-approve in the Tests tab)' };
  }
  if (state.running) return { ok: false, output: 'a test run is already in progress' };
  if (state.boundCwd && state.boundCwd !== state.requestCwd) {
    return { ok: false, output: `the queued run is bound to '${state.boundCwd}' — run it from that workspace` };
  }
  const runCwd = state.boundCwd ?? state.requestCwd;
  if (!state.boundCwdExists) return { ok: false, output: 'the bound workspace no longer exists' };
  return { ok: true, runCwd };
}