/**
 * improve-loop.ts — The recursive self-improvement loop (Execution + Reflection).
 *
 * A loop drives one agent node through a hard-bounded sequence of passes over a
 * single objective. Every pass is built on the previous one: the runner carries a
 * bounded state summary ("carry") forward, so each pass continues the work instead
 * of restarting it (owner directive 2026-12-07: "Each pass should build on the
 * previous one rather than start over").
 *
 * Owner invariants (all enforced here, not just documented):
 *  - Hard maximum pass count: the owner-configurable ceiling (settings,
 *    default LOOP_HARD_CAP, absolute bound LOOP_ABS_MAX) regardless of what
 *    the UI sends.
 *  - No background execution: a loop exists only because the owner pressed Run.
 *  - No automatic modification of the tree, prompts, or skills — this module
 *    never writes to any tree file; it only records pass outcomes.
 *  - Progress vs success are distinct: an agent saying "done" is never enough.
 *    Agent output can only ever move the loop's *evidence* (pass records,
 *    progress trend). The only path to status 'complete' is markComplete(),
 *    called explicitly by the owner after evaluating the objective against the
 *    relevant validation gates.
 *  - A loop may hand control back early only when the owner ticked "pause when
 *    it needs me": the wrap-up can then ask the owner for something ('waiting').
 *    That is never a success verdict, and only the owner continues it.
 *
 * Door open to the next levels: PassRecord is the reflection substrate (what
 * worked / what failed / why, per pass) and progressSummary() is the first
 * process-level metric. A future Evolution layer may propose prompt/structure
 * changes derived from these records — adoption must stay manual and evidence-
 * gated; this module deliberately exposes no self-modification path.
 *
 * Pure state logic + JSON persistence only — no process spawning, no I/O beyond
 * the store's own state file. Session driving lives in main/ipc.ts.
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { randomUUID } from 'crypto';
import { NodeStatus, PipelineState, emptyPipelineState, resultLine, truncateSection } from './pipeline';
import { ToolAccess, normalizeToolAccess } from './loop-tools';

/** Default ceiling on passes for a single loop (owner directive: hard max; settings can lower or raise it up to LOOP_ABS_MAX). */
export const LOOP_HARD_CAP = 20;

/**
 * Absolute bound on the owner-configurable pass ceiling. Owner 2026-12-11:
 * no practical limit — 2,000,000,000 only keeps the value a safe integer
 * (the default ceiling stays LOOP_HARD_CAP until the owner raises it).
 */
export const LOOP_ABS_MAX = 2_000_000_000;

/**
 * @sps improveLoop.resolveLoopCap
 * @what Resolve the effective pass ceiling: the owner-configured value when it
 *       is a valid integer within [1, LOOP_ABS_MAX], otherwise the default.
 * @params {number} [cap] - Configured ceiling (undefined when unset).
 * @sideEffects none
 * @returns {number} The ceiling a startLoop call must validate against.
 */
export function resolveLoopCap(cap?: number): number {
  if (typeof cap === 'number' && Number.isInteger(cap) && cap >= 1 && cap <= LOOP_ABS_MAX) return cap;
  return LOOP_HARD_CAP;
}

/** Maximum carry length in characters (bounded so prompts never grow without limit). */
export const LOOP_CARRY_MAX = 4000;

/** Longest note the owner can add when continuing a loop. */
export const LOOP_NOTE_MAX = 8000;

/** Lifecycle states of a loop run. 'complete' is only reachable via markComplete; 'waiting' = paused for the owner. */
export type LoopStatus = 'running' | 'waiting' | 'stopped' | 'cap-reached' | 'complete';

/** How one pass (or a single role session) ended: exit 0, non-zero/no exit,
 *  killed by the owner's Stop, or skipped because the node's paused gate
 *  refused the dispatch (no session was spawned). */
export type PassOutcome = 'ok' | 'failed' | 'killed' | 'skipped' | 'timeout';

/** Process-level trend over the most recent passes (evidence, not judgement). */
export type ProgressTrend = 'no-data' | 'improving' | 'stalled' | 'degrading';

/** One child agent the pass delegates to (captured from the tree at start; the tree file is never edited). */
export interface LoopRole {
  name: string;
  runtime: string;
  /** Tree role — 'reviewer' children receive read-only review guardrails. */
  role?: string;
  prompt?: string;
  /** Worktree branch captured from the tree; the role's sessions run in it (undefined = loop cwd). */
  worktree?: string;
}

/** The per-session record inside a multi-role pass (role granularity of "what each pass did"). */
export interface PassRoleRecord {
  node: string;
  phase: 'plan' | 'delegate' | 'synthesize';
  /** Delegation kind for delegate-phase sessions ('task' | 'review'); omitted elsewhere. */
  kind?: 'task' | 'review';
  outcome: PassOutcome;
  exitCode: number | null;
  outputBytes: number;
  /** Relay-cycle contract status for delegate-phase sessions (D13); omitted elsewhere. */
  status?: NodeStatus;
  /** Capped SUMMARY of the relay contract, stored only (never raw output). */
  summary?: string;
  /** Tool calls of a session that had tools: access level and counts only. */
  tools?: { access: 'read' | 'write'; calls: number; failed: number; denied: number };
  /** Why a failed session failed, in the app's or the server's words (no local paths or secrets). */
  problem?: string;
}

/**
 * Deterministic per-pass reflection derived from objective signals only —
 * never LLM self-grading and never extra traffic. It answers "what worked /
 * what failed / what next" from evidence the runner actually observed.
 */
export interface PassReflection {
  /** Objective evidence about this pass's result. */
  progressEvidence: string;
  /** Concrete issues detected from signals (empty when none). */
  issues: string[];
  /** What the next pass should focus on, derived from the signals. */
  nextHint: string;
}

/** The record of one completed pass — the reflection substrate. */
export interface PassRecord {
  /** 1-based pass number within this run. */
  pass: number;
  startedMs: number;
  endedMs: number | null;
  /** Process exit code (null when killed or unavailable). */
  exitCode: number | null;
  outcome: PassOutcome;
  /** Bytes of agent output produced during the pass. */
  outputBytes: number;
  /** Carry length (chars) after this pass folded its output tail in. */
  carryChars: number;
  /** Signal-derived reflection recorded at pass end. */
  reflection: PassReflection;
  /** Per-session records for multi-role passes (empty for single-session passes). */
  roleRecords: PassRoleRecord[];
}

/** One loop run: objective, bounds, carry-forward state, and the pass records. */
export interface LoopRun {
  id: string;
  project: string;
  /** The original objective — completion is always evaluated against this. */
  objective: string;
  /** Tree node the loop drives (name only; the tree file is never modified). */
  node: string;
  /** The node's role prompt, captured at start (looping never edits it). */
  nodePrompt: string;
  runtime: string;
  /** Child agents delegated to within each pass (captured at start, in tree order). */
  roles: LoopRole[];
  /** Owner-chosen pass ceiling, clamped to LOOP_HARD_CAP at start. */
  maxPasses: number;
  passCount: number;
  status: LoopStatus;
  /** Bounded carry-forward summary passed into every subsequent pass prompt. */
  carry: string;
  passes: PassRecord[];
  /** Set only by markComplete — the owner's explicit success attestation. */
  completeMs: number | null;
  /** Optional owner note recording the gate evidence behind the attestation. */
  completionEvidence: string | null;
  createdAt: string;
  /** Relay-cycle pipeline state (D13): versioned, with a decision audit log. */
  state?: PipelineState;
  /** Tree file (relative to the app directory) the loop re-snapshots engine
   *  roles from at each cycle start; absolute paths are never persisted. */
  treeFile?: string;
  /** What the loop's sessions may do in the workspace (absent = text only). */
  tools?: ToolAccess;
  /** True when every node keeps its own runtime instead of the machine default. */
  ownRuntimes?: boolean;
  /** True when the owner lets the wrap-up pause the loop to ask for something. */
  pause?: boolean;
  /** What the last wrap-up asked the owner for (absent when nothing). */
  ask?: string;
  /** What the owner said when continuing; goes into the next pass, then into the carry. */
  note?: string;
}

/** What an owner's press of Run sets for the passes it starts. */
export interface LoopSetupRequest {
  runtime: string;
  nodePrompt?: string;
  maxPasses: number;
  roles?: LoopRole[];
  tools?: string;
  ownRuntimes?: boolean;
  pause?: boolean;
}

/** A loop run plus its derived progress trend (what the renderer displays). */
export interface LoopRunView extends LoopRun {
  progress: ProgressTrend;
}

/**
 * @sps improveLoop.clipCarry
 * @what Trim carry text to the bounded maximum, keeping the most recent tail.
 * @params {string} text - Raw carry text.
 * @sideEffects none
 * @returns {string} Carry trimmed to at most LOOP_CARRY_MAX characters.
 */
function clipCarry(text: string): string {
  const t = text ?? '';
  return t.length > LOOP_CARRY_MAX ? t.slice(t.length - LOOP_CARRY_MAX) : t;
}

/**
 * @sps improveLoop.cleanSetup
 * @what Check and normalise what a press of Run sets: runtime, passes, sub-agents, tools, and the pause permission.
 * @params {LoopSetupRequest} req - The request (an unknown tools value means text only).
 * @params {number} [cap] - Owner-configured pass ceiling (settings); defaults to LOOP_HARD_CAP.
 * @sideEffects none
 * @returns {{runtime: string, nodePrompt: string, maxPasses: number, roles: LoopRole[], tools: ToolAccess, ownRuntimes: boolean, pause: boolean}} The clean values.
 * @throws {Error} When the runtime is empty, a role lacks name/runtime, or maxPasses is not an integer in [1, cap].
 */
function cleanSetup(req: LoopSetupRequest, cap?: number): { runtime: string; nodePrompt: string; maxPasses: number; roles: LoopRole[]; tools: ToolAccess; ownRuntimes: boolean; pause: boolean } {
  const runtime = (req.runtime ?? '').trim();
  if (!runtime) throw new Error('loop runtime must not be empty');
  const limit = resolveLoopCap(cap);
  if (!Number.isInteger(req.maxPasses) || req.maxPasses < 1 || req.maxPasses > limit) {
    throw new Error(`loop maxPasses must be an integer in [1, ${limit}]`);
  }
  const roles: LoopRole[] = (req.roles ?? []).map((r) => {
    const name = (r.name ?? '').trim();
    const rt = (r.runtime ?? '').trim();
    if (!name) throw new Error('loop role name must not be empty');
    if (!rt) throw new Error(`loop role '${name}': runtime must not be empty`);
    return { name, runtime: rt, role: (r.role ?? '').trim() || undefined, prompt: (r.prompt ?? '').trim() || undefined, worktree: (r.worktree ?? '').trim() || undefined };
  });
  return {
    runtime, roles, maxPasses: req.maxPasses, nodePrompt: (req.nodePrompt ?? '').trim(),
    tools: normalizeToolAccess(req.tools), ownRuntimes: req.ownRuntimes === true, pause: req.pause === true,
  };
}

/**
 * @sps improveLoop.startLoop
 * @what Create a new loop run for an objective, validating owner inputs and
 *       clamping the pass ceiling to LOOP_HARD_CAP.
 * @params {LoopSetupRequest & {project: string, objective: string, node: string, treeFile?: string}} req - Loop request (an unknown tools value means text only).
 * @params {number} [cap] - Owner-configured pass ceiling (settings); defaults to LOOP_HARD_CAP, bounded by LOOP_ABS_MAX.
 * @sideEffects none
 * @returns {LoopRun} A fresh run in status 'running' with zero passes.
 * @throws {Error} When objective/node/runtime are empty, a role lacks name/runtime, or maxPasses is not an integer in [1, cap].
 */
export function startLoop(req: LoopSetupRequest & { project: string; objective: string; node: string; treeFile?: string }, cap?: number): LoopRun {
  const objective = (req.objective ?? '').trim();
  const node = (req.node ?? '').trim();
  if (!objective) throw new Error('loop objective must not be empty');
  if (!node) throw new Error('loop node must not be empty');
  const setup = cleanSetup(req, cap);
  return {
    id: 'loop-' + randomUUID(),
    project: (req.project ?? '').trim() || 'default',
    objective,
    node,
    ...setup,
    passCount: 0,
    status: 'running',
    carry: '',
    passes: [],
    completeMs: null,
    completionEvidence: null,
    createdAt: new Date().toISOString(),
    // Relay cycle (D13): fresh versioned pipeline state; roles are re-snapshotted
    // from the tree file at every cycle start when treeFile is known.
    state: emptyPipelineState(),
    treeFile: (req.treeFile ?? '').trim() || undefined,
  };
}

/**
 * @sps improveLoop.continueLoop
 * @what Give a finished, stopped, or waiting run more passes at the owner's
 *       request: it keeps its objective, state, carry, and pass records, takes
 *       the current setup, and hands the owner's note to every agent of the
 *       next pass.
 * @params {LoopRun} run - The run to continue (mutated).
 * @params {LoopSetupRequest & {note?: string}} req - Setup for the new passes; maxPasses counts the extra passes, bounded like a new run.
 * @params {number} [cap] - Owner-configured pass ceiling (settings).
 * @sideEffects Mutates run.
 * @returns {LoopRun} The same run, status 'running'.
 * @throws {Error} When the run is still running or was marked met, the note is too long, or the setup is invalid.
 */
export function continueLoop(run: LoopRun, req: LoopSetupRequest & { note?: string }, cap?: number): LoopRun {
  if (run.status === 'running') throw new Error('this loop is still running');
  if (run.status === 'complete') throw new Error('this loop is marked as met; start a new one');
  const note = (req.note ?? '').trim();
  if (note.length > LOOP_NOTE_MAX) throw new Error(`the note is too long (${note.length} characters, at most ${LOOP_NOTE_MAX}); put it in a file in the project and name the file here`);
  const setup = cleanSetup(req, cap);
  Object.assign(run, setup, { maxPasses: run.passCount + setup.maxPasses, status: 'running', note: note || undefined, ask: undefined });
  return run;
}

/**
 * @sps improveLoop.deriveReflection
 * @what Derive a pass's reflection from objective signals only (outcome, exit
 *       code, output size). Deterministic and traffic-free — it never grades
 *       the agent's claims, only what the runner observed.
 * @params {number} passNo - 1-based pass number.
 * @params {PassOutcome} outcome - How the pass ended.
 * @params {number | null} exitCode - Process exit code (null when killed/unavailable).
 * @params {number} outputBytes - Bytes of output produced.
 * @sideEffects none
 * @returns {PassReflection} Evidence, detected issues, and the next-pass hint.
 */
export function deriveReflection(passNo: number, outcome: PassOutcome, exitCode: number | null, outputBytes: number): PassReflection {
  const progressEvidence = `pass ${passNo}: outcome=${outcome}, exit=${exitCode === null ? 'n/a' : exitCode}, ${outputBytes}B output`;
  const issues: string[] = [];
  if (outcome === 'failed') issues.push(`process exited non-zero (exit ${exitCode === null ? 'unavailable' : exitCode})`);
  if (outcome === 'killed') issues.push('pass was stopped by the owner');
  if (outcome === 'timeout') issues.push('session exceeded its per-project timeout and was stopped');
  if (outputBytes === 0) issues.push('pass produced no output');
  let nextHint: string;
  if (outcome === 'failed') nextHint = 'Investigate the failure before continuing; do not repeat the same change blindly.';
  else if (outcome === 'killed') nextHint = 'Owner stopped this pass; await a new objective or continue as instructed.';
  else if (outcome === 'timeout') nextHint = 'The session hit the timeout; verify what it produced, then continue with a smaller task or a raised project timeout.';
  else nextHint = 'Continue from the carried state; verify the previous claims against the objective and the gates.';
  return { progressEvidence, issues, nextHint };
}

/**
 * @sps improveLoop.canRunPass
 * @what Tell whether another pass may start: the loop is running and below its cap.
 * @params {LoopRun} run - The loop run.
 * @sideEffects none
 * @returns {boolean} True when a further pass is allowed.
 */
export function canRunPass(run: LoopRun): boolean {
  return run.status === 'running' && run.passCount < run.maxPasses;
}

/** Longest part of a sub-agent's own instructions that its lead sees while planning. */
const TEAM_PROMPT_MAX = 700;

/**
 * @sps improveLoop.todayLine
 * @what Tell a session the date. A model has no clock of its own: it guesses the date or writes a script to find it out.
 * @params {Date} now - The current time.
 * @sideEffects none
 * @returns {string} The sentence, with the weekday and the date in local time.
 */
export function todayLine(now: Date): string {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return `Today is ${now.toLocaleDateString('en-US', { weekday: 'long' })}, ${local}.`;
}

/**
 * @sps improveLoop.composePassPrompt
 * @what Build the prompt for the next pass: the original objective, the node's
 *       role prompt, the owner's note, the project state, and the carry from
 *       previous passes — explicitly instructing the agent to build on the
 *       prior state, not restart, and warning that its report is a claim, not
 *       a verdict. A node with sub-agents plans for them (reading files when it
 *       has tools) and sees what their own instructions say, so that the plan
 *       gives nobody another task or file name; one without does the work
 *       itself, with its tools if any.
 * @params {LoopRun} run - The loop run (pass number = passCount + 1).
 * @params {ToolAccess} [access='off'] - What this session may do in the workspace.
 * @params {string[]} [team=[]] - Direct sub-agents that will carry out the plan, in order.
 * @params {string} [files=''] - Where the tree says its results go.
 * @sideEffects none
 * @returns {string} Full prompt text for the pass.
 */
export function composePassPrompt(run: LoopRun, access: ToolAccess = 'off', team: string[] = [], files = ''): string {
  const passNo = run.passCount + 1;
  const lines: string[] = [
    `[improve-loop pass ${passNo}/${run.maxPasses}] node=${run.node}`,
    '',
    'Original objective:',
    run.objective,
  ];
  if (run.nodePrompt) {
    lines.push('', 'Your role:', run.nodePrompt);
  }
  if (files) lines.push('', resultLine(files));
  if (run.note) {
    lines.push('', "The owner's note for this pass (it comes first):", run.note);
  }
  // The carry only holds the end of the last wrap-up; a longer project state would lose its beginning.
  const state = run.state?.text.trim() ?? '';
  if (state && !run.carry.includes(state)) lines.push('', 'Project state after the last pass:', state);
  if (run.carry) {
    lines.push('', 'State carried from previous passes — build on this, do NOT restart:', run.carry);
  }
  if (team.length) {
    const told = run.roles.filter((r) => team.includes(r.name) && r.prompt?.trim()).map((r) => `- ${r.name}: ${truncateSection(r.prompt ?? '', TEAM_PROMPT_MAX).text}`);
    if (told.length) lines.push('', 'What each of your agents is told in every pass. Your plan must fit it: the same tasks, the same file names. Do not repeat it.', ...told);
    lines.push('', ...(access !== 'off' ? [
      'Instructions: plan this pass. You can read the files in this workspace but not change them; look at the',
      'real files first. When you reply, the app hands your plan to these agents, one after the other, and they',
      `do the work with their own tools: ${team.join(', ')}. Say what each of them should change or check, in`,
      'which files, and how the result is verified.',
    ] : [
      'Instructions: plan this pass; do not do the work yourself. When you reply, the app hands your plan to these',
      `agents, one after the other: ${team.join(', ')}. Each one sees your plan and the results of the agents before`,
      'it, and answers with text only, because this loop has no file or command tools. Say what this pass must',
      'achieve and what each of them should deliver.',
    ]),
    'Do not start over: build on the carried state. If nothing is left to do, say so.',
    'Reply with the plan only, at most 1800 characters.');
    return lines.join('\n');
  }
  if (access !== 'off') {
    lines.push('', access === 'write'
      ? 'Tools: you can read and edit the files in this workspace and run commands in it. Do the work with your tools now and run the checks that prove it. Do not commit, push, or publish; the owner commits.'
      : 'Tools: you can read the files in this workspace but not change them. Base your work on the real files and report what should change.');
  }
  lines.push(
    '',
    'Instructions: continue the work from the state above. Improve the artifact itself:',
    'fix weak sections, resolve contradictions, and move the project closer to a finished',
    'result. Do not start over. When this pass ends, report what you changed, what you',
    'verified, and what remains. Your report is a claim, not a verdict — completion is',
    'recorded only when the owner confirms it against the objective and the gates.',
  );
  return lines.join('\n');
}

/**
 * @sps improveLoop.recordPassEnd
 * @what Close one pass: append its record, fold a bounded summary of its output
 *       tail and the owner's note into the carry, and transition the run
 *       status (killed → 'stopped'; an ask the owner allowed → 'waiting'; cap
 *       reached → 'cap-reached'). Never sets 'complete' — that is the owner's
 *       attestation alone.
 * @params {LoopRun} run - The loop run (mutated).
 * @params {number} startedMs - When the pass began (caller-measured).
 * @params {number | null} exitCode - Process exit code (null when killed/unavailable).
 * @params {PassOutcome} outcome - How the pass ended.
 * @params {number} outputBytes - Bytes of output produced.
 * @params {string} outputTail - Tail of the pass output folded into the carry.
 * @params {PassRoleRecord[]} [roleRecords] - Per-session records for multi-role passes.
 * @params {string} [ask] - What the wrap-up asks the owner for ('' = nothing); ignored unless the owner allowed pausing.
 * @sideEffects Mutates run (passCount, carry, passes, status, note, ask).
 * @returns {LoopRun} The same run, for chaining.
 */
export function recordPassEnd(run: LoopRun, startedMs: number, exitCode: number | null, outcome: PassOutcome, outputBytes: number, outputTail: string, roleRecords?: PassRoleRecord[], ask = ''): LoopRun {
  const reflection = deriveReflection(run.passCount + 1, outcome, exitCode, outputBytes);
  const rec: PassRecord = {
    pass: run.passCount + 1,
    startedMs,
    endedMs: Date.now(),
    exitCode,
    outcome,
    outputBytes,
    carryChars: 0,
    reflection,
    roleRecords: roleRecords ?? [],
  };
  const section = `[pass ${rec.pass}] outcome=${outcome} exit=${exitCode === null ? 'n/a' : exitCode} outputBytes=${outputBytes}\n` +
    `[reflection] ${reflection.progressEvidence}` +
    (reflection.issues.length ? ` — issues: ${reflection.issues.join('; ')}` : '') +
    ` — next: ${reflection.nextHint}\n` +
    (run.note ? `[the owner said before this pass] ${run.note}\n` : '') + (outputTail ?? '').trim();
  run.carry = clipCarry((run.carry ? run.carry + '\n\n' : '') + section);
  rec.carryChars = run.carry.length;
  run.passes.push(rec);
  run.passCount += 1;
  run.note = undefined;
  run.ask = (run.pause && ask) || undefined;
  if (outcome === 'killed') run.status = 'stopped';
  else if (run.ask) run.status = 'waiting';
  else if (run.passCount >= run.maxPasses) run.status = 'cap-reached';
  return run;
}

/**
 * @sps improveLoop.requestStop
 * @what Mark the run stopped at the owner's request (the caller kills the live session).
 * @params {LoopRun} run - The loop run (mutated).
 * @sideEffects Mutates run.status to 'stopped' unless already complete.
 * @returns {LoopRun} The same run, for chaining.
 */
export function requestStop(run: LoopRun): LoopRun {
  if (run.status !== 'complete') run.status = 'stopped';
  return run;
}

/**
 * @sps improveLoop.markComplete
 * @what Record the owner's explicit attestation that the objective is met —
 *       the ONLY path to status 'complete'. Agent output never reaches here.
 *       An optional evidence note records the gate evaluation behind it.
 * @params {LoopRun} run - The loop run (mutated).
 * @params {string} [evidence] - Optional owner note (gates run + outcome).
 * @sideEffects Mutates run.status to 'complete', sets completeMs and completionEvidence.
 * @returns {LoopRun} The same run, for chaining.
 * @throws {Error} When the loop is already complete.
 */
export function markComplete(run: LoopRun, evidence?: string): LoopRun {
  if (run.status === 'complete') throw new Error('loop is already complete');
  run.status = 'complete';
  run.completeMs = Date.now();
  run.completionEvidence = (evidence ?? '').trim() || null;
  return run;
}

/**
 * @sps improveLoop.progressSummary
 * @what Derive the process-level trend over the last three passes from their
 *       outcomes only. This is evidence for the owner, never a success verdict.
 * @params {LoopRun} run - The loop run.
 * @sideEffects none
 * @returns {ProgressTrend} 'no-data' | 'improving' | 'stalled' | 'degrading'.
 */
export function progressSummary(run: LoopRun): ProgressTrend {
  const window = run.passes.slice(-3);
  if (!window.length) return 'no-data';
  const oks = window.filter((p) => p.outcome === 'ok').length;
  if (oks === window.length) return 'improving';
  if (oks === 0) return 'degrading';
  return window[window.length - 1].outcome === 'ok' ? 'improving' : 'stalled';
}

/**
 * @sps improveLoop.runView
 * @what Project a run plus its progress trend into the renderer-facing view.
 * @params {LoopRun} run - The loop run.
 * @sideEffects none
 * @returns {LoopRunView} Deep copy with the derived trend.
 */
export function runView(run: LoopRun): LoopRunView {
  return { ...JSON.parse(JSON.stringify(run)) as LoopRun, progress: progressSummary(run) };
}

/**
 * @sps improveLoop.LoopStore
 * @what Persist loop runs (the pass-record trail) as JSON per app data dir,
 *       best-effort like the other stores — losing loop state never breaks a session.
 */
export class LoopStore {
  private doc: LoopRun[] = [];
  private quarantinedPath: string | null = null;

  /**
   * @sps improveLoop.LoopStore.constructor
   * @what Load persisted loop runs from the given file if present. G11: a
   *       corrupt file is quarantined (moved aside) instead of being silently
   *       reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/loops.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'loops.json')) {
    const loaded = loadJsonSafe<LoopRun[]>(this.filePath);
    this.doc = Array.isArray(loaded.doc) ? loaded.doc : [];
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`loops: corrupt state file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps improveLoop.LoopStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps improveLoop.LoopStore.save
   * @params none
   * @what Write the loop runs to the state file atomically (G11: tmp + rename).
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: loop-record loss must never break the app */ }
  }

  /**
   * @sps improveLoop.LoopStore.upsert
   * @what Insert or replace a run (matched by id) and persist.
   * @params {LoopRun} run - The run to store.
   * @sideEffects Mutates the doc and writes the state file.
   * @returns {void}
   */
  upsert(run: LoopRun): void {
    const i = this.doc.findIndex((r) => r.id === run.id);
    if (i === -1) this.doc.push(run);
    else this.doc[i] = run;
    this.save();
  }

  /**
   * @sps improveLoop.LoopStore.find
   * @what Locate a stored run by id.
   * @params {string} id - Loop run identifier.
   * @sideEffects none
   * @returns {LoopRun | null} A deep copy of the stored run, or null.
   */
  find(id: string): LoopRun | null {
    const run = this.doc.find((r) => r.id === id);
    return run ? (JSON.parse(JSON.stringify(run)) as LoopRun) : null;
  }

  /**
   * @sps improveLoop.LoopStore.closeStaleRuns
   * @what Close every persisted 'running' run as 'stopped'. No background
   *       execution is allowed, so any 'running' record at startup is stale
   *       by definition — closing it frees the Run control honestly.
   * @params none
   * @sideEffects Mutates stale runs and writes the state file when any changed.
   * @returns {number} How many runs were closed.
   */
  closeStaleRuns(): number {
    let closed = 0;
    for (const r of this.doc) {
      if (r.status === 'running') { r.status = 'stopped'; closed++; }
    }
    if (closed) this.save();
    return closed;
  }

  /**
   * @sps improveLoop.LoopStore.runsFor
   * @what Read a project's loop runs, newest first.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {LoopRun[]} Deep copies in reverse-creation order.
   */
  runsFor(project: string): LoopRun[] {
    return this.doc
      .filter((r) => r.project === project)
      .slice()
      .reverse()
      .map((r) => JSON.parse(JSON.stringify(r)) as LoopRun);
  }
}
