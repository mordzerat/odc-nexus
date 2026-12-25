/**
 * spawn-gates.ts — The pre-spawn decision gates shared by every session spawn
 * point (R9, 2026-12-11): runtime allow-list, worktree resolution, the
 * per-project runtime list (G9), the tree-wide ceiling (owner Q4), and the
 * per-project concurrency ceilings (D7 / Constraint 8). Extracted from
 * main/ipc.ts (`delegateNow` and `startLoopSession`) so the enforcement order
 * and the boundary behaviour (a ceiling is reached at `active >= ceiling`)
 * are pure functions with unit tests — four of the last fix commits landed
 * in this untested glue layer.
 *
 * The gate ORDER differs per spawn point and is preserved exactly:
 *  - DELEGATE_GATE_ORDER — `delegateNow` (chat relay / Delegate button):
 *    runtime → worktree → project-runtime → tree-ceiling → target-operations
 *    → source-subagents.
 *  - LOOP_GATE_ORDER — `startLoopSession` (loop-pass role sessions):
 *    runtime → worktree → target-operations → source-subagents → tree-ceiling
 *    (the per-role ceilings are checked before the tree ceiling here).
 */

/** One pre-spawn gate that can block a spawn. */
export type SpawnGateName =
  | 'runtime'
  | 'worktree'
  | 'project-runtime'
  | 'tree-ceiling'
  | 'target-operations'
  | 'source-subagents';

/** One node's live counter against its configured ceiling. */
export interface SpawnGateCounter {
  /** Node name the counter belongs to (for messages). */
  node: string;
  /** Live sessions bound to the node. */
  active: number;
  /** Configured ceiling; blocked when `active >= ceiling`. */
  ceiling: number;
}

/** Everything the gates need, observed by the caller from live state. */
export interface SpawnGateSnapshot {
  /** `effectiveRuntime` resolved the runtime (false = not allow-listed). */
  runtimeResolved: boolean;
  /** Worktree resolution succeeded (true when no branch is requested). */
  worktreeResolved: boolean;
  /** The per-project runtime list allows the runtime (G9). */
  projectRuntimeAllowed: boolean;
  /** The tree-wide ceiling is already reached (owner Q4). */
  treeCeilingReached: boolean;
  /** The configured tree-wide maximum (for the message). */
  treeMaxSessions: number;
  /** The target node's operation counter (D7 maxOperations). */
  target: SpawnGateCounter;
  /** The source node's subagent counter (D7 maxSubagents); omit when the
   *  check does not apply (loop plan/synthesize sessions have no source). */
  source?: SpawnGateCounter;
}

/** What the first blocking gate observed, with the values its message needs. */
export interface SpawnGateBlock {
  /** The gate that blocked the spawn. */
  gate: SpawnGateName;
  /** Node name (ceiling gates). */
  node?: string;
  /** Active count at the blocking ceiling gate. */
  active?: number;
  /** The configured ceiling at the blocking gate. */
  ceiling?: number;
  /** Tree-wide maximum (tree-ceiling gate). */
  max?: number;
}

/** Gate order for chat/delegate spawns (`delegateNow` in main/ipc.ts). */
export const DELEGATE_GATE_ORDER: readonly SpawnGateName[] = [
  'runtime', 'worktree', 'project-runtime', 'tree-ceiling', 'target-operations', 'source-subagents',
];

/** Gate order for loop-pass role sessions (`startLoopSession` in main/ipc.ts). */
export const LOOP_GATE_ORDER: readonly SpawnGateName[] = [
  'runtime', 'worktree', 'target-operations', 'source-subagents', 'tree-ceiling',
];

/**
 * @sps spawn-gates.evaluateSpawnGates
 * @what Walk the gates in the given order and report the first one that
 *       blocks the spawn; a ceiling blocks at `active >= ceiling`. Gates the
 *       snapshot does not carry (e.g. no source counter) never block.
 * @params {SpawnGateSnapshot} snapshot - The caller's observed gate state.
 * @params {readonly SpawnGateName[]} order - Gate evaluation order for this spawn point.
 * @sideEffects none
 * @returns {SpawnGateBlock | null} The first blocking gate, or null when every gate passes.
 */
export function evaluateSpawnGates(snapshot: SpawnGateSnapshot, order: readonly SpawnGateName[]): SpawnGateBlock | null {
  for (const gate of order) {
    switch (gate) {
      case 'runtime':
        if (!snapshot.runtimeResolved) return { gate };
        break;
      case 'worktree':
        if (!snapshot.worktreeResolved) return { gate };
        break;
      case 'project-runtime':
        if (!snapshot.projectRuntimeAllowed) return { gate };
        break;
      case 'tree-ceiling':
        if (snapshot.treeCeilingReached) return { gate, max: snapshot.treeMaxSessions };
        break;
      case 'target-operations':
        if (snapshot.target.active >= snapshot.target.ceiling) {
          return { gate, node: snapshot.target.node, active: snapshot.target.active, ceiling: snapshot.target.ceiling };
        }
        break;
      case 'source-subagents':
        if (snapshot.source && snapshot.source.active >= snapshot.source.ceiling) {
          return { gate, node: snapshot.source.node, active: snapshot.source.active, ceiling: snapshot.source.ceiling };
        }
        break;
    }
  }
  return null;
}

/**
 * @sps spawn-gates.delegateBlockMessage
 * @what The user-facing refusal message for a blocked delegate spawn — the
 *       exact strings `delegateNow` threw before the extraction (R9).
 * @params {SpawnGateBlock} block - The blocking gate from `evaluateSpawnGates`.
 * @params {{ runtime: string; worktreeBranch?: string; project: string }} names - Names the message interpolates.
 * @sideEffects none
 * @returns {string} The refusal message.
 */
export function delegateBlockMessage(block: SpawnGateBlock, names: { runtime: string; worktreeBranch?: string; project: string }): string {
  switch (block.gate) {
    case 'runtime':
      return `runtime '${names.runtime}' is not allow-listed`;
    case 'worktree':
      return `worktree branch '${names.worktreeBranch ?? ''}' has no worktree — create it from the agent inspector first`;
    case 'project-runtime':
      return `runtime '${names.runtime}' is disabled for project '${names.project}' (Settings → Disabled runtimes)`;
    case 'tree-ceiling':
      return `tree-wide session ceiling reached (${block.max}) — stop a session first`;
    case 'target-operations':
      return `concurrency ceiling for '${block.node}' reached (${block.ceiling} operations) — stop a session first`;
    case 'source-subagents':
      return `concurrency ceiling for '${block.node}' reached (${block.ceiling} subagents) — wait for a delegation to finish`;
  }
}

/** The validation problem one loop role has at `loop:start` (all resolved before any session exists). */
export type LoopRoleProblem = 'default-token' | 'runtime' | 'project-runtime' | 'worktree';

/** One loop role as `loop:start` sees it, with the checks already observed. */
export interface LoopRoleCheck {
  /** Role node name. */
  name: string;
  /** The role's runtime token (must be resolved — `default` is refused). */
  runtime: string;
  /** The role's worktree branch, when it has one. */
  worktree?: string;
  /** `effectiveRuntime` resolved the runtime (allow-listed and installed). */
  runtimeUsable: boolean;
  /** The per-project runtime list allows the runtime (G9). */
  runtimeAllowed: boolean;
  /** The role's worktree branch resolves to an existing worktree (true when it has none). */
  worktreeReady: boolean;
}

/**
 * @sps spawn-gates.firstLoopRoleProblem
 * @what Validate one loop role the way `loop:start` does before any session
 *       exists: the `default` token must already be resolved by the caller
 *       (the renderer resolves roles through the effective-runtime rule),
 *       the runtime must be allow-listed and per-project allowed, and a
 *       worktree branch must exist. Problem order matches the original
 *       checks.
 * @params {LoopRoleCheck} role - The role and its observed check results.
 * @params {string} project - Project key the project-runtime message interpolates.
 * @sideEffects none
 * @returns {{ problem: LoopRoleProblem; message: string } | null} The first problem with its exact refusal message, or null when the role is valid.
 */
export function firstLoopRoleProblem(role: LoopRoleCheck, project: string): { problem: LoopRoleProblem; message: string } | null {
  if (role.runtime === 'default') {
    return {
      problem: 'default-token',
      message: `role '${role.name}' uses runtime=default but no local runtime is ready (start one, or choose a runtime for this agent)`,
    };
  }
  if (!role.runtimeUsable) {
    return { problem: 'runtime', message: `role runtime '${role.runtime}' is not allow-listed` };
  }
  if (!role.runtimeAllowed) {
    return {
      problem: 'project-runtime',
      message: `runtime '${role.runtime}' is disabled for project '${project}' (Settings → Disabled runtimes)`,
    };
  }
  if (role.worktree && !role.worktreeReady) {
    return {
      problem: 'worktree',
      message: `role '${role.name}': worktree branch '${role.worktree}' has no worktree — create it from the agent inspector first`,
    };
  }
  return null;
}