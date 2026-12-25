/**
 * delegation.ts — Agent-to-agent delegation and review workflows
 * (FOUNDATION.MD §4.1: "delegation is explicit and assignable between
 * heterogeneous CLI agents ... including review workflows").
 *
 * The ledger records every hand-off; prompt composition gives child agents
 * role-appropriate guardrails (reviewers must not modify files).
 */

import { ToolAccess } from './loop-tools';

/** A single recorded delegation between agents. */
export interface TaskRecord {
  id: number;
  from: string;
  to: string;
  kind: 'task' | 'review';
  prompt: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'timeout';
  createdMs: number;
}

/**
 * @sps delegation.DelegationLedger
 * @what Record and transition delegations between agent nodes; id keys are sequential.
 */
export class DelegationLedger {
  private records: TaskRecord[] = [];
  private nextId = 1;

  /**
   * @sps delegation.DelegationLedger.delegate
   * @what Record a new delegation from one agent to another.
   * @params {string} from - Delegating agent name.
   * @params {string} to - Receiving agent name.
   * @params {'task' | 'review'} kind - Delegation kind.
   * @params {string} prompt - Task or review instruction.
   * @sideEffects Appends a pending record and advances the id counter.
   * @returns {TaskRecord} The created record.
   */
  delegate(from: string, to: string, kind: 'task' | 'review', prompt: string): TaskRecord {
    const rec: TaskRecord = {
      id: this.nextId++, from, to, kind, prompt, status: 'pending', createdMs: Date.now(),
    };
    this.records.push(rec);
    return rec;
  }

  /**
   * @sps delegation.DelegationLedger.transition
   * @what Move a delegation to a new status.
   * @params {number} id - Delegation id.
   * @params {TaskRecord['status']} status - New status.
   * @sideEffects Mutates the matching record.
   * @returns {boolean} True when a record was updated.
   */
  transition(id: number, status: TaskRecord['status']): boolean {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return false;
    rec.status = status;
    return true;
  }

  /**
   * @sps delegation.DelegationLedger.history
   * @params none
   * @what Read the full delegation history.
   * @sideEffects none
   * @returns {TaskRecord[]} All records in creation order.
   */
  history(): TaskRecord[] {
    return [...this.records];
  }
}

/**
 * @sps delegation.composePrompt
 * @what Build the instruction sent to a child agent, with role guardrails.
 *       relay=true marks a tree-relay or loop-hop child: the app carries only
 *       the child's reply text onward, so the task text demands the complete
 *       output inline and forbids file work (owner bug report 2026-12-11:
 *       API-runtime nodes had no file tools and either failed or invented
 *       file writes when told to "work in the current workspace"). A loop hop
 *       that really has tools (access) is told to use them instead, and to
 *       report what the tools showed.
 * @params {string} prompt - The delegating instruction.
 * @params {'task' | 'review'} kind - Delegation kind.
 * @params {string} [from] - Delegating agent name (for attribution).
 * @params {boolean} [relay=false] - True for relay/loop children (only the reply travels on).
 * @params {ToolAccess} [access='off'] - What a relay child may do in the workspace.
 * @sideEffects none
 * @returns {string} Full prompt text for the child CLI session.
 */
export function composePrompt(prompt: string, kind: 'task' | 'review', from?: string, relay = false, access: ToolAccess = 'off'): string {
  const attribution = from ? `[delegated by ${from}] ` : '';
  if (relay && access !== 'off') {
    const carried = 'The app passes only your final reply on to the next agents';
    if (kind === 'review') {
      return `${attribution}REVIEW MODE. ${prompt} ` +
        'You can read the files in the current workspace: check the real files, not only the reports above. Do NOT modify any files. ' +
        `Report findings as a list: severity, file, description, suggested fix. ${carried}.`;
    }
    return access === 'write'
      ? `${attribution}TASK. ${prompt} ` +
        'You have file and command tools in the current workspace: do the work with them now instead of describing it. Change files only inside this workspace, ' +
        "follow the repository's own rules, and run the checks that prove your change. Leave no helper files behind that only you needed. Write every file for the person who will use it: the finished content, without pass numbers, agent names, or notes about what was reviewed or changed. Those belong in your report, or in a file that is itself a plan, a list, or a log. Do not commit, push, or publish; the owner commits. " +
        `${carried}, so report what you changed (file by file), the commands you ran with their results, and what is still open.`
      : `${attribution}TASK. ${prompt} ` +
        'You can read the files in the current workspace but not change them. Base your output on the real files. ' +
        `${carried}, so deliver your COMPLETE output in it.`;
  }
  if (kind === 'review') {
    const base = `${attribution}REVIEW MODE. ${prompt} ` +
      'Do NOT modify any files. Read and analyse only, then report findings as a list: ' +
      'severity, file, description, suggested fix.';
    return relay
      ? base + ' Work only from the text provided in this message; if something you need is missing, say what is missing — never claim or attempt file access.'
      : base;
  }
  if (relay) {
    return `${attribution}TASK. ${prompt} ` +
      'Text relay: this session may have no file or tool access, and that is expected. ' +
      'Deliver your COMPLETE output inline in your reply — the app carries only the reply ' +
      'text onward to the next agents. Do not create or modify files, and do not stop for ' +
      'lack of file access: where your task names a file to write, put that file\'s content in ' +
      'your reply instead. The owner commits.';
  }
  return `${attribution}TASK. ${prompt} ` +
    'Work in the current workspace. Follow the repository rules (SPS specs, security policy). ' +
    'Report what you changed and the verification you ran.';
}