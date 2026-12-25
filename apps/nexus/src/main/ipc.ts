/**
 * ipc.ts — IPC wiring between the renderer and core/main services:
 * workspaces, runtimes (settings-aware), git status, `.nexus` trees,
 * agent sessions, delegation, worktrees, usage, and settings.
 */
import { IpcMain, dialog, BrowserWindow, safeStorage, shell, app } from 'electron';
import type { WebContents, IpcMainInvokeEvent } from 'electron';
import { readFileSync, existsSync, mkdirSync, rmSync, statSync } from 'fs';
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { parseNexus, serializeNexus, NexusDoc, NexusNode } from '../core/nexus-tree';
import { detectRuntimes, effectiveRuntimes, effectiveRuntime, EffectiveRuntime, resolveSpawnTarget, resolveNodeRuntime, isLocalRuntime, localRuntimeIds, DEFAULT_RUNTIME_TOKEN } from '../core/runtime-registry';
import { findStrata, findLocalServers, onThisComputer } from '../core/local-models';
import { agentTools } from '../core/strata-agent';
import { getGitStatus } from '../core/git-status';
import { commitAll, push as gitPush, diffFile, initRepo, listBranches, createBranch, switchBranch } from '../core/git-commands';
import { collectGitState, analyzeGitState, applyRecovery, FindingKind } from '../core/git-recovery';
import { DelegationLedger, composePrompt } from '../core/delegation';
import { listWorktrees, createWorktree, removeWorktree, resolveWorktree } from '../core/worktree';
import { UsageTracker } from '../core/usage';
import { BoardStore, CardPatch } from '../core/boards';
import { toRtf } from '../core/rtf';
import { ArtifactStore, ArtifactMeta, safeName } from '../core/artifacts';
import { BuildStore, buildReport, StepStatus } from '../core/builds';
import { AutomationStore, ConnectorConfig, matchTriggers, pickNamed, TriggerEvent } from '../core/automation';
import { SkillStore, PluginStore, composeSkillContext } from '../core/skills';
import { TrackerStore, TrackerContext } from '../core/trackers';
import { SettingsStore, RuntimeOverride } from '../core/settings';
import { countActive } from '../core/concurrency';
import { evaluateSpawnGates, delegateBlockMessage, firstLoopRoleProblem, DELEGATE_GATE_ORDER, LOOP_GATE_ORDER } from '../core/spawn-gates';
import { decideTestsRun } from '../core/tests-run';
import { scopedChildEnv } from '../core/child-env';
import { checkOpenable } from '../core/file-open';
import { writeFileAtomic } from '../core/store-io';
import { CredentialStore, CryptoPair } from './credentials';
import { AgentSession, AgentWork, killProcessTree } from './session';
import { capabilitiesFor, buildResumeArgs } from '../core/session-capabilities';
import {
  childrenOf, relayKind, cleanReply, capTail, composeReportBack,
  gateAllowed, gateNeeds, headerGates, RelayResult, GateResult, RELAY_LIMITS,
} from '../core/relay';
import { treeInfo, listTrees } from '../core/tree-library';
import { runRound, HopRequest, HopResult, RelayNote } from '../core/relay-engine';
import { ToolAccess, ToolDriver, LoopStep, toolAccessFor, toolDriverFor, strictestPermission, loopRuntimeFor, readNote } from '../core/loop-tools';
import { ToolTally, countTool } from '../core/agent-events';
import { safeForModel } from '../core/workspace-tools';
import { inspectAttachment, attachmentLabel, formatAttachment, composeMessage, ATTACH_LIMITS } from '../core/attachments';
import { scanPayload } from '../core/egress';
import { parseInput } from '../core/slash-commands';
import {
  LoopRun, LoopStore, LoopRole, PassOutcome, PassRoleRecord,
  startLoop, continueLoop, canRunPass, composePassPrompt, todayLine,
  recordPassEnd, requestStop, markComplete, runView, LOOP_HARD_CAP,
} from '../core/improve-loop';
import {
  RelayItem, PassInfo, parseContract, retrieveSlice, composeRelayPackage, describeWork, captureCap, ownerAsk, isNone,
  composeSynthPrompt, applySynthesis, emptyPipelineState, truncateSection, RELAY_CAPS, SECTION_CAPS,
} from '../core/pipeline';
import { allLimitPresets } from '../core/limits-presets';

/**
 * @sps ipc.buildCryptoPair
 * @params none
 * @what Build the encryption pair backed by Electron safeStorage (OS-level, at rest).
 * @sideEffects none
 * @returns {CryptoPair} Encrypt/decrypt functions that throw when OS encryption is unavailable.
 */
function buildCryptoPair(): CryptoPair {
  return {
    // @sps ipc.buildCryptoPair.encrypt
    // @params {string} s - Plaintext to encrypt.
    // @what Encrypt with OS-level safeStorage.
    // @sideEffects none
    // @returns {Buffer} Ciphertext.
    encrypt: (s: string) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption unavailable');
      return safeStorage.encryptString(s);
    },
    // @sps ipc.buildCryptoPair.decrypt
    // @params {Buffer} b - Ciphertext.
    // @what Decrypt with OS-level safeStorage.
    // @sideEffects none
    // @returns {string} Plaintext.
    decrypt: (b: Buffer) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption unavailable');
      return safeStorage.decryptString(b);
    },
  };
}

/**
 * @sps ipc.runTestSuite
 * @what Run a folder's node:test suite and capture the tail of its output.
 *       G4: inside Electron, process.execPath is the Electron binary, so the
 *       child runs with ELECTRON_RUN_AS_NODE=1 (making it plain Node) and a
 *       scoped allow-listed environment (G7) — never the full app environment.
 * @params {string} cwd - Folder whose test suite should run.
 * @sideEffects Spawns the Node runtime (via Electron in run-as-node mode) as a child process.
 * @returns {Promise<{ok: boolean, code: number, output: string}>} Exit code
 * and the captured output tail (bounded).
 */
function runTestSuite(cwd: string): Promise<{ ok: boolean; code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', 'test/*.test.cjs'],
      { cwd, shell: false, windowsHide: true, timeout: 120000, env: scopedChildEnv({ ELECTRON_RUN_AS_NODE: '1' }) });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', (e: Error) => resolve({ ok: false, code: -1, output: out + String(e) }));
    child.on('close', (code) => resolve({ ok: code === 0, code: code ?? -1, output: out.slice(-6000) }));
  });
}

// G13/G12: module-level handles so main.ts can clean the smoke folder and
// flush debounced stores on quit (registerIpc sets them at construction).
let smokeDataDir: string | null = null;
let usageStore: UsageTracker | null = null;
let trackerStore: TrackerStore | null = null;
/** Set by registerIpc: stops every live session and gate child (app quit). */
let stopAllHook: (() => number) | null = null;
/** A relay/loop gate command that runs longer than this is killed and recorded as an error. */
const GATE_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * @sps ipc.safeSend
 * @what Send an event to a renderer only while its webContents is alive: after
 *       the window closes, Electron throws "Object has been destroyed", which
 *       inside an exit or output callback would skip the bookkeeping after it
 *       (relay hops never resolving, loops stuck 'running').
 * @params {{ send: (channel: string, ...args: unknown[]) => void; isDestroyed?: () => boolean }} wc - Target webContents (or a test double).
 * @params {string} channel - IPC channel.
 * @params {unknown} payload - Event payload.
 * @sideEffects Sends an IPC message to the renderer when it is alive; swallows send errors.
 * @returns {void}
 */
function safeSend(wc: { send: (channel: string, ...args: unknown[]) => void; isDestroyed?: () => boolean }, channel: string, payload: unknown): void {
  try {
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
    wc.send(channel, payload);
  } catch { /* renderer gone mid-send: nothing to deliver to */ }
}

/**
 * @sps ipc.stopAllSessions
 * @what Stop every live agent session and kill running gate commands (called
 *       on app quit so CLI children and their tool processes do not outlive
 *       the app and keep spending tokens); later session starts are refused.
 * @params none
 * @sideEffects Kills child process trees; fires session exit callbacks; blocks new session starts.
 * @returns {number} How many sessions were stopped.
 */
export function stopAllSessions(): number {
  AgentSession.closing = true;
  return stopAllHook ? stopAllHook() : 0;
}

/**
 * @sps ipc.cleanupSmokeData
 * @what Delete the throwaway smoke/snapshot data folder (G13). No-op in
 *       normal mode. Called by main.ts when a probe run finishes.
 * @params none
 * @sideEffects Removes the data/smoke-<ms> directory when one was created.
 * @returns {void}
 */
export function cleanupSmokeData(): void {
  if (!smokeDataDir) return;
  try { rmSync(smokeDataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  smokeDataDir = null;
}

/**
 * @sps ipc.flushAllStores
 * @what Cancel pending debounced saves and write usage/trackers now (G12).
 *       Called on quit so in-memory totals are never lost.
 * @params none
 * @sideEffects Writes the usage and tracker state files.
 * @returns {void}
 */
export function flushAllStores(): void {
  if (usageStore) usageStore.flush();
  if (trackerStore) trackerStore.flush();
}

/** Per-pass shared state for the loop phase machine (plan → delegate → synthesize). */
interface LoopPassCtx {
  run: LoopRun;
  event: import('electron').IpcMainInvokeEvent;
  cwd: string;
  opts: { reasoning: string; permission: string; tokenLimit: number };
  context?: string;
  tags?: Record<string, string>;
  startedMs: number;
  /** Total output bytes across every session of this pass. */
  totalBytes: number;
  /** Latest non-empty session output tail (carry material for the pass record). */
  tail: string;
  /** The plan session's reply, handed to every delegated role. */
  planTail: string;
  roleRecords: PassRoleRecord[];
  reports: Array<{ node: string; kind: 'task' | 'review'; tail: string }>;
  /** Node names whose paused gate refuses dispatch for this pass (no spawn). */
  paused: Set<string>;
  /** D13 relay cycle: this cycle's parsed contract blocks, tree order. */
  blocks: RelayItem[];
  /** Owner Q8: tree snapshot the pass's relay round walks (cycle-start snapshot). */
  nodes: NexusNode[];
  /** Owner Q8: header-gate results (and halt note) handed to synthesis. */
  gatesText: string;
  /** The tree file on disk (null = the run has none). */
  treePath: string | null;
  /** Where the tree says its results go ('' = it does not say). */
  files: string;
  /** Per-node Permissions from the UI; the stricter of the node's and the loop node's applies. */
  permissions: Record<string, string>;
}

/**
 * @sps ipc.passInfo
 * @what What every session of the current pass is told about the loop: the objective, the pass, where the results go, and the owner's note.
 * @params {LoopPassCtx} pc - Per-pass shared state.
 * @sideEffects none
 * @returns {PassInfo} The pass information.
 */
function passInfo(pc: LoopPassCtx): PassInfo {
  return { objective: pc.run.objective, pass: pc.run.passCount + 1, maxPasses: pc.run.maxPasses, note: pc.run.note, files: pc.files };
}

/**
 * @sps ipc.hasNpmScript
 * @what Tell whether a project's package.json has a script of that name.
 * @params {string} cwd - Project folder.
 * @params {string} name - Script name.
 * @sideEffects Reads package.json.
 * @returns {boolean} True when it exists.
 */
function hasNpmScript(cwd: string, name: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    return typeof pkg.scripts?.[name] === 'string';
  } catch { return false; }
}

/**
 * @sps ipc.registerIpc
 * @what Register every IPC handler on the given IpcMain instance.
 * @params {IpcMain} ipc - Electron ipcMain.
 * @sideEffects Registers handlers; agent handlers spawn/kill child processes, read/write files, and store encrypted credentials.
 * @returns {void}
 */
export function registerIpc(ipc: IpcMain): void {
  // G13: under --smoke/--snapshot every store lives in a throwaway folder, so
  // probe runs never pollute the real data/ stores. main.ts deletes the folder
  // when the run ends (cleanupSmokeData).
  const SMOKE_MODE = process.argv.includes('--smoke') || process.argv.includes('--snapshot');
  smokeDataDir = SMOKE_MODE ? path.resolve(__dirname, '..', '..', 'data', 'smoke-' + Date.now()) : null;
  // @sps ipc.smokeFile
  // @what Resolve a store file name inside the smoke folder, or undefined in
  //       normal mode (the store constructor then uses its real default).
  // @params {string} name - Store file name inside the data directory.
  // @sideEffects none
  // @returns {string | undefined} The smoke path, or undefined.
  const smokeFile = (name: string): string | undefined =>
    smokeDataDir ? path.join(smokeDataDir, name) : undefined;
  const sessions = new Map<number, AgentSession>();
  const sessionTask = new Map<number, number>();
  const sessionProject = new Map<number, string>();
  const ledger = new DelegationLedger();
  const usage = new UsageTracker(smokeFile('usage.json'));
  const boards = new BoardStore(smokeFile('boards.json'));
  const artifacts = new ArtifactStore(smokeFile('artifacts'));
  const builds = new BuildStore(smokeFile('builds.json'));
  const automation = new AutomationStore(smokeFile('automation.json'));
  const skills = new SkillStore(smokeFile('skills.json'));
  const plugins = new PluginStore(smokeFile('plugins'));
  const trackers = new TrackerStore(smokeFile('trackers.json'));
  const loops = new LoopStore(smokeFile('loops.json'));
  usageStore = usage;
  trackerStore = trackers;
  // No background execution: any persisted 'running' run at startup is stale
  // by definition — close it so the Run control is never blocked by a ghost.
  loops.closeStaleRuns();
  // Live loop runs: run id → { run, current pass session id }.
  // treePath: where the run's tree file really is. Kept in memory only: a tree in
  // the owner's project lies outside the app directory, and records never carry
  // absolute paths (run.treeFile).
  const activeLoops = new Map<string, { run: LoopRun; sessionId: number | null; treePath: string | null; installed: string[] | null }>();
  /** Runtimes the latest check found usable, in list order (null before the first check). */
  let installed: string[] | null = null;
  // Gate commands currently running (killed on app quit).
  const liveGates = new Set<ChildProcess>();
  // @sps ipc.registerIpc.stopAll
  // @what Stop every session in the session map and kill live gate children.
  // @params none
  // @sideEffects Kills child process trees; fires exit callbacks; clears liveGates.
  // @returns {number} Sessions stopped.
  stopAllHook = (): number => {
    let stopped = 0;
    for (const s of [...sessions.values()]) {
      try { if (s.stop()) stopped += 1; } catch { /* already gone */ }
    }
    for (const g of liveGates) killProcessTree(g);
    liveGates.clear();
    return stopped;
  };
  // Per-session tracker dimension tags (client/product/chat/build labels).
  const sessionTags = new Map<number, Record<string, string>>();
  // Concurrency bindings (Constraint 8 / D7): sid → the node the session runs
  // on, and sid → the source node that delegated it (subagent slot). Counted
  // against per-project ceilings at spawn time; released on exit/stop.
  const sessionNodeBind = new Map<number, string>();
  const sessionFromBind = new Map<number, string>();
  // Tree-wide ceiling (owner Q4): the exact set of sessions alive right now —
  // entries are removed when a session exits (releaseBindings), so a finished
  // session never counts against the ceiling (and the sessions map cannot
  // leak finished sessions).
  const liveSessions = new Set<number>();
  /** Questions of agents that wait for the owner, by number: whose they are and how to answer them. */
  const asks = new Map<number, { session: number; answer: (text: string) => void }>();
  let nextAsk = 1;
  // G6: exact paths the app itself wrote via owner-chosen save dialogs (e.g.
  // RTF exports). These may be opened even outside the workspace/data roots;
  // agent-produced files may not.
  const appWritten = new Set<string>();
  // G9 (owner Q3): per-project runtime disable list — empty means every
  // visible runtime is allowed; disabled runtimes never spawn for the project.
  // @sps ipc.assertRuntimeAllowed
  // @what Refuse a runtime the owner disabled for the project (before any spawn).
  // @params {string} project - Project key (workspace basename).
  // @params {string} runtime - Runtime id about to be spawned.
  // @sideEffects none
  // @returns {void}
  // @throws {Error} When the runtime is disabled for the project.
  const assertRuntimeAllowed = (project: string, runtime: string): void => {
    if (settings.getDisabledRuntimes(project).includes(runtime)) {
      throw new Error(`runtime '${runtime}' is disabled for project '${project}' (Settings → Disabled runtimes)`);
    }
  };
  // Owner Q4: the tree-wide active-session ceiling — a configurable maximum
  // across the entire agent tree, checked at every spawn point so uncontrolled
  // delegation can never consume more than the configured resource budget.
  // @sps ipc.treeCeilingReached
  // @what Tell whether the tree-wide active-session ceiling is reached.
  // @params none
  // @sideEffects none
  // @returns {boolean} True when no further session may spawn.
  const treeCeilingReached = (): boolean => liveSessions.size >= settings.getTreeMaxSessions();
  // @sps ipc.liveSession
  // @params {number} id - Session id.
  // @what Tell whether a session id is still live in the sessions map.
  // @sideEffects none
  // @returns {boolean} True when the session is live.
  const liveSession = (id: number): boolean => sessions.has(id);
  // @sps ipc.dropAsks
  // @what Close the questions of a session nobody has to answer any more, because its turn has ended.
  // @params {number} sid - Session id.
  // @sideEffects Mutates asks; answers them with nothing.
  // @returns {void}
  const dropAsks = (sid: number): void => {
    for (const [n, a] of asks) if (a.session === sid) { asks.delete(n); a.answer(''); }
  };
  // @sps ipc.chatWork
  // @what Show in a chat what its agent does with its tools, and put the agent's questions to the owner there.
  // @params {WebContents} sender - The window.
  // @params {number} id - The chat's session.
  // @sideEffects none
  // @returns {AgentWork} The callbacks for the session.
  const chatWork = (sender: WebContents, id: number): AgentWork => ({
    // @sps ipc.chatWork.onTool
    // @what Show one tool event in the chat.
    // @params {ToolEvent} e - The event.
    // @sideEffects Sends relay:note.
    // @returns {void}
    onTool: (e) => {
      safeSend(sender, 'relay:note', { sessionId: id, text: `${e.tool} ${e.detail}${e.state === 'running' ? '' : ' → ' + e.state}`,
        meta: { kind: 'tool', session: id, callId: e.id, tool: e.tool, detail: e.detail, outcome: e.state === 'running' ? undefined : e.state } });
    },
    // @sps ipc.chatWork.ask
    // @what Put one question into the chat and wait for the owner's answer (agent:answer).
    // @params {AgentAsk} q - The question.
    // @sideEffects Mutates asks; sends agent:ask.
    // @returns {Promise<string>} The answer; '' when the turn ended first or the owner skipped it.
    ask: (q) => new Promise((resolve) => {
      const ask = nextAsk++;
      asks.set(ask, { session: id, answer: resolve });
      safeSend(sender, 'agent:ask', { id, ask, ...q });
    }),
  });
  // @sps ipc.releaseBindings
  // @params {number} sid - Session id whose bindings are released.
  // @what Drop a finished session's concurrency bindings and every map tied
  //       to it (exit or stop) — the sessions map never leaks finished
  //       sessions and a later Stop cannot mark a finished task 'failed'.
  // @sideEffects Mutates sessionNodeBind, sessionFromBind, sessions,
  // sessionTask, sessionProject, sessionTags, and liveSessions; closes the session's questions.
  // @returns {void}
  const releaseBindings = (sid: number): void => {
    dropAsks(sid);
    sessionNodeBind.delete(sid);
    sessionFromBind.delete(sid);
    // Full cleanup on exit: the session object is finished, so every map tied
    // to it is released — the sessions map never leaks finished sessions and
    // a later Stop can never mark a finished task 'failed'.
    sessions.delete(sid);
    sessionTask.delete(sid);
    sessionProject.delete(sid);
    sessionTags.delete(sid);
    liveSessions.delete(sid);
  };

  // @sps ipc.trackUsage
  // @what Record one usage event into every tracker (built-in + custom),
  // merging the session tags with the project dimension. Best-effort:
  // tracker failures never break sessions.
  // @params {string} project - Project key (internalProject dimension).
  // @params {Record<string, string>} tags - Session dimension tags.
  // @params {{session?: boolean, request?: boolean, bytes?: number}} ev - Event counters.
  // @sideEffects Persists tracker aggregation.
  // @returns {void}
  const trackUsage = (project: string, tags: Record<string, string>, ev: { session?: boolean; request?: boolean; bytes?: number }): void => {
    try {
      const merged = { internalProject: project, ...tags };
      for (const def of trackers.listTrackers()) trackers.record(def.id, merged, ev);
    } catch { /* best-effort */ }
  };
  // Last workspace directory used per project (for connector-routed agent
  // starts triggered by automation, which have no renderer-supplied cwd).
  const lastCwd = new Map<string, string>();

  // @sps ipc.runAutomationTriggers
  // @what Execute every enabled trigger's workflow for an event: local
  // in-app actions only (notify → renderer event, create-card /
  // append-note → board store). A step that cannot be done says why;
  // failures are swallowed so automation can never break agent sessions.
  // @params {string} project - Project key.
  // @params {TriggerEvent} event - The event that fired.
  // @params {WebContents} sender - Renderer to notify.
  // @params {string} agent - Name of the agent whose session ended; stands for {agent} in texts.
  // @sideEffects May send IPC events and mutate board state.
  // @returns {void}
  const runAutomationTriggers = (project: string, event: TriggerEvent, sender: WebContents, agent: string): void => {
    try {
      const workflows = automation.listWorkflows(project);
      for (const trigger of matchTriggers(automation.listTriggers(project), event)) {
        const wf = workflows.find((w) => w.id === trigger.workflowId);
        if (!wf) continue;
        for (const step of wf.steps) {
          const p = Object.fromEntries(Object.entries(step.params).map(([k, v]) => [k, v.split('{agent}').join(agent || 'an agent')]));
          const board = pickNamed(boards.listBoards(project), p.board ?? p.boardId, (b) => b.name);
          if (step.action === 'notify') {
            safeSend(sender, 'automation:notify', { project, text: p.text || `${agent || 'an agent'} is done` });
          } else if (step.action === 'create-card') {
            const col = board && (pickNamed(board.columns, p.column ?? p.columnId, (c) => c.title) ?? board.columns[0]);
            if (col && p.title) boards.addCard(project, board.id, col.id, p.title, p.notes ?? '');
            else safeSend(sender, 'automation:notify', { project, text: `create-card skipped: ${col ? 'it has no title' : `there is no board '${p.board ?? p.boardId ?? ''}'`}` });
          } else if (step.action === 'append-note') {
            const want = p.card ?? p.cardId;
            const card = board && want ? pickNamed(board.cards, want, (c) => c.title) : undefined;
            if (card) boards.updateCard(project, board!.id, card.id, { notes: (card.notes ? card.notes + '\n' : '') + (p.text ?? '') });
            else safeSend(sender, 'automation:notify', { project, text: `append-note skipped: there is no card '${want ?? ''}'` });
          } else if (step.action === 'start-agent') {
            // Connector-backed agent routing (FOUNDATION.MD §5 Phase 3):
            // only an explicitly enabled connector can route a session.
            const want = p.connection ?? p.connectorId ?? '';
            const conn = automation.listConnectors(project).find((c) => c.id === want);
            if (!conn || !conn.enabled) {
              safeSend(sender, 'automation:notify', { project, text: `start-agent skipped: connection '${want}' is missing or switched off` });
              continue;
            }
            if (!p.prompt) {
              safeSend(sender, 'automation:notify', { project, text: 'start-agent skipped: it has no prompt' });
              continue;
            }
            const cwd = lastCwd.get(project);
            if (!cwd) {
              safeSend(sender, 'automation:notify', { project, text: 'start-agent skipped: no workspace used yet for this project' });
              continue;
            }
            const cfg: EffectiveRuntime = {
              id: 'connector:' + conn.id,
              exe: '',
              api: true,
              baseUrl: conn.baseUrl,
              model: conn.model || undefined,
              provider: conn.kind === 'anthropic' ? 'anthropic' : 'openai',
            };
            const session = new AgentSession(cwd);
            session.setChatOptions({ reasoning: 'off', permission: 'auto', tokenLimit: 0 });
            if (cfg.provider === 'anthropic') session.setAnthropicAuth({ apiKey: credentials.getKey('anthropic') });
            // G14: API-reported token counts are recorded as real (CLI stays estimated).
            session.setUsageReporter((u) => usage.recordTokens(project, u));
            const sid = nextId++;
            sessions.set(sid, session);
            liveSessions.add(sid);
            sessionProject.set(sid, project);
            usage.recordSession(project);
            usage.recordRequest(project);
            safeSend(sender, 'automation:notify', { project, text: `asked '${conn.id}'` });
            // One question, one answer: no chat belongs to this session, so
            // an open one could never be stopped and would hold a place under
            // the session ceiling. The answer travels with the notice.
            let reply = '';
            session.start(cfg, p.prompt, (_stream, text) => {
              usage.recordOutput(project, Buffer.byteLength(text));
              reply += text;
            }, (code) => {
              // No trigger re-fire here: automation-started sessions must
              // never recurse into trigger execution.
              releaseBindings(sid);
              safeSend(sender, 'agent:exit', { id: sid, code });
              safeSend(sender, 'automation:notify', { project, text: `'${conn.id}' ${code === 0 ? 'answered' : 'gave no answer'}`, reply: reply.replace(/^\[nexus\] .* API session.*\n/, '').trim() });
            }, undefined, true);
          }
        }
      }
    } catch { /* automation is best-effort */ }
  };
  const settings = new SettingsStore(smokeFile('settings.json'));
  const credentials = new CredentialStore(buildCryptoPair(), smokeFile('credentials.enc'));
  // Where Strata answered at the last check: its app moves to another port when the usual one is taken.
  let strataAt = '';
  // What Strata's own agent could do there (core/strata-agent); undefined without one.
  let strataTools: string[] | undefined;
  // @sps ipc.runtimeSettings
  // @what Read the owner's runtime settings, with the address at which Strata was found and the tools of its agent.
  // @params none
  // @sideEffects none
  // @returns {Record<string, RuntimeOverride>} Runtime id to settings.
  const runtimeSettings = (): Record<string, RuntimeOverride> => {
    const all = settings.all();
    return strataAt ? { ...all, 'strata-api': { ...all['strata-api'], baseUrl: strataAt, agentTools: strataTools } } : all;
  };
  // @sps ipc.lookForStrata
  // @what Find out where Strata answers and what its own agent can do there. When it answers nowhere, the last known address and tools stay: a busy server must not send a running loop elsewhere. An address on another computer is the owner's own choice and stays as entered; Strata's agent is not used there.
  // @params none
  // @sideEffects Asks this computer for Strata's models and tools; sets strataAt and strataTools.
  // @returns {Promise<void>} Resolves when it is known.
  const lookForStrata = async (): Promise<void> => {
    const entered = settings.all()['strata-api']?.baseUrl;
    const found = entered && !onThisComputer(entered) ? '' : await findStrata(entered);
    if (entered && !onThisComputer(entered)) strataAt = '';
    if (!found) return;
    if (found !== strataAt) strataTools = undefined;
    strataAt = found;
    const tools = await agentTools(found);
    if (tools) strataTools = tools.length ? tools : undefined;
  };
  let nextId = 1;
  // @sps ipc.projectOf
  // @what Derive the usage-tracking project key from a workspace directory.
  // @params {string} cwd - Workspace directory.
  // @sideEffects none
  // @returns {string} Basename of the directory ('default' when empty).
  const projectOf = (cwd: string): string => path.basename(cwd) || 'default';

  // @sps ipc.sessionCwd
  // @what Resolve the working directory for a session: the workspace, or the
  //       node's worktree directory when a branch is recorded on the node.
  // @params {string} cwd - Workspace directory.
  // @params {string} [branch] - Worktree branch recorded on the node (none = workspace).
  // @sideEffects none (read-only resolution: existence check + local git list).
  // @returns {string | null} The session cwd, or null when the branch has no worktree.
  const sessionCwd = (cwd: string, branch?: string): string | null => {
    if (!branch) return cwd;
    return resolveWorktree(cwd, branch);
  };

  ipc.handle('workspace:open', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return res.canceled ? null : res.filePaths[0];
  });

  ipc.handle('runtimes:detect', async () => {
    await lookForStrata();
    const found = await detectRuntimes(runtimeSettings(), undefined, undefined, (id) => credentials.hasKey(id));
    installed = Object.keys(found).filter((id) => found[id].available);
    return found;
  });

  // Owner 2026-12-25: which model servers run on this computer.
  ipc.handle('local-models:find', async () => {
    await lookForStrata();
    return findLocalServers(effectiveRuntimes(runtimeSettings()));
  });

  ipc.handle('runtimes:effective', () => effectiveRuntimes(runtimeSettings()));

  // In-app download option for missing CLIs (standard package tier; D8/R2).
  // Opens the runtime's official page — never a bundled binary.
  ipc.handle('runtimes:download', async (_event, id: string) => {
    const cfg = effectiveRuntime(id, runtimeSettings());
    if (!cfg || !cfg.downloadUrl) return { ok: false, error: 'no download page for this runtime' };
    if (!/^https:\/\//i.test(cfg.downloadUrl)) return { ok: false, error: 'invalid download URL' };
    await shell.openExternal(cfg.downloadUrl);
    return { ok: true };
  });

  // Owner 2026-12-25 (agents look things up on the web): a source an agent
  // names opens in the owner's own browser, only on a click.
  ipc.handle('link:open', async (_event, address: string) => {
    let to: URL;
    try { to = new URL(String(address)); } catch { return { ok: false, error: 'That is not a web address.' }; }
    if (!/^https?:$/.test(to.protocol) || to.username || to.password) return { ok: false, error: 'Only ordinary web pages can be opened from here.' };
    await shell.openExternal(to.href);
    return { ok: true };
  });

  ipc.handle('git:status', (_event, cwd: string) => getGitStatus(cwd));
  // Owner Q4 (Git commit/push UI): write commands run only on explicit
  // owner-confirmed UI actions; push traffic belongs to the system git
  // (disclosed, D6 principle — never filtered by Nexus).
  ipc.handle('git:commit', (_event, cwd: string, message: string) => commitAll(cwd, message));
  ipc.handle('git:push', (_event, cwd: string) => gitPush(cwd));
  ipc.handle('git:diff', (_event, cwd: string, filePath: string) => diffFile(cwd, filePath));
  ipc.handle('git:init', (_event, cwd: string) => initRepo(cwd));
  // Owner Q10b (2026-12-11): branch list / create / switch. Switching (and
  // create-and-switch) changes the files every agent sees, so it is refused
  // while any agent session is live — stop them first.
  ipc.handle('git:branches', (_event, cwd: string) => listBranches(cwd));
  ipc.handle('git:branch-create', (_event, cwd: string, name: string, switchTo: boolean) => {
    if (switchTo && liveSessions.size > 0) return { ok: false, output: `${liveSessions.size} agent session(s) running — stop them before switching branches` };
    return createBranch(cwd, name, !!switchTo);
  });
  ipc.handle('git:switch', (_event, cwd: string, name: string) => {
    if (liveSessions.size > 0) return { ok: false, output: `${liveSessions.size} agent session(s) running — stop them before switching branches` };
    return switchBranch(cwd, name);
  });

  // Advanced git mismatch recovery (FOUNDATION.MD §4.3, §5 Phase 3 item 4).
  // Analysis is read-only; fixes are limited to safe local commands.
  ipc.handle('git:analyze', (_event, cwd: string) => analyzeGitState(collectGitState(cwd)));

  ipc.handle('git:recover', (_event, cwd: string, kind: FindingKind, params: Record<string, string>) =>
    applyRecovery(cwd, kind, params ?? {}));

  // Owner 2026-12-09: tree paths may be relative (the default tree is
  // presets/recursive-self-improvement.nexus); resolve against the app root so loads and
  // saves agree without absolute paths in persisted state.
  // @sps ipc.resolveTreePath
  // @what Resolve a tree file path, joining relative paths to the app root.
  // @params {string} file - Tree file path (absolute or app-relative).
  // @sideEffects none
  // @returns {string} The absolute path.
  const resolveTreePath = (file: string): string =>
    (path.isAbsolute(file) ? file : path.join(app.getAppPath(), file));

  ipc.handle('tree:load', (_event, file: string) => {
    const text = readFileSync(resolveTreePath(file), 'utf8');
    return { ...parseNexus(text), info: treeInfo(text, file) };
  });

  // The trees a person can choose from: the ones shipped with the app, and the
  // .nexus files at the top of the open project.
  ipc.handle('tree:library', (_event, cwd?: string) => [
    ...(cwd ? listTrees(cwd, true, (name) => path.join(cwd, name)) : []),
    ...listTrees(path.join(app.getAppPath(), 'presets'), false, (name) => 'presets/' + name),
  ]);

  // Native file picker for .nexus trees (removes the path-typing limitation).
  ipc.handle('tree:pick', async (event, save?: boolean) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const filters = [{ name: 'Nexus tree', extensions: ['nexus'] }];
    if (save) {
      const opts = { defaultPath: 'my-tree.nexus', filters };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      return res.canceled || !res.filePath ? null : res.filePath;
    }
    const opts = { properties: ['openFile' as const], filters };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return res.canceled ? null : res.filePaths[0];
  });

  // Owner Q10e (2026-12-11): chat attachments. The owner picks a text file in
  // a native dialog; it is size/binary-checked and scanned for secrets and
  // absolute local paths (refused for every runtime — CLI agents send what they
  // receive unfiltered, D6) and returned as a labelled block. Nothing is sent
  // here: the block rides on the owner's next Send.
  ipc.handle('attach:pick', async (event, workspace: string | null) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = { properties: ['openFile' as const], defaultPath: workspace ?? undefined };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    const file = res.filePaths[0];
    const label = attachmentLabel(file, workspace);
    let size = 0;
    let bytes: Buffer;
    try {
      size = statSync(file).size;
      bytes = size > ATTACH_LIMITS.FILE_BYTES ? Buffer.alloc(0) : readFileSync(file);
    } catch {
      return { ok: false, label, error: 'file could not be read' };
    }
    const check = inspectAttachment(bytes, size);
    if (!check.ok || check.text === undefined) return { ok: false, label, error: check.error };
    const scan = scanPayload(check.text);
    if (scan.secrets.length) return { ok: false, label, error: `looks like it contains a secret (${scan.secrets.join(', ')}) — not attached` };
    if (scan.localPaths.length) return { ok: false, label, error: 'contains absolute local paths — not attached (they must not leave this machine)' };
    const block = formatAttachment(label, check.text);
    return { ok: true, label, block, chars: block.length };
  });
  ipc.handle('attach:compose', (_event, message: string, blocks: string[]) => composeMessage(message, Array.isArray(blocks) ? blocks : []));

  ipc.handle('tree:save', (_event, file: string, doc: NexusDoc) => {
    // G11: the tree file is written atomically — a crash mid-save can never
    // truncate the owner's saved tree.
    writeFileAtomic(resolveTreePath(file), serializeNexus(doc));
    return true;
  });

  ipc.handle('settings:all', () => settings.all());

  // Owner-configurable loop pass ceiling (default LOOP_HARD_CAP, bound 1..LOOP_ABS_MAX = 2,000,000,000).
  ipc.handle('loop-cap:get', () => settings.getLoopMaxPasses(LOOP_HARD_CAP));
  ipc.handle('loop-cap:set', (_event, value: number) => settings.setLoopMaxPasses(value));
  ipc.handle('loop-setup:get', () => settings.getLoopSetup());
  ipc.handle('loop-setup:set', (_event, patch: { tools?: string; ownRuntimes?: boolean; pause?: boolean }) => settings.setLoopSetup(patch ?? {}));

  // Per-project concurrency ceilings (Constraint 8 / D7; defaults 2 ops / 1 subagent).
  ipc.handle('concurrency:get', (_event, project: string) => settings.getProjectConcurrency(project));
  ipc.handle('concurrency:set', (_event, project: string, patch: { maxOperations?: number; maxSubagents?: number; sessionTimeoutMinutes?: number }) =>
    settings.setProjectConcurrency(project, patch));
  // G9 (owner Q3): per-project runtime disable list — empty means all allowed.
  ipc.handle('project-runtimes:get', (_event, project: string) => settings.getDisabledRuntimes(project));
  ipc.handle('project-runtimes:set', (_event, project: string, list: unknown) => settings.setDisabledRuntimes(project, list));
  // Owner Q4: the tree-wide active-session ceiling.
  ipc.handle('tree-cap:get', () => settings.getTreeMaxSessions());
  ipc.handle('tree-cap:set', (_event, value: number) => settings.setTreeMaxSessions(value));

  ipc.handle('negotiation-cap:get', () => settings.getNegotiationMaxRounds());
  ipc.handle('negotiation-cap:set', (_event, value: number) => settings.setNegotiationMaxRounds(value));

  // Relay & pipeline limits (the "locks"): explicit, user-adjustable caps that
  // govern how much text the relay and the loop pipeline carry. The UI reads
  // current + defaults so every limit is visible, never hidden; set merges a
  // patch (clamped in the store) and returns the resolved set.
  ipc.handle('relay-limits:get', () => ({ current: settings.getRelayLimits(), defaults: { ...RELAY_LIMITS } }));
  ipc.handle('relay-limits:set', (_event, patch: Record<string, unknown>) => settings.setRelayLimits(patch ?? {}));
  ipc.handle('pipeline-caps:get', () => ({
    current: settings.getPipelineCaps(),
    defaults: {
      sections: { SUMMARY: SECTION_CAPS.SUMMARY, DATA: SECTION_CAPS.DATA, STATE_CHANGES: SECTION_CAPS.STATE_CHANGES },
      relay: { ...RELAY_CAPS },
    },
  }));
  ipc.handle('pipeline-caps:set', (_event, patch: { sections?: Record<string, unknown>; relay?: Record<string, unknown> }) =>
    settings.setPipelineCaps(patch ?? {}));
  // Named limit presets (low = the built-in defaults; medium/high/ultra scale
  // them) — the settings UI offers them as one-click starting points.
  ipc.handle('limits-presets:get', () => allLimitPresets());
  // Owner 2026-12-09: machine-level preferred runtime (test environment).
  // Owner 2026-12-25: it is always a local one, never a cloud runtime.
  // @sps ipc.machineDefault
  // @what Read the default runtime of this computer; a saved one that is not local (any more) does not count.
  // @params none
  // @sideEffects none
  // @returns {string} Its id, or '' when none is set.
  const machineDefault = (): string => {
    const rt = effectiveRuntime(settings.getDefaultRuntime(), runtimeSettings());
    return rt && isLocalRuntime(rt) ? rt.id : '';
  };
  ipc.handle('default-runtime:get', () => machineDefault());
  ipc.handle('default-runtime:set', (_event, value: string) => {
    const rt = effectiveRuntime((value ?? '').trim(), runtimeSettings());
    if (rt && !isLocalRuntime(rt)) throw new Error(`${rt.id} does not run on this computer or in your network, so it cannot be the default. Choose it for single agents instead.`);
    return settings.setDefaultRuntime(value);
  });

  ipc.handle('settings:set', (_event, id: string, patch: RuntimeOverride) => {
    settings.setRuntime(id, patch);
    if (id === 'strata-api' && 'baseUrl' in patch) strataAt = '';
    return true;
  });

  ipc.handle('settings:remove', (_event, id: string) => settings.removeRuntime(id));

  ipc.handle('runtime:hasKey', (_event, id: string) => credentials.hasKey(id));

  ipc.handle('runtime:setKey', (_event, id: string, key: string) => {
    try {
      credentials.setKey(id, key);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  ipc.handle('agent:start', async (event, cwd: string, runtime: string, prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string) => {
    const cfg = effectiveRuntime(runtime, runtimeSettings());
    if (!cfg) throw new Error(`runtime '${runtime}' is not allow-listed`);
    const workCwd = sessionCwd(cwd, worktreeBranch);
    if (workCwd === null) throw new Error(`worktree branch '${worktreeBranch}' has no worktree — create it from the agent inspector first`);
    const project = projectOf(cwd);
    // G9 (owner Q3): the owner's per-project runtime list is enforced before any spawn.
    assertRuntimeAllowed(project, runtime);
    // Owner Q4: the tree-wide ceiling is checked before any spawn.
    if (treeCeilingReached()) throw new Error(`tree-wide session ceiling reached (${settings.getTreeMaxSessions()}) — stop a session first`);
    // Constraint 8 (D7): per-agent operation ceiling, configurable per project.
    if (nodeName) {
      const ceil = settings.getProjectConcurrency(project);
      if (countActive(sessionNodeBind, nodeName, liveSession) >= ceil.maxOperations) {
        throw new Error(`concurrency ceiling for '${nodeName}' reached (${ceil.maxOperations} operations) — stop a session first`);
      }
    }
    const session = new AgentSession(workCwd);
    session.setChatOptions(opts ?? { reasoning: 'off', permission: 'auto', tokenLimit: 0 });
    session.setContext(context ?? '');
    if (cfg.provider === 'anthropic') session.setAnthropicAuth({ apiKey: credentials.getKey('anthropic') });
    // G14: API-reported token counts are recorded as real (CLI stays estimated).
    session.setUsageReporter((u) => usage.recordTokens(project, u));
    const id = nextId++;
    sessions.set(id, session);
    liveSessions.add(id);
    sessionNodeBind.set(id, nodeName ?? '');
    lastCwd.set(project, cwd);
    usage.recordSession(project);
    if (prompt) usage.recordRequest(project);
    sessionProject.set(id, project);
    sessionTags.set(id, tags ?? {});
    trackUsage(project, tags ?? {}, { session: true, request: !!prompt });
    session.setAgentWork(chatWork(event.sender, id));
    // @sps ipc.registerIpc.onTurn
    // @what Tell the window that the session works or waits; a finished turn has no open questions.
    // @params {boolean} busy - Whether it works.
    // @sideEffects Closes the session's questions; sends agent:turn.
    // @returns {void}
    session.setTurnReporter((busy) => { if (!busy) dropAsks(id); safeSend(event.sender, 'agent:turn', { id, busy }); });
    session.start(cfg, prompt, (stream, text) => {
      usage.recordOutput(project, Buffer.byteLength(text));
      trackUsage(project, sessionTags.get(id) ?? {}, { bytes: Buffer.byteLength(text) });
      safeSend(event.sender, 'agent:output', { id, stream, text });
    }, (code) => {
      releaseBindings(id);
      safeSend(event.sender, 'agent:exit', { id, code });
      runAutomationTriggers(project, 'session-exit', event.sender, nodeName ?? '');
    });
    return id;
  });

  // Resume a prior CLI session (rich session mode). Resume args come from the
  // runtime's capabilities; runtimes without resumption support fail gracefully.
  // Starting is zero-traffic (empty prompt) — resuming loads prior context, it
  // does not send a new message (owner invariant: only Send/Delegate communicate).
  ipc.handle('agent:resume', async (event, cwd: string, runtime: string, sessionId: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string) => {
    const cfg = effectiveRuntime(runtime, runtimeSettings());
    if (!cfg) throw new Error(`runtime '${runtime}' is not allow-listed`);
    const workCwd = sessionCwd(cwd, worktreeBranch);
    if (workCwd === null) throw new Error(`worktree branch '${worktreeBranch}' has no worktree — create it from the agent inspector first`);
    const project = projectOf(cwd);
    // G9 (owner Q3): per-project runtime list enforced before any spawn.
    assertRuntimeAllowed(project, runtime);
    // Owner Q4: the tree-wide ceiling is checked before any spawn.
    if (treeCeilingReached()) throw new Error(`tree-wide session ceiling reached (${settings.getTreeMaxSessions()}) — stop a session first`);
    if (nodeName) {
      const ceil = settings.getProjectConcurrency(project);
      if (countActive(sessionNodeBind, nodeName, liveSession) >= ceil.maxOperations) {
        throw new Error(`concurrency ceiling for '${nodeName}' reached (${ceil.maxOperations} operations) — stop a session first`);
      }
    }
    const caps = capabilitiesFor(runtime);
    const mode = sessionId && sessionId.trim() ? 'by-id' : 'continue';
    const resumeArgs = buildResumeArgs(caps, mode, sessionId);
    if (!resumeArgs) {
      return { ok: false, error: `runtime '${runtime}' does not support session resumption (${mode === 'by-id' ? 'resume by id' : 'continue last'})` };
    }
    const session = new AgentSession(workCwd);
    session.setChatOptions(opts ?? { reasoning: 'off', permission: 'auto', tokenLimit: 0 });
    session.setContext(context ?? '');
    if (cfg.provider === 'anthropic') session.setAnthropicAuth({ apiKey: credentials.getKey('anthropic') });
    // G14: API-reported token counts are recorded as real (CLI stays estimated).
    session.setUsageReporter((u) => usage.recordTokens(project, u));
    const id = nextId++;
    sessions.set(id, session);
    liveSessions.add(id);
    sessionNodeBind.set(id, nodeName ?? '');
    lastCwd.set(project, cwd);
    usage.recordSession(project);
    sessionProject.set(id, project);
    sessionTags.set(id, tags ?? {});
    trackUsage(project, tags ?? {}, { session: true, request: false });
    session.setTurnReporter((busy) => safeSend(event.sender, 'agent:turn', { id, busy }));
    session.start(cfg, '', (stream, text) => {
      usage.recordOutput(project, Buffer.byteLength(text));
      trackUsage(project, sessionTags.get(id) ?? {}, { bytes: Buffer.byteLength(text) });
      safeSend(event.sender, 'agent:output', { id, stream, text });
    }, (code) => {
      releaseBindings(id);
      safeSend(event.sender, 'agent:exit', { id, code });
      runAutomationTriggers(project, 'session-exit', event.sender, nodeName ?? '');
    }, resumeArgs);
    return { ok: true, id };
  });

  // Slash-command parsing + runtime session capabilities (pure core logic,
  // shared with the renderer so there is a single source of truth).
  ipc.handle('command:parse', (_event, line: string) => parseInput(line));
  ipc.handle('runtime:capabilities', (_event, runtime: string) => capabilitiesFor(runtime));

  // The delegation path is a function so the Delegate button and the app's
  // tree relay share the exact same ceilings, ledger record, and one-shot
  // contract — no second implementation.
  // @sps ipc.delegateNow
  // @what Spawn one delegation: ceilings, ledger record, one-shot session with
  //       the composed guardrailed prompt, timeout, and exit wiring. The relay
  //       passes the full child prompt separately (the ledger keeps the short
  //       instruction) and an onDone hook that receives the session's stdout.
  //       On Strata the task goes to its own agent, unless Permissions says
  //       "Chat only"; a review and a relay's sub-agent only look, and the
  //       relay carries the agent's final report.
  // @params {IpcMainInvokeEvent} event - Sender for output/exit/notify events.
  // @params {string} cwd - Workspace root.
  // @params {string} from - Delegating node name.
  // @params {string} to - Target node name.
  // @params {string} runtime - Target runtime id.
  // @params {'task' | 'review'} kind - Delegation kind.
  // @params {string} prompt - Delegating instruction.
  // @params {{ reasoning: string; permission: string; tokenLimit: number }} opts - Chat options.
  // @params {string} [context] - Skills context.
  // @params {Record<string, string>} [tags] - Tracker tags.
  // @params {string} [worktreeBranch] - Optional worktree branch.
  // @params {{ fullPrompt?: string; raw?: boolean; root?: number; label?: string; onDone?: (code: number | null, out: string, timedOut: boolean) => void }} [relay] - Relay
  //       hooks: the session prompt to use instead of the ledger instruction (raw: sent
  //       as-is, without task/review guardrail text — negotiation turns carry their
  //       own), the relay's root session and a step label for the renderer, and a
  //       callback fired after exit with the captured stdout.
  // @sideEffects Spawns a session; mutates ledger, bindings, and usage.
  // @returns {Promise<{ taskId: number; sessionId: number }>} Ledger task and session ids.
  const delegateNow = async (event: IpcMainInvokeEvent, cwd: string, from: string, to: string, runtime: string, kind: 'task' | 'review', prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, relay?: { fullPrompt?: string; raw?: boolean; root?: number; label?: string; onDone?: (code: number | null, out: string, timedOut: boolean) => void }) => {
    const cfg = effectiveRuntime(runtime, runtimeSettings());
    if (!cfg) throw new Error(delegateBlockMessage({ gate: 'runtime' }, { runtime, project: projectOf(cwd) }));
    const workCwd = sessionCwd(cwd, worktreeBranch);
    if (workCwd === null) throw new Error(delegateBlockMessage({ gate: 'worktree' }, { runtime, worktreeBranch, project: projectOf(cwd) }));
    const project = projectOf(cwd);
    // R9 (2026-12-11): the remaining pre-spawn gates are the pure decision in
    // core/spawn-gates.ts — same checks, same order, same messages: per-project
    // runtime list (G9), tree-wide ceiling (owner Q4), target operations and
    // source subagent ceilings (D7) — all before any ledger record or spawn.
    // (Runtime/worktree already threw above, in the same order.)
    const ceil = settings.getProjectConcurrency(project);
    const gate = evaluateSpawnGates({
      runtimeResolved: true,
      worktreeResolved: true,
      projectRuntimeAllowed: !settings.getDisabledRuntimes(project).includes(runtime),
      treeCeilingReached: liveSessions.size >= settings.getTreeMaxSessions(),
      treeMaxSessions: settings.getTreeMaxSessions(),
      target: { node: to, active: countActive(sessionNodeBind, to, liveSession), ceiling: ceil.maxOperations },
      source: { node: from, active: countActive(sessionFromBind, from, liveSession), ceiling: ceil.maxSubagents },
    }, DELEGATE_GATE_ORDER);
    if (gate) throw new Error(delegateBlockMessage(gate, { runtime, worktreeBranch, project }));
    const rec = ledger.delegate(from, to, kind, prompt);
    const session = new AgentSession(workCwd);
    session.setChatOptions(opts ?? { reasoning: 'off', permission: 'auto', tokenLimit: 0 });
    session.setContext(context ?? '');
    if (cfg.provider === 'anthropic') session.setAnthropicAuth({ apiKey: credentials.getKey('anthropic') });
    // G14: API-reported token counts are recorded as real (CLI stays estimated).
    session.setUsageReporter((u) => usage.recordTokens(project, u));
    const id = nextId++;
    sessions.set(id, session);
    liveSessions.add(id);
    sessionTask.set(id, rec.id);
    sessionNodeBind.set(id, to);
    sessionFromBind.set(id, from);
    usage.recordSession(project);
    usage.recordRequest(project);
    sessionProject.set(id, project);
    sessionTags.set(id, tags ?? {});
    trackUsage(project, tags ?? {}, { session: true, request: true });
    ledger.transition(rec.id, 'running');
    // G5 + owner Q2: delegations are one-shot sessions (they always end) with
    // a per-project timeout (default 30 minutes), recorded honestly as 'timeout'.
    const timeoutMs = settings.getSessionTimeoutMs(project);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; session.stop(); }, timeoutMs);
    // Relay children: keep a bounded stdout capture for the next hop.
    let out = '';
    // Relay children must report their own session id before output starts.
    if (relay?.onDone) safeSend(event.sender, 'relay:step', { sessionId: id, node: to, from, kind, runtime, root: relay.root, label: relay.label });
    // Relay children (fullPrompt set) get the text-relay guardrail: only the
    // reply text travels onward, so they must deliver inline and never do file
    // work. Manual delegations (no fullPrompt) keep the workspace guardrail.
    const agent = toolDriverFor(cfg) === 'strata' && opts?.permission !== 'chat';
    const looksOnly = kind === 'review' || opts?.permission === 'read' || !!relay?.fullPrompt;
    const sessionPrompt = relay?.raw && relay.fullPrompt ? relay.fullPrompt + (agent ? readNote('negotiate', 'read') : '')
      : composePrompt(relay?.fullPrompt ?? rec.prompt, kind, from, !!relay?.fullPrompt, agent && relay?.fullPrompt ? 'read' : 'off');
    // @sps ipc.delegateNow.onOutput
    // @what Count and forward one output chunk; for a relay without an agent, keep it for the next hop.
    // @params {string} stream - 'stdout' or 'stderr'.
    // @params {string} text - The chunk.
    // @sideEffects Mutates usage/trackers and the capture; sends agent:output.
    // @returns {void}
    const onOutput = (stream: string, text: string): void => {
      usage.recordOutput(project, Buffer.byteLength(text));
      trackUsage(project, sessionTags.get(id) ?? {}, { bytes: Buffer.byteLength(text) });
      if (relay?.onDone && stream === 'stdout' && !agent) out = (out + text).slice(-200000);
      safeSend(event.sender, 'agent:output', { id, stream, text });
    };
    // @sps ipc.delegateNow.onExit
    // @what Close the delegation: ledger, bindings, events, and the relay's continuation.
    // @params {number | null} code - Exit code (null = stopped).
    // @sideEffects Mutates the ledger and the session maps; sends events; may start the relay's next hop.
    // @returns {void}
    const onExit = (code: number | null): void => {
      clearTimeout(timer);
      releaseBindings(id);
      ledger.transition(rec.id, timedOut ? 'timeout' : (code === 0 ? 'done' : 'failed'));
      if (timedOut) {
        safeSend(event.sender, 'automation:notify', { project, text: `delegation to '${to}' hit the ${Math.round(timeoutMs / 60000)}-minute timeout and was stopped` });
      }
      safeSend(event.sender, 'agent:exit', { id, code, timedOut });
      runAutomationTriggers(project, 'session-exit', event.sender, to);
      if (relay?.onDone) relay.onDone(code, out, timedOut);
    };
    if (agent) {
      session.startTools(cfg, sessionPrompt, {
        driver: 'strata', access: looksOnly ? 'read' : 'write', title: '', ...chatWork(event.sender, id),
        // @sps ipc.delegateNow.onReply
        // @what Keep the agent's final report for the relay, without local paths or secrets.
        // @params {string} text - The report.
        // @sideEffects Mutates the capture.
        // @returns {void}
        onReply: (text) => { out = safeForModel(text, workCwd); },
      }, onOutput, onExit);
    } else session.start(cfg, sessionPrompt, onOutput, onExit, undefined, true);
    return { taskId: rec.id, sessionId: id };
  };

  ipc.handle('agent:delegate', (event, cwd, from, to, runtime, kind, prompt, opts, context, tags, worktreeBranch) =>
    delegateNow(event, cwd, from, to, runtime, kind, prompt, opts, context, tags, worktreeBranch));

  // ── Deterministic tree relay (owner decision, 2026-12-09) ─────────────
  // The app, not the agents, routes work along the tree: a Send to a node
  // with children runs one relay (core/relay.ts) — the node's reply goes to
  // each child in tree order, children relay to their own children, the
  // tree file's `# gate:` commands run, and one report goes back to the
  // node. Agent output never triggers delegation, gates, or commits; the
  // owner commits.
  /** Relays in flight, keyed by the root session id. */
  const activeRelays = new Map<number, { stopped: boolean; childSid: number | null }>();

  /** Per-node chat options and context a relay request carries from the renderer. */
  interface RelayRequest {
    nodes: NexusNode[];
    treeFile?: string;
    paused?: string[];
    optsByNode?: Record<string, { reasoning: string; permission: string; tokenLimit: number }>;
    context?: string;
    tags?: Record<string, string>;
  }

  /** Live state of one relay walk. */
  interface RelayCtx {
    relay: { stopped: boolean; childSid: number | null };
    /** Root session id (the renderer groups a relay's chats by it). */
    root: number;
    cwd: string;
    req: RelayRequest;
    results: RelayResult[];
    say: (text: string, note?: RelayNote) => void;
    /** Set when the walk must end early (no agreement, failed negotiation): the reason. */
    halt?: string;
  }

  // @sps ipc.runHeaderGates
  // @what Run the tree file's `# gate:` commands sequentially in the workspace
  //       (allow-listed, no shell), stopping at the first gate that does not
  //       pass; each result is announced and returned for the report back. An
  //       gate is skipped while the project lacks the npm script or the file
  //       it runs.
  // @params {(text: string, note?: RelayNote) => void} say - Reporter into the root chat (or loop chat), with the structured note.
  // @params {string} cwd - Directory the gates run in.
  // @params {string} treeFile - Tree file path (app-relative or absolute).
  // @sideEffects Reads the tree file; spawns allow-listed child processes.
  // @returns {Promise<{ gates: GateResult[]; note?: string }>} Gate results, or a note when none ran.
  const runHeaderGates = async (say: (text: string, note?: RelayNote) => void, cwd: string, treeFile: string): Promise<{ gates: GateResult[]; note?: string }> => {
    let text = '';
    try { text = readFileSync(resolveTreePath(treeFile), 'utf8'); } catch { return { gates: [], note: 'tree file unreadable — none ran' }; }
    const cmds = headerGates(text);
    if (!cmds.length) return { gates: [], note: 'no `# gate:` lines in the tree file header — none ran' };
    const results: GateResult[] = [];
    for (const cmd of cmds) {
      if (!gateAllowed(cmd)) {
        say('[relay] gate REFUSED (not allow-listed): ' + cmd, { kind: 'gate', detail: cmd, outcome: 'refused' });
        results.push({ command: cmd, status: 'refused', tail: '' });
        break;
      }
      const needs = gateNeeds(cmd);
      const missing = needs.script && !hasNpmScript(cwd, needs.script) ? `this project has no "${needs.script}" script in package.json`
        : needs.file && !existsSync(path.resolve(cwd, needs.file)) ? `${needs.file} does not exist` : '';
      if (missing) {
        say(`[relay] gate skipped: ${cmd} (${missing})`, { kind: 'gate', detail: cmd, outcome: 'skipped' });
        results.push({ command: cmd, status: 'skipped', tail: missing });
        continue;
      }
      say('[relay] gate running: ' + cmd, { kind: 'gate', detail: cmd });
      // @sps ipc.runHeaderGates.one
      // @what Run one gate command without a shell and resolve with its result;
      //       a command still running after GATE_TIMEOUT_MS is killed (whole
      //       tree) and resolves as an error.
      // @params {string} command - The allow-listed command.
      // @sideEffects Spawns the command in cwd; tracks it in liveGates; may kill it on timeout.
      // @returns {Promise<GateResult>} Pass/fail/error with the output tail.
      const one = (command: string): Promise<GateResult> => new Promise<GateResult>((res) => {
        const parts = command.trim().split(/\s+/);
        const target = resolveSpawnTarget(parts[0]);
        let out = '';
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(target.cmd, [...target.argsPrefix, ...parts.slice(1)], { cwd, shell: false, windowsHide: true, env: scopedChildEnv() });
        } catch (e) {
          res({ command, status: 'error', tail: (e as Error).message });
          return;
        }
        liveGates.add(child);
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child); }, GATE_TIMEOUT_MS);
        timer.unref?.();
        // @sps ipc.runHeaderGates.one.done
        // @what Settle the gate once: clear the timer, untrack the child, resolve.
        // @params {GateResult} r - The result.
        // @sideEffects Clears the timeout; mutates liveGates; resolves the promise.
        // @returns {void}
        const done = (r: GateResult): void => { clearTimeout(timer); liveGates.delete(child); res(r); };
        child.stdout?.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-RELAY_LIMITS.GATE_TAIL * 4); });
        child.stderr?.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-RELAY_LIMITS.GATE_TAIL * 4); });
        child.on('error', (err: Error) => done({ command, status: 'error', tail: err.message }));
        child.on('close', (code) => done(timedOut
          ? { command, status: 'error', tail: `timed out after ${GATE_TIMEOUT_MS / 60000} minutes and was stopped\n` + capTail(out, RELAY_LIMITS.GATE_TAIL) }
          : { command, status: code === 0 ? 'pass' : 'fail', tail: capTail(out, RELAY_LIMITS.GATE_TAIL) }));
      });
      const r = await one(cmd);
      results.push(r);
      say(`[relay] gate ${cmd} → ${r.status.toUpperCase()}`, { kind: 'gate', detail: cmd, outcome: r.status });
      if (r.status !== 'pass') break;
    }
    return { gates: results };
  };

  // @sps ipc.runRelayChild
  // @what Run one relay hop: delegate to the node through delegateNow (same
  //       ceilings, ledger, timeout, one-shot contract) and resolve when its
  //       session exits; a refused spawn resolves as a failure with the reason.
  // @params {IpcMainInvokeEvent} event - Sender for output/exit events.
  // @params {RelayCtx} ctx - The relay walk (live state, root, cwd, request).
  // @params {string} from - Parent node name.
  // @params {NexusNode} child - The node to run.
  // @params {string} prompt - The composed prompt.
  // @params {string} note - Short ledger instruction.
  // @params {{ kind?: 'task' | 'review'; raw?: boolean; label?: string }} [hop] - Kind override, raw prompt, and renderer label.
  // @sideEffects Spawns a session; mutates the ledger and relay.childSid.
  // @returns {Promise<{ code: number | null; out: string; timedOut: boolean; error?: string }>} The hop's outcome.
  const runRelayChild = (event: IpcMainInvokeEvent, ctx: RelayCtx, from: string, child: NexusNode, prompt: string, note: string, hop?: { kind?: 'task' | 'review'; raw?: boolean; label?: string }): Promise<{ code: number | null; out: string; timedOut: boolean; error?: string }> =>
    new Promise((resolve) => {
      const runtime = preferredRuntimeFor(child.runtime);
      if (!effectiveRuntime(runtime, runtimeSettings())) {
        resolve({ code: -1, out: '', timedOut: false, error: runtime === DEFAULT_RUNTIME_TOKEN
          ? `'${child.name}' uses runtime=default but no local runtime is ready (start one, or choose a runtime for this agent)`
          : `runtime '${runtime}' is not available` });
        return;
      }
      const opts = ctx.req.optsByNode?.[child.name] ?? { reasoning: 'off', permission: 'auto', tokenLimit: 0 };
      let done = false;
      // @sps ipc.runRelayChild.onDone
      // @what Record the hop's end (release the running child) and resolve with its outcome.
      // @params {number | null} code - Session exit code.
      // @params {string} out - Captured stdout.
      // @params {boolean} timedOut - Whether the per-session timeout ended it.
      // @sideEffects Mutates relay.childSid; resolves the hop promise.
      // @returns {void}
      const onDone = (code: number | null, out: string, timedOut: boolean): void => {
        done = true;
        ctx.relay.childSid = null;
        resolve({ code, out, timedOut });
      };
      delegateNow(event, ctx.cwd, from, child.name, runtime, hop?.kind ?? relayKind(child), note.slice(0, 400), opts, ctx.req.context, ctx.req.tags ?? {}, child.worktree, {
        fullPrompt: prompt,
        raw: hop?.raw,
        root: ctx.root,
        label: hop?.label,
        onDone,
      }).then(({ sessionId }) => { if (!done) ctx.relay.childSid = sessionId; })
        .catch((e: Error) => resolve({ code: -1, out: '', timedOut: false, error: e.message }));
    });

  // @sps ipc.relaySend
  // @what Handle a Send to a node session: without children (or without a
  //       relay-capable session) it is a plain turn; with children the turn's
  //       reply drives one deterministic relay down the tree, then the header
  //       gates, then one report back to the node as a new turn. Only one relay
  //       runs per root session; the report-back turn never relays again.
  // @params {IpcMainInvokeEvent} event - Sender for events.
  // @params {number} sid - Root session id.
  // @params {string} line - The owner's message.
  // @params {RelayRequest} req - Tree snapshot, tree file, paused nodes, options.
  // @sideEffects Sends traffic; spawns sessions and gate processes; sends relay events.
  // @returns {{ ok: boolean; relayed?: boolean; error?: string }} Whether the Send was accepted and relays.
  const relaySend = (event: IpcMainInvokeEvent, sid: number, line: string, req: RelayRequest): { ok: boolean; relayed?: boolean; error?: string } => {
    const session = sessions.get(sid);
    if (!session) return { ok: false, error: 'this chat has no running session — press Start first' };
    const project = sessionProject.get(sid);
    // @sps ipc.relaySend.count
    // @what Record one request on the root's project usage and trackers.
    // @params none
    // @sideEffects Mutates usage and trackers.
    // @returns {void}
    const count = (): void => {
      if (!project) return;
      usage.recordRequest(project);
      trackUsage(project, sessionTags.get(sid) ?? {}, { request: true });
    };
    const root = sessionNodeBind.get(sid) ?? '';
    const nodes = Array.isArray(req?.nodes) ? req.nodes : [];
    if (req?.optsByNode?.[root]) session.setChatOptions(req.optsByNode[root]);
    if (!root || !childrenOf(nodes, root).length) {
      count();
      return { ok: session.send(line), relayed: false };
    }
    if (activeRelays.has(sid)) return { ok: false, error: `a relay from ${root} is still running — wait for its report or press Stop` };
    const relay = { stopped: false, childSid: null as number | null };
    // @sps ipc.relaySend.say
    // @what Post one relay status line into the root chat; the structured
    //       note (when given) lets the chat render it as a timeline row.
    // @params {string} text - The line.
    // @params {RelayNote} [note] - Structured form of the line.
    // @sideEffects Sends relay:note to the renderer.
    // @returns {void}
    const say = (text: string, note?: RelayNote): void => { safeSend(event.sender, 'relay:note', { sessionId: sid, text, meta: note }); };
    // @sps ipc.relaySend.finish
    // @what End the relay: release the root and tell the renderer.
    // @params none
    // @sideEffects Mutates activeRelays; sends relay:done.
    // @returns {void}
    const finish = (): void => { activeRelays.delete(sid); safeSend(event.sender, 'relay:done', { sessionId: sid }); };
    // @sps ipc.relaySend.afterRootTurn
    // @what Continue after the root's turn: relay its reply down the tree, run
    //       the gates, and send the report back (or explain why not).
    // @params {number | null} code - The root turn's exit code.
    // @params {string} raw - The root turn's stdout.
    // @sideEffects Spawns sessions and gates; sends traffic and relay events.
    // @returns {Promise<void>} Resolves when the report back was sent or the relay ended.
    const afterRootTurn = async (code: number | null, raw: string): Promise<void> => {
      const reply = cleanReply(raw);
      if (relay.stopped || !sessions.has(sid)) { say('[relay] stopped — nothing relayed'); finish(); return; }
      if (code !== 0 || !reply) { say(`[relay] ${root}'s turn failed or was empty — nothing relayed`); finish(); return; }
      const cwd = session.cwdPath();
      const ctx: RelayCtx = { relay, root: sid, cwd, req, results: [], say };
      // User-configurable relay limits (Settings → relay limits) resolve once
      // per relay so every hop and the report back share one limit set.
      const limits = settings.getRelayLimits();
      // Owner Q8 (FOUNDATION D15): the one relay engine walks the subtree.
      const round = await runRound(root, reply, {
        // @sps ipc.relaySend.runHop
        // @what Run one engine hop through the delegation path (runRelayChild).
        // @params {HopRequest} h - The engine hop request.
        // @sideEffects Spawns a session via the caller's session path.
        // @returns {Promise<HopResult>} The hop outcome.
        runHop: (h) => runRelayChild(event, ctx, h.from, h.node, h.prompt, h.note, { kind: h.kind, raw: h.raw, label: h.label }),
        say,
        // @sps ipc.relaySend.stopped
        // @what Tell the engine whether the owner stopped this relay.
        // @params none
        // @sideEffects none
        // @returns {boolean} True when stopped.
        stopped: () => relay.stopped,
      }, { nodes: req.nodes, paused: req.paused ?? [], maxNegotiationRounds: settings.getNegotiationMaxRounds(), limits });
      const results = round.results;
      ctx.results = results;
      ctx.halt = round.halt;
      let gates: GateResult[] = [];
      let gatesNote: string | undefined;
      if (relay.stopped) gatesNote = 'skipped — the relay was stopped';
      else if (ctx.halt) gatesNote = `skipped — ${ctx.halt}`;
      else if (!req.treeFile) gatesNote = 'no tree file loaded — none ran';
      else ({ gates, note: gatesNote } = await runHeaderGates(say, cwd, req.treeFile));
      const report = composeReportBack({ root, results, gates, gatesNote, stopped: relay.stopped, halt: ctx.halt }, limits);
      const live = sessions.get(sid);
      if (relay.stopped || !live) {
        safeSend(event.sender, 'relay:report', { sessionId: sid, text: report, delivered: false });
        say(`[relay] ${root}'s session ended — the report was not sent back`);
        finish();
        return;
      }
      safeSend(event.sender, 'relay:report', { sessionId: sid, text: report, delivered: true });
      count();
      // The report-back is a plain observable turn: it never starts a relay.
      if (!live.sendTurn(report, () => finish())) finish();
    };
    activeRelays.set(sid, relay);
    const started = session.sendTurn(line, (code, raw) => {
      void afterRootTurn(code, raw).catch((e: Error) => { say('[relay] error: ' + e.message); finish(); });
    });
    count();
    if (!started) {
      // No observable turn boundary (legacy stdin child): deliver it plainly.
      activeRelays.delete(sid);
      return { ok: session.send(line), relayed: false, error: 'this session cannot relay (no turn boundary) — sent as a plain message' };
    }
    return { ok: true, relayed: true };
  };

  ipc.handle('relay:send', (event, sid: number, line: string, req: RelayRequest) => relaySend(event, sid, line, req));

  // @sps ipc.stopRelayFor
  // @what Stop any relay a session belongs to: stopping the root ends the
  //       relay and its running child; stopping a child ends the relay too
  //       (the report back is then not sent).
  // @params {number} id - Session id being stopped.
  // @sideEffects Mutates relay state; may stop the running child session.
  // @returns {void}
  const stopRelayFor = (id: number): void => {
    for (const [rootSid, relay] of activeRelays) {
      if (rootSid !== id && relay.childSid !== id) continue;
      relay.stopped = true;
      if (rootSid === id && relay.childSid !== null) sessions.get(relay.childSid)?.stop();
    }
  };

  // Recursive self-improvement loop (Execution + Reflection). One pass is a
  // runner-driven role sequence: plan (the loop node) → delegate (each child
  // agent, reviewers with read-only guardrails) → synthesize (the loop node
  // integrates the reports). Traffic happens only inside these phases —
  // reached solely from an explicit loop:start (the owner's Run press) and
  // its own pass-to-pass continuation, which Stop cuts off between any two
  // sessions. The loop never edits the tree, prompts, or skills, and only the
  // owner can mark an objective met (markComplete).
  // @sps ipc.loopRuntime
  // @what The runtime a loop runs a node on: the machine default first, or the
  //       node's own when the loop was started that way (loopRuntimeFor). It
  //       goes by what was usable when the loop started, so a server that stops
  //       answering fails its step and never moves the work to another provider.
  // @params {LoopRun} run - The loop run.
  // @params {string} saved - The node's saved runtime id.
  // @sideEffects none
  // @returns {string} The runtime id.
  const loopRuntime = (run: LoopRun, saved: string): string => loopRuntimeFor(saved, run.ownRuntimes === true, (s) => preferredRuntimeFor(s, activeLoops.get(run.id)?.installed ?? null));

  // @sps ipc.loopToolsFor
  // @what Decide which tools one loop session gets: the loop's Tools setting,
  //       the stricter Permissions of the loop node and the working node, the
  //       step, and whether the runtime can use tools in a loop at all.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @params {string} node - The working node.
  // @params {string} runtime - The runtime it runs on.
  // @params {LoopStep} step - What the session does.
  // @sideEffects none
  // @returns {{access: ToolAccess, driver: ToolDriver | null, permission: string, textOnly: boolean}} Access level, driver, applied permission, and whether tools were wanted but the runtime has none.
  const loopToolsFor = (pc: LoopPassCtx, node: string, runtime: string, step: LoopStep): { access: ToolAccess; driver: ToolDriver | null; permission: string; textOnly: boolean } => {
    const cfg = effectiveRuntime(runtime, runtimeSettings());
    const driver = cfg ? toolDriverFor(cfg) : null;
    const permission = strictestPermission(pc.opts?.permission ?? 'auto', pc.permissions[node] ?? 'auto');
    const wanted = toolAccessFor(pc.run.tools ?? 'off', permission, step);
    return { access: driver ? wanted : 'off', driver, permission, textOnly: !driver && wanted !== 'off' };
  };

  // @sps ipc.notStarted
  // @what Say that an agent could not start and why, and keep it in the pass's record like any other failed session.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @params {string} node - The agent.
  // @params {'plan' | 'delegate' | 'synthesize'} phase - The session's phase.
  // @params {'task' | 'review' | undefined} kind - Delegation kind.
  // @params {string} why - The reason, without the agent's name.
  // @sideEffects Mutates pc.roleRecords; sends a notification.
  // @returns {void}
  const notStarted = (pc: LoopPassCtx, node: string, phase: 'plan' | 'delegate' | 'synthesize', kind: 'task' | 'review' | undefined, why: string): void => {
    pc.roleRecords.push({ node, phase, ...(kind ? { kind } : {}), outcome: 'failed', exitCode: null, outputBytes: 0, problem: 'not started: ' + why });
    safeSend(pc.event.sender, 'automation:notify', { project: pc.run.project, text: `${node} did not start: ${why}` });
  };

  // @sps ipc.startLoopSession
  // @what Spawn one session of a loop pass (any phase), wire usage/tracking/
  // output forwarding, record its role record, and hand the exit to the phase callback.
  // A session with tools (loopToolsFor) works in the workspace: its tool calls
  // go to the loop's chat as they happen, and only its final message, made
  // safe for the egress filter, is parsed, relayed, or stored.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @params {'plan' | 'delegate' | 'synthesize'} phase - The session's phase.
  // @params {LoopRole} role - The agent backing the session (root node for plan/synthesize).
  // @params {'task' | 'review'} [kind] - Delegation kind (delegate phase only).
  // @params {string} prompt - Full prompt text for the session.
  // @params {(code: number | null, outcome: PassOutcome, tail: string, out: string) => void} onDone - Phase continuation; out is the head-capped stdout capture.
  // @params {{from?: string, contract?: boolean, label?: string}} [extra] - Owner Q8 relay round: forwarding node (default the loop node; used for the subagent ceiling and binding), whether delegate output is parsed as a D13 contract (default true; false for negotiation turns), and a renderer label.
  // @sideEffects Spawns the runtime; mutates usage/trackers/pc; sends agent:output,
  // agent:exit, and loop:pass events.
  // @returns {void}
  const startLoopSession = (pc: LoopPassCtx, phase: 'plan' | 'delegate' | 'synthesize', role: LoopRole, kind: 'task' | 'review' | undefined, prompt: string, onDone: (code: number | null, outcome: PassOutcome, tail: string, out: string) => void, extra?: { from?: string; contract?: boolean; label?: string }): void => {
    const from = extra?.from ?? pc.run.node;
    const cfg = effectiveRuntime(role.runtime, runtimeSettings());
    // Per-node worktrees: a role with its own branch runs there; roles without
    // one inherit the loop cwd (children inherit the parent's worktree, Q1).
    const roleCwd = sessionCwd(pc.cwd, role.worktree);
    // @sps ipc.startLoopSession.refuse
    // @what Leave a session out before it starts, and continue the pass.
    // @params {string} why - The reason, without the agent's name.
    // @sideEffects Mutates pc; sends a notification; continues the pass.
    // @returns {void}
    const refuse = (why: string): void => { notStarted(pc, role.name, phase, kind, why); onDone(-1, 'failed', '', ''); };
    if (!cfg) { refuse(`its runtime '${role.runtime}' is not set up`); return; }
    if (roleCwd === null) { refuse(`its worktree '${role.worktree}' does not exist`); return; }
    // R9 (2026-12-11): the remaining pre-spawn gates are the pure decision in
    // core/spawn-gates.ts — loop order: the per-role ceilings (D7), then the
    // tree-wide ceiling (owner Q4). A refusal skips the session without
    // spawning. (Runtime/worktree already failed silently above.)
    const project = pc.run.project;
    const ceil = settings.getProjectConcurrency(project);
    const gate = evaluateSpawnGates({
      runtimeResolved: true,
      worktreeResolved: true,
      projectRuntimeAllowed: true, // enforced at loop:start; not re-checked per role session here
      treeCeilingReached: liveSessions.size >= settings.getTreeMaxSessions(),
      treeMaxSessions: settings.getTreeMaxSessions(),
      target: { node: role.name, active: countActive(sessionNodeBind, role.name, liveSession), ceiling: ceil.maxOperations },
      ...(phase === 'delegate'
        ? { source: { node: from, active: countActive(sessionFromBind, from, liveSession), ceiling: ceil.maxSubagents } }
        : {}),
    }, LOOP_GATE_ORDER);
    if (gate) {
      refuse(gate.gate === 'tree-ceiling'
        ? `the limit of ${gate.max} sessions at once is reached (Settings)`
        : gate.gate === 'target-operations'
          ? 'it already runs as many sessions as its project allows (Settings)'
          : `${from} already runs ${gate.ceiling} sub-agents, as many as its project allows (Settings)`);
      return;
    }
    const step: LoopStep = phase === 'synthesize' ? 'synthesize'
      : phase === 'plan' ? (childrenOf(pc.nodes, pc.run.node).length ? 'lead' : 'solo')
        : extra?.contract === false ? 'negotiate' : (kind ?? 'task');
    const tools = loopToolsFor(pc, role.name, role.runtime, step);
    const session = new AgentSession(roleCwd);
    session.setChatOptions({ ...(pc.opts ?? { reasoning: 'off', tokenLimit: 0 }), permission: tools.permission });
    session.setContext([todayLine(new Date()), pc.context].filter(Boolean).join('\n\n'));
    if (cfg.provider === 'anthropic') session.setAnthropicAuth({ apiKey: credentials.getKey('anthropic') });
    // G14: API-reported token counts are recorded as real (CLI text sessions
    // stay estimated; tool-using CLI sessions report real counts too).
    session.setUsageReporter((u) => usage.recordTokens(project, u));
    const sid = nextId++;
    sessions.set(sid, session);
    liveSessions.add(sid);
    sessionNodeBind.set(sid, role.name);
    if (phase === 'delegate') sessionFromBind.set(sid, from);
    const entry = activeLoops.get(pc.run.id);
    if (entry) entry.sessionId = sid;
    lastCwd.set(project, pc.cwd);
    usage.recordSession(project);
    usage.recordRequest(project);
    sessionProject.set(sid, project);
    sessionTags.set(sid, pc.tags ?? {});
    trackUsage(project, pc.tags ?? {}, { session: true, request: true });
    let bytes = 0;
    let localTail = '';
    // D13: head-capped stdout capture for contract parsing (parseContract
    // applies every cap before anything is stored or relayed).
    let localOut = '';
    const caps = settings.getPipelineCaps();
    const outCap = captureCap(caps);
    safeSend(pc.event.sender, 'loop:pass', { runId: pc.run.id, sessionId: sid, pass: pc.run.passCount + 1, phase, node: role.name, label: extra?.label });
    // G5 + owner Q2: every loop session is one-shot (it always ends) and gets
    // the project's per-session timeout (default 30 minutes), recorded honestly
    // as a 'timeout' outcome with a visible notification.
    const timeoutMs = settings.getSessionTimeoutMs(project);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; session.stop(); }, timeoutMs);
    const access = tools.access;
    const tally: ToolTally = { calls: 0, failed: 0, denied: 0 };
    // The app's own last word on what went wrong, kept for a session that fails.
    let problem = '';
    // @sps ipc.startLoopSession.note
    // @what Post one structured line about this session to the loop's chat.
    // @params {string} text - Plain text of the line.
    // @params {RelayNote} meta - Structured form.
    // @sideEffects Sends loop:note.
    // @returns {void}
    const note = (text: string, meta: RelayNote): void => { safeSend(pc.event.sender, 'loop:note', { runId: pc.run.id, text, meta }); };
    // @sps ipc.startLoopSession.onOutput
    // @what Count, forward, and (for sessions without tools) capture one output chunk.
    // @params {string} stream - 'stdout' or 'stderr'.
    // @params {string} text - The chunk.
    // @sideEffects Mutates usage/trackers/pc and the captures; sends agent:output.
    // @returns {void}
    const onOutput = (stream: string, text: string): void => {
      const n = Buffer.byteLength(text);
      bytes += n;
      pc.totalBytes += n;
      if (stream === 'stderr' && text.startsWith('[nexus] ')) problem = safeForModel(text.slice(8).trim(), roleCwd).slice(0, 400);
      // Keep a bounded output tail per session (the carry itself is capped).
      if (stream === 'stdout' && access === 'off') {
        localTail = (localTail + text).slice(-2000);
        localOut = (localOut + text).slice(0, outCap);
      }
      usage.recordOutput(project, n);
      trackUsage(project, sessionTags.get(sid) ?? {}, { bytes: n });
      safeSend(pc.event.sender, 'agent:output', { id: sid, stream, text });
    };
    // @sps ipc.startLoopSession.onExit
    // @what Close the session's record and hand its outcome to the phase callback.
    // @params {number | null} code - Exit code (null = stopped).
    // @sideEffects Mutates pc and the session maps; sends notifications and agent:exit; continues the pass.
    // @returns {void}
    const onExit = (code: number | null): void => {
      clearTimeout(timer);
      const outcome: PassOutcome = pc.run.status === 'stopped' ? 'killed'
        : timedOut ? 'timeout'
          : code === 0 ? 'ok' : 'failed';
      const rec: PassRoleRecord = { node: role.name, phase, outcome, exitCode: code, outputBytes: bytes };
      if (kind) rec.kind = kind;
      if (outcome === 'failed' && problem) rec.problem = problem;
      if (access === 'off') {
        // Like a tool session's final message: no app banners, local paths, or
        // secrets, because the text goes on to other runtimes and is stored.
        localTail = safeForModel(cleanReply(localTail), roleCwd);
        localOut = safeForModel(cleanReply(localOut), roleCwd);
      }
      if (access !== 'off') {
        rec.tools = { access, ...tally };
        note(`[loop] ${role.name} → ${outcome} (${tally.calls} tool calls, ${tally.failed} failed, ${tally.denied} refused)${rec.problem ? ': ' + rec.problem : ''}`, { kind: 'work', session: sid, node: role.name, runtime: role.runtime, access, outcome, detail: rec.problem });
      }
      // D13 relay cycle: delegate-phase output is parsed into the four-section
      // contract; only capped sections are stored or relayed, never raw output.
      if (phase === 'delegate' && extra?.contract !== false) {
        const block = parseContract(role.name, localOut, caps);
        if (rec.tools) block.work = describeWork(rec.tools);
        pc.blocks.push({ node: role.name, block });
        rec.status = block.status;
        rec.summary = block.summary;
      }
      pc.roleRecords.push(rec);
      if (localTail) pc.tail = localTail;
      releaseBindings(sid);
      if (timedOut) {
        safeSend(pc.event.sender, 'automation:notify', { project, text: `loop session on '${role.name}' hit the ${Math.round(timeoutMs / 60000)}-minute timeout and was stopped` });
      }
      safeSend(pc.event.sender, 'agent:exit', { id: sid, code, timedOut });
      onDone(code, outcome, localTail, localOut);
    };
    if (access === 'off' || !tools.driver) {
      if (tools.textOnly) note(`[loop] ${role.name} runs on ${role.runtime}, which has no tool support in loops: text only`, { kind: 'info', detail: `${role.name} runs on ${role.runtime}, which has no tool support in loops: text only` });
      session.start(cfg, prompt, onOutput, onExit, undefined, true);
      return;
    }
    note(`[loop] ${role.name} works with tools on ${role.runtime} (${access === 'write' ? 'may edit files and run commands' : 'reads files only'})`, { kind: 'work', session: sid, node: role.name, runtime: role.runtime, access });
    session.startTools(cfg, prompt + readNote(step, access), {
      driver: tools.driver, access,
      title: `ODC loop: ${project}, ${role.name}, pass ${pc.run.passCount + 1}`,
      // @sps ipc.startLoopSession.onTool
      // @what Count one tool event and show it in the loop's chat.
      // @params {ToolEvent} e - The event.
      // @sideEffects Mutates the tally; sends loop:note.
      // @returns {void}
      onTool: (e) => {
        countTool(tally, e);
        note(`[loop] ${role.name} · ${e.tool} ${e.detail}${e.state === 'running' ? '' : ' → ' + e.state}`, { kind: 'tool', session: sid, node: role.name, callId: e.id, tool: e.tool, detail: e.detail, outcome: e.state === 'running' ? undefined : e.state });
      },
      // @sps ipc.startLoopSession.onReply
      // @what Keep the agent's final message as this session's output, without local paths or secrets (it is relayed to other runtimes and stored).
      // @params {string} text - The final message.
      // @sideEffects Mutates the captures.
      // @returns {void}
      onReply: (text) => {
        const safe = safeForModel(text, roleCwd);
        localTail = safe.slice(-2000);
        localOut = safe.slice(0, outCap);
      },
    }, onOutput, onExit);
  };

  // @sps ipc.finishLoopPass
  // @what Close the current pass with its accumulated evidence, persist it, and
  // start the next pass while under the cap and not stopped or paused for the
  // owner; otherwise drop the run's live activeLoops entry and, when the
  // window is in the background, flash its taskbar button.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @params {number | null} exitCode - Final exit code of the pass.
  // @params {PassOutcome} outcome - How the pass ended.
  // @params {string} [ask] - What the wrap-up asks the owner for ('' = nothing).
  // @sideEffects Mutates the run; persists; sends loop:state and loop:note; may start the next pass, delete the activeLoops entry, or flash the window.
  // @returns {void}
  const finishLoopPass = (pc: LoopPassCtx, exitCode: number | null, outcome: PassOutcome, ask = ''): void => {
    recordPassEnd(pc.run, pc.startedMs, exitCode, outcome, pc.totalBytes, pc.tail, pc.roleRecords, ask);
    loops.upsert(pc.run);
    if (pc.run.status === 'waiting') {
      safeSend(pc.event.sender, 'loop:note', { runId: pc.run.id, text: '[loop] paused for you: ' + pc.run.ask, meta: { kind: 'info', detail: 'The loop is paused until you answer.' } });
    }
    safeSend(pc.event.sender, 'loop:state', runView(pc.run));
    if (canRunPass(pc.run)) { launchLoopPass(pc.run, pc.event, pc.cwd, pc.opts, pc.context, pc.tags, pc.paused, pc.permissions); return; }
    // The run has no further pass: drop the live entry (stop/complete fall
    // back to the persisted record), so finished runs do not accumulate.
    activeLoops.delete(pc.run.id);
    const win = BrowserWindow?.fromWebContents(pc.event.sender as WebContents);
    if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
  };

  // @sps ipc.launchSynthPhase
  // @what Run the pass's synthesis session: the loop node validates and
  //       synthesizes the relay contract blocks and versions the pipeline
  //       state (D13), recording the proposal decision ledger.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @sideEffects Via startLoopSession: spawns the runtime; mutates usage/trackers/pc; sends events.
  // @returns {void}
  const launchSynthPhase = (pc: LoopPassCtx): void => {
    const root: LoopRole = { name: pc.run.node, runtime: pc.run.runtime, prompt: pc.run.nodePrompt };
    const state = pc.run.state ?? emptyPipelineState();
    // D13: the synthesis session validates, synthesizes, and updates the
    // versioned pipeline state with a decision ledger for every proposal.
    const caps = settings.getPipelineCaps();
    const about = { ...passInfo(pc), role: pc.run.nodePrompt, mayPause: pc.run.pause === true };
    startLoopSession(pc, 'synthesize', root, undefined, composeSynthPrompt(state, pc.blocks, pc.planTail, pc.gatesText, caps, about),
      (code, outcome, _tail, out) => {
        const proposals = pc.blocks
          .filter((b) => !isNone(b.block.stateChanges))
          .map((b) => ({ node: b.node, changes: b.block.stateChanges }));
        pc.run.state = applySynthesis(state, `c${pc.run.passCount + 1}`, out, proposals, caps);
        finishLoopPass(pc, code, outcome, outcome === 'ok' ? ownerAsk(out) : '');
      });
  };

  // @sps ipc.preferredRuntimeFor
  // @what Resolve the runtime a tree node's saved id should actually run as on
  //       this machine, by the same rule and the same runtime check as the
  //       cards in the window: the machine-level default when it is usable
  //       (owner 2026-12-09: on this test environment strata-api is local and
  //       most controllable and outranks legacy saved values), else the saved
  //       id when it is usable and no default is set, else a local runtime
  //       that is usable, never a cloud one; else the default or saved id
  //       unchanged, which the caller reports. Usable = resolves, not
  //       hidden, and found by the check (before the first check: not known,
  //       so only the first two count). Shared rule: core resolveNodeRuntime.
  // @params {string} saved - The node's saved runtime id.
  // @params {string[] | null} [up=installed] - Runtimes found usable, in order (null = not checked).
  // @sideEffects none
  // @returns {string} The effective runtime id for spawns.
  const preferredRuntimeFor = (saved: string, up: string[] | null = installed): string => {
    const all = runtimeSettings();
    const list = effectiveRuntimes(all);
    // @sps ipc.preferredRuntimeFor.usable
    // @what Tell whether a runtime id resolves, is not hidden, and was found by the check (when there was one).
    // @params {string} id - Runtime id.
    // @sideEffects none
    // @returns {boolean} True when the id may be launched.
    const usable = (id: string): boolean => {
      const e = list.find((x) => x.id === id);
      return !!e && !e.hidden && (!up || up.includes(id));
    };
    // Owner 2026-12-09 (second pass): the machine-level default outranks the
    // saved runtime — "strata-api as default even when other runtimes are
    // installed" — mirroring the renderer's effectiveNodeRuntime.
    return resolveNodeRuntime(saved, machineDefault(), usable, up ? localRuntimeIds(list) : []);
  };

  // @sps ipc.toRelTreeFile
  // @what Express a tree file path relative to the app directory when it lives
  //       inside it, so persisted loop records never carry absolute local
  //       paths (policy rule 3); outside paths are not persistable.
  // @params {string} file - Absolute or relative tree file path.
  // @sideEffects none
  // @returns {string | undefined} Relative path, or undefined when outside the
  // app directory.
  const toRelTreeFile = (file: string): string | undefined => {
    const rel = path.relative(app.getAppPath(), resolveTreePath(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    return rel;
  };

  // @sps ipc.priorCycleSummaries
  // @params {LoopRun} run - The loop run.
  // @what Flatten prior cycles' delegate-phase contract summaries for the
  //       deterministic retrieval slice (only capped stored summaries).
  // @sideEffects none
  // @returns {Array<{pass: number, node: string, summary: string}>} Prior summaries.
  const priorCycleSummaries = (run: LoopRun): Array<{ pass: number; node: string; summary: string }> => {
    const out: Array<{ pass: number; node: string; summary: string }> = [];
    for (const p of run.passes) {
      for (const r of p.roleRecords) {
        if (r.phase === 'delegate' && r.summary) out.push({ pass: p.pass, node: r.node, summary: r.summary });
      }
    }
    return out;
  };

  // @sps ipc.loopHop
  // @what Owner Q8: run one relay-round hop of a loop pass as a loop session —
  //       the node's effective runtime (machine default first), refused before
  //       any spawn when unavailable or disabled for the project (G9) — and
  //       resolve with its outcome. Negotiation turns skip contract parsing.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @params {HopRequest} h - The engine's hop request.
  // @sideEffects Via startLoopSession: spawns the runtime; mutates usage/trackers/pc; sends events.
  // @returns {Promise<HopResult>} The hop's outcome.
  const loopHop = (pc: LoopPassCtx, h: HopRequest): Promise<HopResult> => new Promise((resolve) => {
    const runtime = loopRuntime(pc.run, h.node.runtime);
    const cfg = runtime === DEFAULT_RUNTIME_TOKEN ? undefined : effectiveRuntime(runtime, runtimeSettings());
    const problem = runtime === DEFAULT_RUNTIME_TOKEN ? 'it uses runtime=default but no local runtime is ready (start one, or choose a runtime for this agent)'
      : !cfg ? `runtime '${runtime}' is not available`
        : pc.run.ownRuntimes && cfg.hidden ? `runtime '${runtime}' is hidden (Settings → Show)`
          : settings.getDisabledRuntimes(pc.run.project).includes(runtime) ? `runtime '${runtime}' is disabled for project '${pc.run.project}' (Settings → Disabled runtimes)` : '';
    if (problem) {
      notStarted(pc, h.node.name, 'delegate', h.kind, problem);
      resolve({ code: -1, out: '', timedOut: false, error: problem });
      return;
    }
    const role: LoopRole = { name: h.node.name, runtime, role: h.node.role, prompt: h.node.prompt, worktree: h.node.worktree };
    startLoopSession(pc, 'delegate', role, h.kind, h.prompt, (code, outcome, _tail, out) => {
      resolve({ code, out, timedOut: outcome === 'timeout', error: code === -1 && !out ? pc.roleRecords.at(-1)?.problem?.replace('not started: ', '') ?? 'it was refused' : undefined });
    }, { from: h.from, contract: !h.negotiation, label: h.label });
  });

  // @sps ipc.runLoopRound
  // @what Owner Q8 (FOUNDATION D15): one pass's relay round through the one
  //       engine — the plan relays down the tree from the loop node (tree
  //       order, negotiate= pairs, grandchildren, paused skips) with D13 relay
  //       packages and contract parsing; agreed negotiation drafts join the
  //       cycle's blocks; then the tree file's header gates run unless the
  //       round was stopped or halted; their results go to synthesis.
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @sideEffects Spawns sessions and gate processes; mutates pc; sends loop:note events.
  // @returns {Promise<void>} Resolves when the round and gates finished.
  const runLoopRound = async (pc: LoopPassCtx): Promise<void> => {
    // @sps ipc.runLoopRound.say
    // @what Post one loop status line to the loop's chat, with its structured note.
    // @params {string} text - The line.
    // @params {RelayNote} [note] - Structured form of the line.
    // @sideEffects Sends loop:note.
    // @returns {void}
    const say = (text: string, note?: RelayNote): void => { safeSend(pc.event.sender, 'loop:note', { runId: pc.run.id, text, meta: note }); };
    const stateDoc = pc.run.state ?? emptyPipelineState();
    const round = await runRound(pc.run.node, pc.planTail, {
      // @sps ipc.runLoopRound.runHop
      // @what Run one engine hop as a loop session (loopHop).
      // @params {HopRequest} h - The engine hop request.
      // @sideEffects Spawns a session via the caller's session path.
      // @returns {Promise<HopResult>} The hop outcome.
      runHop: (h) => loopHop(pc, h),
      say,
      // @sps ipc.runLoopRound.stopped
      // @what Tell the engine whether the loop was stopped.
      // @params none
      // @sideEffects none
      // @returns {boolean} True when the run is no longer running.
      stopped: () => pc.run.status !== 'running',
      // @sps ipc.runLoopRound.composeChild
      // @what D13: a child receives the objective, the pass and its place
      //       among the agents of its level, its instructions, its parent's plan/report, the current state,
      //       earlier engines' capped blocks, and a deterministic retrieval
      //       slice — never raw history.
      //       Agreed negotiation drafts earlier at this level travel as blocks too.
      // @params {{child: NexusNode, parent: string, parentReply: string, prior: RelayResult[]}} c - Hop context.
      // @sideEffects none
      // @returns {string} The composed prompt.
      composeChild: (c) => {
        // User-configurable caps (Settings → pipeline caps) resolve once per
        // round so every engine in the cycle shares one cap set.
        const caps = settings.getPipelineCaps();
        const retrieval = retrieveSlice(priorCycleSummaries(pc.run), `${c.child.name} ${c.child.prompt ?? ''}`, caps.relay.RETRIEVAL);
        const pkg = composeRelayPackage({
          instructions: c.child.prompt ?? `Run as '${c.child.name}' on its node instructions.`,
          plan: c.parentReply,
          state: stateDoc.text,
          prior: [...pc.blocks, ...c.prior
            .filter((r) => r.kind === 'negotiate' && r.outcome === 'agreed')
            .map((r) => ({ node: r.node, block: parseContract(r.node, `SUMMARY:
${r.report}
STATUS: success`, caps) }))],
          retrieval,
          about: { ...passInfo(pc), team: { me: c.child.name, order: childrenOf(pc.nodes, c.parent).filter((n) => !pc.paused.has(n.name)).map((n) => n.name) } },
        }, caps);
        // Relay hop: only the reply travels on. A child with tools is told to
        // use them; one without gets the text-only guardrail.
        const hop = loopToolsFor(pc, c.child.name, loopRuntime(pc.run, c.child.runtime), relayKind(c.child));
        return composePrompt(pkg, relayKind(c.child), c.parent, true, hop.access);
      },
      // @sps ipc.runLoopRound.toReport
      // @what Relay a child's capped contract (SUMMARY + DATA) downward, never raw output.
      // @params {NexusNode} node - The child.
      // @params {string} out - Raw stdout (fallback when no block was parsed).
      // @sideEffects none
      // @returns {string} The report.
      toReport: (node, out) => {
        const b = [...pc.blocks].reverse().find((x) => x.node === node.name);
        return b ? `SUMMARY: ${b.block.summary}\nDATA: ${b.block.data}` : capTail(cleanReply(out), settings.getRelayLimits().REPORT);
      },
    }, { nodes: pc.nodes, paused: [...pc.paused], maxNegotiationRounds: settings.getNegotiationMaxRounds(), limits: settings.getRelayLimits() });
    for (const r of round.results) {
      if (r.kind === 'negotiate' && r.outcome === 'agreed') {
        pc.blocks.push({ node: r.node, block: parseContract(r.node, `SUMMARY:\n${r.report}\nSTATUS: success`, settings.getPipelineCaps()) });
      }
      if (r.outcome === 'skipped') {
        pc.roleRecords.push({ node: r.node, phase: 'delegate', kind: r.kind === 'review' ? 'review' : 'task', outcome: 'skipped', exitCode: null, outputBytes: 0 });
      }
    }
    const gateLines: string[] = [];
    if (round.halt) gateLines.push(`relay halted: ${round.halt}`);
    if (round.stopped || pc.run.status !== 'running') {
      gateLines.push('gates: skipped — the loop was stopped');
    } else if (round.halt) {
      gateLines.push('gates: skipped — the round halted');
    } else if (!pc.treePath) {
      gateLines.push('gates: none — no tree file');
    } else {
      const g = await runHeaderGates(say, pc.cwd, pc.treePath);
      if (g.note) gateLines.push('gates: ' + g.note);
      for (const r of g.gates) gateLines.push(`${r.command} → ${r.status.toUpperCase()}${r.tail ? '\n' + r.tail : ''}`);
    }
    pc.gatesText = gateLines.join('\n');
    const checks = gateLines.map((l) => l.split('\n')[0]).join(' · ');
    say('[loop] ' + checks, { kind: 'info', detail: 'pass checks: ' + checks });
  };

  // @sps ipc.launchDelegatePhase
  // @what Start the pass's relay round (runLoopRound); then synthesis, or close
  //       the pass when the loop was stopped meanwhile. An unexpected error
  //       closes the pass as failed with a notification (never a silent hang).
  // @params {LoopPassCtx} pc - Per-pass shared state.
  // @sideEffects Via runLoopRound/launchSynthPhase: spawns sessions; mutates pc; sends events.
  // @returns {void}
  const launchDelegatePhase = (pc: LoopPassCtx): void => {
    void runLoopRound(pc).then(() => {
      if (pc.run.status !== 'running') { finishLoopPass(pc, null, 'killed'); return; }
      launchSynthPhase(pc);
    }).catch((e: Error) => {
      safeSend(pc.event.sender, 'automation:notify', { project: pc.run.project, text: `loop relay round failed: ${e.message}` });
      finishLoopPass(pc, null, 'failed');
    });
  };

  // @sps ipc.launchLoopPass
  // @what Launch one pass of a loop run: the plan session first; on success the
  // delegation sequence and synthesis follow, on failure the pass closes without
  // delegating (there is no plan to build on).
  // @params {LoopRun} run - The loop run (mutated in place as passes close).
  // @params {import('electron').IpcMainInvokeEvent} event - Originating IPC event.
  // @params {string} cwd - Workspace directory for the pass sessions.
  // @params {{reasoning: string, permission: string, tokenLimit: number}} opts - Chat options.
  // @params {string} [context] - Skill context block.
  // @params {Record<string, string>} [tags] - Tracker dimension tags.
  // @params {Set<string>} [paused] - Node names whose paused gate refuses dispatch this pass.
  // @params {Record<string, string>} [permissions] - Per-node Permissions (absent nodes = auto).
  // @sideEffects Spawns the runtime; mutates usage/trackers; sends agent:output,
  // agent:exit, loop:pass, and loop:state events; persists loop records.
  // @returns {void}
  const launchLoopPass = (run: LoopRun, event: import('electron').IpcMainInvokeEvent, cwd: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, paused?: Set<string>, permissions?: Record<string, string>): void => {
    // D13 owner-locked detail 2: stable execution order — the driver's
    // children are snapshotted at each cycle start from the tree file, so
    // tree edits apply to the NEXT cycle, never halfway through one.
    const treePath = activeLoops.get(run.id)?.treePath ?? null;
    let snapshot: NexusNode[] | null = null;
    let files = '';
    if (treePath && existsSync(treePath)) {
      try {
        const text = readFileSync(treePath, 'utf8');
        files = treeInfo(text, treePath).files;
        const parsed = parseNexus(text);
        if ((parsed.doc.nodes ?? []).some((n) => n.name === run.node)) snapshot = parsed.doc.nodes;
        const children = (parsed.doc.nodes ?? []).filter((n) => (n.parent ?? '') === run.node);
        if (children.length) {
          // Owner 2026-12-09: roles honour the machine-level default runtime
          // exactly like the dropdown does (saved id when usable, else default).
          run.roles = children.map((n) => ({ name: n.name, runtime: loopRuntime(run, n.runtime), role: n.role, prompt: n.prompt, worktree: n.worktree }));
        }
      } catch { /* unreadable tree: keep the previous cycle's snapshot */ }
    }
    const pc: LoopPassCtx = {
      run, event, cwd, opts, context, tags,
      startedMs: Date.now(), totalBytes: 0, tail: '', planTail: '', roleRecords: [], reports: [],
      paused: paused ?? new Set(),
      blocks: [],
      // Owner Q8: the relay round walks the cycle-start tree snapshot (D13
      // detail 2); without a tree file, the request's roles as direct children.
      nodes: snapshot ?? [
        { name: run.node, runtime: run.runtime, prompt: run.nodePrompt },
        ...run.roles.map((r) => ({ name: r.name, parent: run.node, runtime: r.runtime, role: r.role, prompt: r.prompt, worktree: r.worktree })),
      ],
      gatesText: '',
      treePath,
      files,
      permissions: permissions ?? {},
    };
    const root: LoopRole = { name: run.node, runtime: run.runtime, prompt: run.nodePrompt };
    const team = childrenOf(pc.nodes, run.node).map((n) => n.name).filter((n) => !pc.paused.has(n));
    const plan = loopToolsFor(pc, run.node, run.runtime, childrenOf(pc.nodes, run.node).length ? 'lead' : 'solo');
    startLoopSession(pc, 'plan', root, undefined, composePassPrompt(run, plan.access, team, files), (code, outcome, tail, out) => {
      // The start of the reply: that is where the plan is, and what every sub-agent reads.
      pc.planTail = truncateSection(out || tail, settings.getPipelineCaps().relay.PLAN).text;
      if (outcome !== 'ok') { finishLoopPass(pc, code, outcome); return; }
      launchDelegatePhase(pc);
    });
  };

  // Start a loop, or (continueId) give an earlier one more passes with the
  // owner's note. Both need an owner's press and pass the same checks.
  ipc.handle('loop:start', async (event, cwd: string, req: { project: string; objective: string; node: string; nodePrompt?: string; runtime: string; maxPasses: number; roles?: LoopRole[]; treeFile?: string; tools?: string; ownRuntimes?: boolean; pause?: boolean; permissions?: Record<string, string>; continueId?: string; note?: string }, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, pausedRoles?: string[]) => {
    // Validate everything BEFORE any session exists: an invalid request must
    // never spawn a process or send traffic (owner: no execution without authorization).
    const project = projectOf(cwd);
    const earlier = req.continueId ? activeLoops.get(req.continueId)?.run ?? loops.find(req.continueId) : null;
    if (req.continueId && earlier?.project !== project) throw new Error('that loop is not in this project');
    if (earlier && earlier.node !== req.node) throw new Error(`that loop runs on '${earlier.node}'; select it to continue`);
    const cfg = effectiveRuntime(req.runtime, runtimeSettings());
    if (!cfg) throw new Error(`runtime '${req.runtime}' is not allow-listed`);
    if (req.ownRuntimes && cfg.hidden) throw new Error(`runtime '${req.runtime}' is hidden (Settings → Show)`);
    // G9 (owner Q3): per-project runtime list enforced for the root and every role.
    assertRuntimeAllowed(project, req.runtime);
    // Owner Q4: the tree-wide ceiling is checked before the loop starts.
    if (treeCeilingReached()) throw new Error(`tree-wide session ceiling reached (${settings.getTreeMaxSessions()}) — stop a session first`);
    // R9 (2026-12-11): role validation is the pure decision in
    // core/spawn-gates.ts — same checks, same order, same messages: the
    // renderer resolves roles through the effective-runtime rule, so an
    // unresolved `default` token here is refused; the runtime must be
    // allow-listed and per-project allowed; a worktree branch must exist.
    for (const r of req.roles ?? []) {
      const problem = firstLoopRoleProblem({
        name: r.name,
        runtime: r.runtime,
        worktree: r.worktree,
        runtimeUsable: !!effectiveRuntime(r.runtime, runtimeSettings()),
        runtimeAllowed: !settings.getDisabledRuntimes(project).includes(r.runtime),
        worktreeReady: !r.worktree || resolveWorktree(cwd, r.worktree) !== null,
      }, project);
      if (problem) throw new Error(problem.message);
    }
    const rootCwd = sessionCwd(cwd, worktreeBranch);
    if (rootCwd === null) throw new Error(`worktree branch '${worktreeBranch}' has no worktree — create it from the agent inspector first`);
    // The owner-configurable ceiling (Settings → Loop max passes) bounds this
    // request; the default is LOOP_HARD_CAP.
    // Policy rule 3: the persisted loop record carries the tree file relative
    // to the app directory, never as an absolute local path.
    const treePath = req.treeFile ? resolveTreePath(req.treeFile) : null;
    const treeFile = req.treeFile ? toRelTreeFile(req.treeFile) : undefined;
    const cap = settings.getLoopMaxPasses(LOOP_HARD_CAP);
    const run = earlier ? continueLoop(earlier, req, cap) : startLoop({ ...req, treeFile }, cap);
    run.project = project;
    if (earlier) run.treeFile = treeFile;
    loops.upsert(run);
    activeLoops.set(run.id, { run, sessionId: null, treePath, installed });
    launchLoopPass(run, event, rootCwd, opts, context, tags, new Set(pausedRoles ?? []), req.permissions);
    return { run: runView(run), sessionId: activeLoops.get(run.id)?.sessionId ?? -1 };
  });

  // Immediate stop: mark the run stopped and kill the live pass session, so no
  // further pass can start and the current one ends at once. Stale records
  // (persisted 'running' runs from a previous app session) are closed too —
  // they are records, never background execution.
  ipc.handle('loop:stop', (event, runId: string) => {
    const entry = activeLoops.get(runId);
    const run = entry ? entry.run : loops.find(runId);
    if (!run) return null;
    requestStop(run);
    loops.upsert(run);
    if (entry && entry.sessionId !== null) {
      const s = sessions.get(entry.sessionId);
      if (s) s.stop();
    }
    const view = runView(run);
    safeSend(event.sender, 'loop:state', view);
    return view;
  });

  // The only path to 'complete': the owner's explicit attestation after
  // evaluating the objective against the validation gates. The optional
  // evidence note records which gates were run and their outcome.
  ipc.handle('loop:complete', (event, runId: string, evidence?: string) => {
    const run = activeLoops.get(runId)?.run ?? loops.find(runId);
    if (!run) throw new Error(`loop '${runId}' not found`);
    markComplete(run, evidence);
    loops.upsert(run);
    const view = runView(run);
    safeSend(event.sender, 'loop:state', view);
    return view;
  });

  ipc.handle('loop:list', (_event, project: string) => loops.runsFor(project).map((r) => runView(r)));

  ipc.handle('usage:totals', () => usage.totalsSnapshot());

  // Kanban work boards, milestones, checklists (FOUNDATION.MD §5 Phase 2).
  ipc.handle('boards:list', (_event, project: string) => boards.listBoards(project));

  ipc.handle('boards:create', (_event, project: string, name: string) => boards.createBoard(project, name));

  ipc.handle('boards:remove', (_event, project: string, boardId: string) => boards.removeBoard(project, boardId));

  ipc.handle('boards:addColumn', (_event, project: string, boardId: string, title: string) =>
    boards.addColumn(project, boardId, title));

  ipc.handle('boards:removeColumn', (_event, project: string, boardId: string, columnId: string) =>
    boards.removeColumn(project, boardId, columnId));

  ipc.handle('boards:addCard', (_event, project: string, boardId: string, columnId: string, title: string, notes?: string) =>
    boards.addCard(project, boardId, columnId, title, notes));

  ipc.handle('boards:updateCard', (_event, project: string, boardId: string, cardId: string, patch: CardPatch) =>
    boards.updateCard(project, boardId, cardId, patch));

  ipc.handle('boards:moveCard', (_event, project: string, boardId: string, cardId: string, toColumnId: string, beforeCardId?: string | null) =>
    boards.moveCard(project, boardId, cardId, toColumnId, beforeCardId ?? null));

  ipc.handle('boards:removeCard', (_event, project: string, boardId: string, cardId: string) =>
    boards.removeCard(project, boardId, cardId));

  ipc.handle('boards:addChecklistItem', (_event, project: string, boardId: string, cardId: string, text: string) =>
    boards.addChecklistItem(project, boardId, cardId, text));

  ipc.handle('boards:toggleChecklistItem', (_event, project: string, boardId: string, cardId: string, itemId: string) =>
    boards.toggleChecklistItem(project, boardId, cardId, itemId));

  ipc.handle('boards:removeChecklistItem', (_event, project: string, boardId: string, cardId: string, itemId: string) =>
    boards.removeChecklistItem(project, boardId, cardId, itemId));

  ipc.handle('boards:addMilestone', (_event, project: string, boardId: string, title: string, due?: string) =>
    boards.addMilestone(project, boardId, title, due));

  ipc.handle('boards:toggleMilestone', (_event, project: string, boardId: string, milestoneId: string) =>
    boards.toggleMilestone(project, boardId, milestoneId));

  ipc.handle('boards:removeMilestone', (_event, project: string, boardId: string, milestoneId: string) =>
    boards.removeMilestone(project, boardId, milestoneId));

  // RTF export of a card's notes + follow-up checklist (FOUNDATION.MD §5 Phase 2).
  ipc.handle('boards:exportRtf', async (event, project: string, boardId: string, cardId: string) => {
    const board = boards.listBoards(project).find((b) => b.id === boardId);
    const card = board?.cards.find((c) => c.id === cardId);
    if (!board || !card) throw new Error(`card '${cardId}' not found`);
    const bodyLines = [card.notes];
    if (card.checklist.length) {
      bodyLines.push('', 'Follow-up checklist:');
      for (const item of card.checklist) bodyLines.push(`${item.done ? '[x]' : '[ ]'} ${item.text}`);
    }
    const ms = board.milestones.find((m) => m.id === card.milestoneId);
    if (ms) bodyLines.unshift(`Milestone: ${ms.title}${ms.due ? ` (due ${ms.due})` : ''}`, '');
    const safeName = card.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'work-item';
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = win
      ? await dialog.showSaveDialog(win, { defaultPath: safeName + '.rtf', filters: [{ name: 'Rich Text Format', extensions: ['rtf'] }] })
      : await dialog.showSaveDialog({ defaultPath: safeName + '.rtf', filters: [{ name: 'Rich Text Format', extensions: ['rtf'] }] });
    if (res.canceled || !res.filePath) return { ok: false, error: 'cancelled' };
    writeFileAtomic(res.filePath, toRtf(card.title, bodyLines.join('\n')));
    // G6: remember app-produced exports so their delivery cards stay openable.
    appWritten.add(path.resolve(res.filePath));
    return { ok: true, path: res.filePath };
  });

  // Strata-style file delivery in chat: open/reveal files the app or the
  // session produced. G6 safety rule: only existing files inside the current
  // workspace, its worktrees (under data/), or the app data dir open — and
  // executable/script extensions are never opened, only revealed. Files the
  // app itself exported via an owner-chosen dialog are always openable.
  ipc.handle('files:open', async (_event, filePath: string, workspace?: string) => {
    if (!filePath || !existsSync(filePath)) return { ok: false, error: 'file not found' };
    const roots: string[] = [];
    if (workspace) roots.push(workspace);
    roots.push(path.resolve(__dirname, '..', '..', 'data'));
    const check = checkOpenable(filePath, roots, Array.from(appWritten));
    if (!check.ok) return { ok: false, error: check.reason };
    if (check.executable) return { ok: false, error: 'executables and scripts are never opened — use Reveal instead' };
    const err = await shell.openPath(filePath);
    return err ? { ok: false, error: err } : { ok: true };
  });

  ipc.handle('files:reveal', (_event, filePath: string) => {
    if (!filePath || !existsSync(filePath)) return false;
    shell.showItemInFolder(filePath);
    return true;
  });

  // Work artifacts per card: documents and PNG drawings (FOUNDATION.MD §4.5/§5 Phase 2).
  ipc.handle('artifacts:list', (_event, project: string, cardId: string) => artifacts.list(project, cardId));

  ipc.handle('artifacts:saveDoc', (_event, project: string, cardId: string, name: string, text: string) =>
    artifacts.saveDoc(project, cardId, name, text));

  ipc.handle('artifacts:loadDoc', (_event, project: string, cardId: string, name: string) =>
    artifacts.loadDoc(project, cardId, name));

  ipc.handle('artifacts:saveDrawing', (_event, project: string, cardId: string, name: string, dataUrl: string) =>
    artifacts.saveDrawing(project, cardId, name, dataUrl));

  ipc.handle('artifacts:loadDrawing', (_event, project: string, cardId: string, name: string) =>
    artifacts.loadDrawing(project, cardId, name));

  ipc.handle('artifacts:remove', (_event, project: string, cardId: string, meta: ArtifactMeta) =>
    artifacts.remove(project, cardId, meta));

  // Build Mode: plans, sensitive-step approvals, completion reports
  // (FOUNDATION.MD §4.2 item 3, §5 Phase 2).
  ipc.handle('builds:list', (_event, project: string) => builds.listBuilds(project));

  ipc.handle('builds:create', (_event, project: string, name: string, planLines?: string[]) =>
    builds.createBuild(project, name, planLines ?? []));

  ipc.handle('builds:remove', (_event, project: string, buildId: string) => builds.removeBuild(project, buildId));

  ipc.handle('builds:addStep', (_event, project: string, buildId: string, text: string, needsApproval?: boolean) =>
    builds.addStep(project, buildId, text, needsApproval ?? false));

  ipc.handle('builds:removeStep', (_event, project: string, buildId: string, stepId: string) =>
    builds.removeStep(project, buildId, stepId));

  ipc.handle('builds:setStepStatus', (_event, project: string, buildId: string, stepId: string, status: StepStatus) =>
    builds.setStepStatus(project, buildId, stepId, status));

  ipc.handle('builds:decide', (_event, project: string, buildId: string, stepId: string, decision: 'approved' | 'denied', note?: string) =>
    builds.decideStep(project, buildId, stepId, decision, note ?? ''));

  ipc.handle('builds:complete', (_event, project: string, buildId: string) => {
    const snapshot = builds.listBuilds(project).find((b) => b.id === buildId);
    if (!snapshot) throw new Error(`build '${buildId}' not found in project '${project}'`);
    // G13: build reports follow the smoke isolation like every other store.
    const buildsRoot = smokeDataDir ? path.join(smokeDataDir, 'builds') : path.resolve(__dirname, '..', '..', 'data', 'builds');
    const dir = path.join(buildsRoot, safeName(project), safeName(buildId));
    mkdirSync(dir, { recursive: true });
    const reportFile = path.join(dir, 'report.md');
    writeFileAtomic(reportFile, buildReport({ ...snapshot, status: 'done' }));
    const build = builds.completeBuild(project, buildId, path.posix.join('data', 'builds', safeName(project), safeName(buildId), 'report.md'));
    // The absolute path is returned at runtime only; the store keeps a repo-relative one.
    return { build, reportPath: reportFile };
  });

  // Tests tab (Stage D, owner Q4): a test run is queued as a Build step. A
  // sensitive step requires an approval decision — the existing Build gate —
  // before tests:run will execute it; the owner's auto-approve flag queues a
  // non-sensitive step so runs proceed without the gate (owner-controlled).
  // The step lives in the workspace's project so the BUILD panel (which lists
  // that project's builds) can show and approve it; 'tests' only when the
  // caller names no project.
  ipc.handle('tests:queue', (_event, cwd: string, nodeName: string, autoApprove: boolean, project?: string) => {
    if (!cwd || !existsSync(cwd)) throw new Error('tests queue needs an existing workspace');
    const proj = (typeof project === 'string' && project.trim()) || 'tests';
    const list = builds.listBuilds(proj);
    const build = list.length ? list[list.length - 1] : builds.createBuild(proj, 'Tests');
    // G4: the queued step is bound to its workspace — an approval can never be
    // reused to run a different folder.
    const step = builds.addStep(proj, build.id, `run tests for ${nodeName || 'workspace'}`, !autoApprove, cwd);
    return { buildId: build.id, stepId: step.id, sensitive: !autoApprove };
  });

  ipc.handle('tests:run', async (_event, cwd: string, project?: string) => {
    if (!cwd || !existsSync(cwd)) throw new Error('tests run needs an existing workspace');
    const proj = (typeof project === 'string' && project.trim()) || 'tests';
    const list = builds.listBuilds(proj);
    const build = list.length ? list[list.length - 1] : null;
    const step = build ? build.steps[build.steps.length - 1] : null;
    // R9 (2026-12-11): the approval-gate and workspace-binding decision is
    // pure (core/tests-run.ts) — owner Q4 (Build gate / auto-approve) and G4
    // (a queued run only ever executes in the folder it was queued from).
    const decision = decideTestsRun({
      hasQueuedRun: !!build && !!step,
      needsApproval: !!step?.needsApproval,
      approved: step?.approved === 'approved',
      running: step?.status === 'running',
      boundCwd: step?.cwd ? path.resolve(step.cwd) : null,
      requestCwd: path.resolve(cwd),
      boundCwdExists: step?.cwd ? existsSync(step.cwd) : true,
    });
    if (!decision.ok) return { ok: false, code: -1, output: decision.output };
    builds.setStepStatus(proj, build!.id, step!.id, 'running');
    const result = await runTestSuite(decision.runCwd);
    builds.setStepStatus(proj, build!.id, step!.id, result.code === 0 ? 'done' : 'failed');
    return result;
  });

  // Automation: connectors, workflows, triggers (FOUNDATION.MD §5 Phase 3 item 1).
  ipc.handle('automation:connectors', (_event, project: string) => automation.listConnectors(project));

  ipc.handle('automation:setConnector', (_event, project: string, config: ConnectorConfig) =>
    automation.setConnector(project, config));

  ipc.handle('automation:removeConnector', (_event, project: string, id: string) =>
    automation.removeConnector(project, id));

  ipc.handle('automation:workflows', (_event, project: string) => automation.listWorkflows(project));

  ipc.handle('automation:createWorkflow', (_event, project: string, name: string, stepsText: string) =>
    automation.createWorkflow(project, name, stepsText));

  ipc.handle('automation:setWorkflowSteps', (_event, project: string, workflowId: string, stepsText: string) =>
    automation.setWorkflowSteps(project, workflowId, stepsText));

  ipc.handle('automation:removeWorkflow', (_event, project: string, workflowId: string) =>
    automation.removeWorkflow(project, workflowId));

  ipc.handle('automation:triggers', (_event, project: string) => automation.listTriggers(project));

  ipc.handle('automation:addTrigger', (_event, project: string, evt: TriggerEvent, workflowId: string, enabled?: boolean) =>
    automation.addTrigger(project, evt, workflowId, enabled ?? true));

  ipc.handle('automation:setTriggerEnabled', (_event, project: string, triggerId: string, enabled: boolean) =>
    automation.setTriggerEnabled(project, triggerId, enabled));

  ipc.handle('automation:removeTrigger', (_event, project: string, triggerId: string) =>
    automation.removeTrigger(project, triggerId));

  // Skills & plugins system (FOUNDATION.MD §5 Phase 3 item 2).
  ipc.handle('skills:list', () => skills.list());

  ipc.handle('skills:create', (_event, name: string, description: string, body: string) =>
    skills.create(name, description, body));

  ipc.handle('skills:update', (_event, id: string, patch: { name?: string; description?: string; body?: string }) =>
    skills.update(id, patch));

  ipc.handle('skills:remove', (_event, id: string) => skills.remove(id));

  ipc.handle('plugins:list', () => plugins.list());

  ipc.handle('plugins:install', (_event, json: string) => plugins.install(json));

  ipc.handle('plugins:remove', (_event, id: string) => plugins.remove(id));

  // Compose the context block for a set of enabled skill ids (single source
  // of truth so renderer and main never diverge on skill formatting).
  ipc.handle('skills:context', (_event, ids: string[]) =>
    composeSkillContext(skills.list().filter((s) => ids.includes(s.id))));

  ipc.handle('delegation:history', () => ledger.history());

  ipc.handle('worktree:list', (_event, cwd: string) => listWorktrees(cwd));

  ipc.handle('worktree:create', (_event, cwd: string, name: string, base?: string) => createWorktree(cwd, name, base));

  ipc.handle('worktree:remove', (_event, cwd: string, name: string) => removeWorktree(cwd, name));
  ipc.handle('worktree:resolve', (_event, cwd: string, branch: string) => resolveWorktree(cwd, branch));

  // The options go along with every message, so that a changed Reasoning or
  // Permissions choice counts from the next Send, not only for new sessions.
  ipc.on('agent:input', (_event, id: number, line: string, opts?: { reasoning: string; permission: string; tokenLimit: number }) => {
    if (opts) sessions.get(id)?.setChatOptions(opts);
    const project = sessionProject.get(id);
    if (project) {
      usage.recordRequest(project);
      trackUsage(project, sessionTags.get(id) ?? {}, { request: true });
    }
    sessions.get(id)?.send(line);
  });

  // The owner's answer to an agent's question (chatWork); one that was closed meanwhile is ignored.
  ipc.on('agent:answer', (_event, ask: number, text: string) => {
    const open = asks.get(ask);
    asks.delete(ask);
    open?.answer(String(text ?? ''));
  });

  ipc.on('agent:stop', (_event, id: number) => {
    // A session that already exited is gone from the map (releaseBindings on
    // exit): stopping it is a no-op, and a finished task is never re-marked
    // 'failed' by a late Stop press.
    // A stop always ends any relay the session belongs to (root or child).
    stopRelayFor(id);
    const session = sessions.get(id);
    if (!session) return;
    const taskId = sessionTask.get(id);
    if (taskId !== undefined) ledger.transition(taskId, 'failed');
    session.stop();
    releaseBindings(id);
  });

  // Full trackers: built-in + custom dimensioned usage tracking
  // (FOUNDATION.MD §5 Phase 3 item 3; estimates only, per R4).
  ipc.handle('trackers:list', () => trackers.listTrackers());

  ipc.handle('trackers:create', (_event, name: string, dims: string[]) => trackers.createTracker(name, dims));

  ipc.handle('trackers:remove', (_event, id: string) => trackers.removeTracker(id));

  ipc.handle('trackers:totals', (_event, id: string) => trackers.totals(id));

  ipc.handle('trackers:getContext', (_event, project: string) => trackers.getContext(project));

  ipc.handle('trackers:setContext', (_event, project: string, ctx: TrackerContext) => {
    trackers.setContext(project, ctx);
    return true;
  });
}