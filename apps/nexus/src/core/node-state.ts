/**
 * node-state.ts — Live per-node status tracking for the agent tree
 * (FOUNDATION.MD §4.1: nodes carry status/progress). Pure functions over a
 * status map so the logic is unit-testable without a DOM or Electron.
 */
import { AgentStatus } from './agent-tree';

/** Per-node live state: lifecycle status plus an activity counter. */
export interface NodeState {
  status: AgentStatus;
  activity: number;
}

/** Map of agent name to live state. */
export type NodeStatusMap = Record<string, NodeState>;

/** Minimal delegation-ledger record shape needed for waiting derivation. */
export interface DelegationRecordLite { from: string; status: string }

/**
 * @sps nodeState.deriveWaiting
 * @what Derive the set of waiting nodes: no running session of their own but an
 *       outstanding delegation they issued (ledger record pending or running).
 * @params {NodeStatusMap} map - Current status map.
 * @params {DelegationRecordLite[]} records - Delegation ledger records.
 * @sideEffects none
 * @returns {Set<string>} Node names meeting the waiting condition.
 */
export function deriveWaiting(map: NodeStatusMap, records: DelegationRecordLite[]): Set<string> {
  const waiting = new Set<string>();
  const outstanding = new Set<string>();
  for (const r of records) {
    if ((r.status === 'pending' || r.status === 'running') && r.from) outstanding.add(r.from);
  }
  for (const [name, st] of Object.entries(map)) {
    if (st.status !== 'running' && outstanding.has(name)) waiting.add(name);
  }
  return waiting;
}

/**
 * @sps nodeState.applyWaitingOverlay
 * @what Apply derived waiting statuses in place: an idle node with an outstanding
 *       delegation becomes waiting; a waiting node that no longer qualifies returns
 *       to idle. Running, blocked, completed, and paused statuses are never touched.
 * @params {NodeStatusMap} map - Status map to adjust.
 * @params {Set<string>} waiting - Nodes derived as waiting by deriveWaiting.
 * @sideEffects Mutates the map entries it promotes or demotes.
 * @returns {void}
 */
export function applyWaitingOverlay(map: NodeStatusMap, waiting: Set<string>): void {
  for (const [name, st] of Object.entries(map)) {
    if (waiting.has(name)) {
      if (st.status === 'idle' || st.status === 'waiting') st.status = 'waiting';
    } else if (st.status === 'waiting') {
      st.status = 'idle';
    }
  }
}

/** Status order used for summaries (matches the reference UI's status list). */
export const STATUS_ORDER: AgentStatus[] = ['running', 'waiting', 'blocked', 'completed', 'paused', 'idle'];

/**
 * @sps nodeState.summarizeStatuses
 * @what Count tree nodes per lifecycle status for the status summary (left rail, tree header, status bar). Every status in STATUS_ORDER is present in the result, zero when unused; names absent from the map count as idle.
 * @params {string[]} names - Agent node names of the current tree.
 * @params {NodeStatusMap} map - Status map (may lack entries for some names).
 * @sideEffects none
 * @returns {Record<AgentStatus, number>} Per-status counts; the values sum to names.length.
 */
export function summarizeStatuses(names: string[], map: NodeStatusMap): Record<AgentStatus, number> {
  const out = {} as Record<AgentStatus, number>;
  for (const s of STATUS_ORDER) out[s] = 0;
  for (const n of names) out[map[n] ? map[n].status : 'idle']++;
  return out;
}
