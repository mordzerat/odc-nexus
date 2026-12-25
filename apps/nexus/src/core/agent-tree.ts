/**
 * agent-tree.ts — Agent states and the planning of runtime swaps (FOUNDATION.MD §4.1/§4.1.1): a free agent swaps at
 * once, a running one at its next task boundary, unless the owner forces it.
 */

/** Lifecycle status of an agent node (matches the reference UIs' status set). */
export type AgentStatus = 'idle' | 'running' | 'waiting' | 'blocked' | 'completed' | 'paused';

/** One node as seen by the bulk-swap planner (name/runtime/role + liveness). */
export interface BulkSwapEntry {
  name: string;
  runtime: string;
  role?: string;
  /** True while the node has a running session (its swap defers to the boundary). */
  running: boolean;
}

/** How bulk-swap entries are selected (D9 §4.1.1 pattern kinds). */
export interface BulkSwapMatch {
  field: 'all' | 'runtime' | 'role';
  value?: string;
}

/** The planned outcome of a bulk swap request. */
export interface BulkSwapPlan {
  /** Nodes whose runtime changes immediately (idle or forced). */
  applied: string[];
  /** Running nodes whose swap defers to the next task boundary (or force). */
  deferred: string[];
}

/**
 * @sps agentTree.planBulkSwap
 * @what Plan a bulk runtime swap (D9 §4.1.1): select entries by pattern (all,
 *       current runtime, or role) and split them into immediate applies and
 *       boundary deferrals using the same running/force rule as planSingleSwap.
 *       The caller validates the target against the allow-list and performs
 *       the mutation; this function is pure planning only.
 * @params {BulkSwapEntry[]} entries - Candidate nodes (scope already applied by caller).
 * @params {BulkSwapMatch} match - Pattern selector.
 * @params {boolean} [force=false] - Abort-and-restart semantics instead of deferral.
 * @sideEffects none
 * @returns {BulkSwapPlan} Applied and deferred node names.
 */
export function planBulkSwap(entries: BulkSwapEntry[], match: BulkSwapMatch, force = false): BulkSwapPlan {
  const matched = entries.filter((e) =>
    match.field === 'all' ? true
      : match.field === 'runtime' ? e.runtime === match.value
      : e.role === match.value);
  const applied: string[] = [];
  const deferred: string[] = [];
  for (const e of matched) {
    if (e.running && !force) deferred.push(e.name);
    else applied.push(e.name);
  }
  return { applied, deferred };
}

/**
 * @sps agentTree.planSingleSwap
 * @what The single-node hot-swap boundary rule as a pure
 *       function: a runtime swap applies immediately unless the node is
 *       running and the owner has not forced, in which case it defers to the
 *       node's next task boundary. Added with R10 (2026-12-11) so the renderer
 *       loads this core rule instead of keeping a hand-written mirror.
 * @params {boolean} running - Whether the node currently has a running session.
 * @params {boolean} force - Owner-chosen abort-and-restart instead of deferral.
 * @sideEffects none
 * @returns {'apply' | 'defer'} Whether the swap applies now or must wait.
 */
export function planSingleSwap(running: boolean, force: boolean): 'apply' | 'defer' {
  return running && !force ? 'defer' : 'apply';
}