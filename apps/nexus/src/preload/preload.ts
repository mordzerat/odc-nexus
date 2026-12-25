/**
 * preload.ts — Safe bridge between the sandboxed renderer and the main process.
 * The renderer only ever sees this narrow API (contextIsolation on).
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { NexusDoc, ParseResult } from '../core/nexus-tree';
import type { TreeEntry, TreeInfo } from '../core/tree-library';
import type { RuntimeStatus } from '../core/runtime-registry';
import type { GitStatus } from '../core/git-status';
import type { RecoveryFinding, FindingKind } from '../core/git-recovery';
import type { Board, CardPatch } from '../core/boards';
import type { ArtifactMeta } from '../core/artifacts';
import type { Build, BuildStep, StepStatus } from '../core/builds';
import type { ConnectorConfig, Trigger, TriggerEvent, Workflow } from '../core/automation';
import type { Skill, InstalledPlugin } from '../core/skills';
import type { TrackerDef, TrackerTotals, TrackerContext } from '../core/trackers';
import type { LoopRunView, LoopRole } from '../core/improve-loop';

/** A question of an agent to the owner (main/tool-turns AgentAsk), with its session and its number. */
export interface AgentAskView { id: number; ask: number; title: string; detail: string; reason: string; options: string[]; free: boolean }

/** Agent output chunk delivered to the renderer. */
export interface AgentOutput {
  id: number;
  stream: string;
  text: string;
}

/** The API surface exposed to the renderer as window.nexus. */
/** What a Send carries so main can relay deterministically down the tree. */
export interface RelayRequestView {
  nodes: NexusDoc['nodes'];
  treeFile?: string;
  paused?: string[];
  optsByNode?: Record<string, { reasoning: string; permission: string; tokenLimit: number }>;
  context?: string;
  tags?: Record<string, string>;
}

/** One relay event from main, tagged by channel. */
export interface RelayEventView {
  type: 'step' | 'note' | 'report' | 'done';
  /** Root session id (note/report/done) or the child's session id (step). */
  sessionId: number;
  node?: string;
  from?: string;
  kind?: 'task' | 'review';
  runtime?: string;
  text?: string;
  delivered?: boolean;
  /** step: the relay's root session id (groups a node's turns into one chat). */
  root?: number;
  /** step: what this session is, e.g. 'round 2/4 · critique'. */
  label?: string;
  /** note: structured form of the line (core RelayNote) for timeline rendering. */
  meta?: RelayNoteView;
}

/** Mirror of core/limits-presets LimitPreset (preload cannot import core types into the renderer contract). */
export type LimitPresetView = { relay: Record<string, number>; pipeline: { sections: Record<string, number>; relay: Record<string, number> } };

/** Mirror of core/relay-engine RelayNote (preload cannot import core types into the renderer contract). */
export type RelayNoteView = { kind: 'hop' | 'result' | 'skip' | 'neg-start' | 'neg-turn' | 'neg-end' | 'halt' | 'depth' | 'gate' | 'info' | 'work' | 'tool'; node?: string; from?: string; task?: 'task' | 'review'; outcome?: string; depth?: number; pair?: string; round?: number; maxRounds?: number; side?: 'draft' | 'critique'; verdict?: string; excerpt?: string; detail?: string; session?: number; runtime?: string; access?: 'read' | 'write'; tool?: string; callId?: string };

/** How loops are set up: the tools their sessions may use, and whether every node keeps its own runtime. */
export type LoopSetupView = { tools: 'off' | 'read' | 'write'; ownRuntimes: boolean; pause: boolean };

export interface NexusApi {
  openWorkspace(): Promise<string | null>;
  detectRuntimes(): Promise<Record<string, RuntimeStatus>>;
  gitStatus(cwd: string): Promise<GitStatus>;
  gitCommit(cwd: string, message: string): Promise<{ ok: boolean; output: string }>;
  gitPush(cwd: string): Promise<{ ok: boolean; output: string }>;
  gitBranches(cwd: string): Promise<{ ok: boolean; current: string; branches: string[]; error?: string }>;
  gitBranchCreate(cwd: string, name: string, switchTo: boolean): Promise<{ ok: boolean; output: string }>;
  gitSwitch(cwd: string, name: string): Promise<{ ok: boolean; output: string }>;
  attachPick(workspace: string | null): Promise<{ ok: boolean; canceled?: boolean; label?: string; block?: string; chars?: number; error?: string }>;
  attachCompose(message: string, blocks: string[]): Promise<{ ok: boolean; text?: string; error?: string }>;
  gitDiff(cwd: string, filePath: string): Promise<{ ok: boolean; output: string }>;
  gitInit(cwd: string): Promise<{ ok: boolean; output: string }>;
  gitAnalyze(cwd: string): Promise<RecoveryFinding[]>;
  gitRecover(cwd: string, kind: FindingKind, params: Record<string, string>): Promise<{ ok: boolean; error?: string }>;
  loadTree(file: string): Promise<ParseResult & { info: TreeInfo }>;
  treeLibrary(cwd?: string): Promise<TreeEntry[]>;
  saveTree(file: string, doc: NexusDoc): Promise<boolean>;
  treePick(save?: boolean): Promise<string | null>;
  startAgent(cwd: string, runtime: string, prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string): Promise<number>;
  resumeSession(cwd: string, runtime: string, sessionId: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string): Promise<{ ok: boolean; id?: number; error?: string }>;
  concurrencyGet(project: string): Promise<{ maxOperations: number; maxSubagents: number; sessionTimeoutMinutes: number }>;
  concurrencySet(project: string, patch: { maxOperations?: number; maxSubagents?: number; sessionTimeoutMinutes?: number }): Promise<{ maxOperations: number; maxSubagents: number; sessionTimeoutMinutes: number }>;
  projectRuntimesGet(project: string): Promise<string[]>;
  projectRuntimesSet(project: string, disabled: string[]): Promise<string[]>;
  treeCapGet(): Promise<number>;
  treeCapSet(value: number): Promise<number>;
  negotiationCapGet(): Promise<number>;
  negotiationCapSet(value: number): Promise<number>;
  relayLimitsGet(): Promise<{ current: Record<string, number>; defaults: Record<string, number> }>;
  relayLimitsSet(patch: Record<string, number>): Promise<Record<string, number>>;
  pipelineCapsGet(): Promise<{ current: { sections: Record<string, number>; relay: Record<string, number> }; defaults: { sections: Record<string, number>; relay: Record<string, number> } }>;
  pipelineCapsSet(patch: { sections?: Record<string, number>; relay?: Record<string, number> }): Promise<{ sections: Record<string, number>; relay: Record<string, number> }>;
  limitsPresetsGet(): Promise<Record<string, LimitPresetView>>;
  defaultRuntimeGet(): Promise<string>;
  defaultRuntimeSet(value: string): Promise<string>;
  localModelsFind(): Promise<Array<{ id: string; name: string; baseUrl: string; models: string[] }>>;
  relaySend(sessionId: number, line: string, req: RelayRequestView): Promise<{ ok: boolean; relayed?: boolean; error?: string }>;
  onRelay(cb: (o: RelayEventView) => void): void;
  parseCommand(line: string): Promise<{ kind: 'app' | 'native' | 'plain'; name: string; args: string; raw: string }>;
  getRuntimeCapabilities(runtime: string): Promise<{ runtime: string; resume: { continueLast: string[] | null; resumeById: string[] | null }; nativeCommands: string[]; interactive: boolean }>;
  delegateAgent(cwd: string, from: string, to: string, runtime: string, kind: 'task' | 'review', prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string): Promise<{ taskId: number; sessionId: number }>;
  delegationHistory(): Promise<unknown[]>;
  loopStart(cwd: string, req: { project: string; objective: string; node: string; nodePrompt?: string; runtime: string; maxPasses: number; roles?: LoopRole[]; treeFile?: string; tools?: string; ownRuntimes?: boolean; pause?: boolean; permissions?: Record<string, string>; continueId?: string; note?: string }, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, pausedRoles?: string[]): Promise<{ run: LoopRunView; sessionId: number }>;
  loopStop(runId: string): Promise<LoopRunView | null>;
  loopComplete(runId: string, evidence?: string): Promise<LoopRunView | null>;
  loopList(project: string): Promise<LoopRunView[]>;
  onLoopState(cb: (v: LoopRunView) => void): void;
  onLoopPass(cb: (o: { runId: string; sessionId: number; pass: number; phase?: string; node?: string; label?: string }) => void): void;
  onLoopNote(cb: (o: { runId: string; text: string; meta?: RelayNoteView }) => void): void;
  worktreeList(cwd: string): Promise<Array<{ path: string; branch?: string; head?: string }>>;
  worktreeCreate(cwd: string, name: string, base?: string): Promise<{ ok: boolean; path?: string; branch?: string; error?: string }>;
  worktreeRemove(cwd: string, name: string): Promise<{ ok: boolean; error?: string }>;
  worktreeResolve(cwd: string, branch: string): Promise<string | null>;
  usageTotals(): Promise<Record<string, { sessions: number; requests: number; outputBytes: number; estTokens: number; real?: { prompt: number; completion: number; total: number } }>>;
  boardsList(project: string): Promise<Board[]>;
  boardsCreate(project: string, name: string): Promise<Board>;
  boardsRemove(project: string, boardId: string): Promise<boolean>;
  boardsAddColumn(project: string, boardId: string, title: string): Promise<unknown>;
  boardsRemoveColumn(project: string, boardId: string, columnId: string): Promise<boolean>;
  boardsAddCard(project: string, boardId: string, columnId: string, title: string, notes?: string): Promise<unknown>;
  boardsUpdateCard(project: string, boardId: string, cardId: string, patch: CardPatch): Promise<unknown>;
  boardsMoveCard(project: string, boardId: string, cardId: string, toColumnId: string, beforeCardId?: string | null): Promise<unknown>;
  boardsRemoveCard(project: string, boardId: string, cardId: string): Promise<boolean>;
  boardsAddChecklistItem(project: string, boardId: string, cardId: string, text: string): Promise<unknown>;
  boardsToggleChecklistItem(project: string, boardId: string, cardId: string, itemId: string): Promise<unknown>;
  boardsRemoveChecklistItem(project: string, boardId: string, cardId: string, itemId: string): Promise<boolean>;
  boardsAddMilestone(project: string, boardId: string, title: string, due?: string): Promise<unknown>;
  boardsToggleMilestone(project: string, boardId: string, milestoneId: string): Promise<unknown>;
  boardsRemoveMilestone(project: string, boardId: string, milestoneId: string): Promise<boolean>;
  boardsExportRtf(project: string, boardId: string, cardId: string): Promise<{ ok: boolean; error?: string; path?: string }>;
  filesOpen(filePath: string, workspace?: string): Promise<{ ok: boolean; error?: string }>;
  filesReveal(filePath: string): Promise<boolean>;
  artifactsList(project: string, cardId: string): Promise<ArtifactMeta[]>;
  artifactsSaveDoc(project: string, cardId: string, name: string, text: string): Promise<ArtifactMeta>;
  artifactsLoadDoc(project: string, cardId: string, name: string): Promise<string>;
  artifactsSaveDrawing(project: string, cardId: string, name: string, dataUrl: string): Promise<ArtifactMeta>;
  artifactsLoadDrawing(project: string, cardId: string, name: string): Promise<string>;
  artifactsRemove(project: string, cardId: string, meta: ArtifactMeta): Promise<boolean>;
  buildsList(project: string): Promise<Build[]>;
  buildsCreate(project: string, name: string, planLines?: string[]): Promise<Build>;
  buildsRemove(project: string, buildId: string): Promise<boolean>;
  buildsAddStep(project: string, buildId: string, text: string, needsApproval?: boolean): Promise<BuildStep>;
  buildsRemoveStep(project: string, buildId: string, stepId: string): Promise<boolean>;
  buildsSetStepStatus(project: string, buildId: string, stepId: string, status: StepStatus): Promise<Build>;
  buildsDecide(project: string, buildId: string, stepId: string, decision: 'approved' | 'denied', note?: string): Promise<Build>;
  buildsComplete(project: string, buildId: string): Promise<{ build: Build; reportPath: string }>;
  testsQueue(cwd: string, nodeName: string, autoApprove: boolean, project?: string): Promise<{ buildId: string; stepId: string; sensitive: boolean }>;
  testsRun(cwd: string, project?: string): Promise<{ ok: boolean; code: number; output: string }>;
  automationConnectors(project: string): Promise<ConnectorConfig[]>;
  automationSetConnector(project: string, config: ConnectorConfig): Promise<ConnectorConfig>;
  automationRemoveConnector(project: string, id: string): Promise<boolean>;
  automationWorkflows(project: string): Promise<Workflow[]>;
  automationCreateWorkflow(project: string, name: string, stepsText: string): Promise<Workflow>;
  automationSetWorkflowSteps(project: string, workflowId: string, stepsText: string): Promise<Workflow>;
  automationRemoveWorkflow(project: string, workflowId: string): Promise<boolean>;
  automationTriggers(project: string): Promise<Trigger[]>;
  automationAddTrigger(project: string, event: TriggerEvent, workflowId: string, enabled?: boolean): Promise<Trigger>;
  automationSetTriggerEnabled(project: string, triggerId: string, enabled: boolean): Promise<Trigger>;
  automationRemoveTrigger(project: string, triggerId: string): Promise<boolean>;
  onAutomationNotify(cb: (o: { project: string; text: string; reply?: string }) => void): void;
  skillsList(): Promise<Skill[]>;
  skillsCreate(name: string, description: string, body: string): Promise<Skill>;
  skillsUpdate(id: string, patch: { name?: string; description?: string; body?: string }): Promise<Skill>;
  skillsRemove(id: string): Promise<boolean>;
  skillsContext(ids: string[]): Promise<string>;
  pluginsList(): Promise<InstalledPlugin[]>;
  pluginsInstall(json: string): Promise<InstalledPlugin>;
  pluginsRemove(id: string): Promise<boolean>;
  trackersList(): Promise<TrackerDef[]>;
  trackersCreate(name: string, dims: string[]): Promise<TrackerDef>;
  trackersRemove(id: string): Promise<boolean>;
  trackersTotals(id: string): Promise<TrackerTotals[]>;
  trackersGetContext(project: string): Promise<TrackerContext>;
  trackersSetContext(project: string, ctx: TrackerContext): Promise<boolean>;
  runtimesEffective(): Promise<Array<Record<string, unknown>>>;
  runtimesDownload(id: string): Promise<{ ok: boolean; error?: string }>;
  openLink(address: string): Promise<{ ok: boolean; error?: string }>;
  settingsAll(): Promise<Record<string, Record<string, unknown>>>;
  settingsSet(id: string, patch: Record<string, unknown>): Promise<boolean>;
  settingsRemove(id: string): Promise<boolean>;
  loopCapGet(): Promise<number>;
  loopCapSet(value: number): Promise<number>;
  loopSetupGet(): Promise<LoopSetupView>;
  loopSetupSet(patch: Partial<LoopSetupView>): Promise<LoopSetupView>;
  runtimeSetKey(id: string, key: string): Promise<{ ok: boolean; error?: string }>;
  onAgentOutput(cb: (o: AgentOutput) => void): void;
  onAgentExit(cb: (o: { id: number; code: number | null; timedOut?: boolean }) => void): void;
  onAgentTurn(cb: (o: { id: number; busy: boolean }) => void): void;
  onAgentAsk(cb: (o: AgentAskView) => void): void;
  answerAgent(ask: number, text: string): void;
  sendAgentInput(id: number, line: string, opts?: { reasoning: string; permission: string; tokenLimit: number }): void;
  stopAgent(id: number): void;
}

contextBridge.exposeInMainWorld('nexus', {
  // @sps preload.openWorkspace
  // @what Invoke the workspace picker in the main process.
  // @params none
  // @sideEffects Opens a native directory dialog via IPC.
  // @returns {Promise<string | null>} Chosen directory or null.
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  // @sps preload.detectRuntimes
  // @params none
  // @what Ask the main process to probe allow-listed runtimes.
  // @sideEffects Probes executables via IPC.
  // @returns {Promise<Record<string, RuntimeStatus>>} Availability map.
  detectRuntimes: () => ipcRenderer.invoke('runtimes:detect'),
  // @sps preload.gitStatus
  // @what Request git status for a folder.
  // @params {string} cwd - Folder to inspect.
  // @sideEffects Runs local git commands via IPC.
  // @returns {Promise<GitStatus>} Status snapshot.
  gitStatus: (cwd: string) => ipcRenderer.invoke('git:status', cwd),
  // @sps preload.gitCommit
  // @what Stage every change and commit with the owner's message (owner Q4;
  //       the UI confirms first).
  // @params {string} cwd - Repository directory.
  // @params {string} message - Commit message.
  // @sideEffects Runs local git write commands via IPC.
  // @returns {Promise<{ok: boolean, output: string}>} Result.
  gitCommit: (cwd: string, message: string) => ipcRenderer.invoke('git:commit', cwd, message),
  // @sps preload.gitPush
  // @what Push the current branch to the configured remote (owner Q4; the UI
  //       confirms first and discloses that git traffic is unfiltered).
  // @params {string} cwd - Repository directory.
  // @sideEffects Runs git push via IPC (system git network traffic).
  // @returns {Promise<{ok: boolean, output: string}>} Result.
  gitPush: (cwd: string) => ipcRenderer.invoke('git:push', cwd),
  // @sps preload.gitBranches
  // @what List local branches and the checked-out one (owner Q10b; read-only).
  // @params {string} cwd - Repository directory.
  // @sideEffects Runs local read-only git commands via IPC.
  // @returns {Promise<{ok: boolean, current: string, branches: string[], error?: string}>} Branch list.
  gitBranches: (cwd: string) => ipcRenderer.invoke('git:branches', cwd),
  // @sps preload.gitBranchCreate
  // @what Create a local branch, optionally switching to it (owner Q10b; the UI confirms first).
  // @params {string} cwd - Repository directory.
  // @params {string} name - New branch name.
  // @params {boolean} switchTo - Also check it out.
  // @sideEffects Runs local git write commands via IPC.
  // @returns {Promise<{ok: boolean, output: string}>} Result.
  gitBranchCreate: (cwd: string, name: string, switchTo: boolean) => ipcRenderer.invoke('git:branch-create', cwd, name, switchTo),
  // @sps preload.gitSwitch
  // @what Switch to an existing local branch (owner Q10b; the UI confirms first; refused with uncommitted changes or live sessions).
  // @params {string} cwd - Repository directory.
  // @params {string} name - Target branch.
  // @sideEffects Runs local git write commands via IPC.
  // @returns {Promise<{ok: boolean, output: string}>} Result.
  gitSwitch: (cwd: string, name: string) => ipcRenderer.invoke('git:switch', cwd, name),
  // @sps preload.attachPick
  // @what Let the owner pick a text file to attach to the next Send (owner Q10e); main checks size, binary, secrets, and local paths.
  // @params {string | null} workspace - Current workspace (dialog start folder and label base).
  // @sideEffects Opens a native file dialog; reads the picked file in main.
  // @returns {Promise<{ok: boolean, canceled?: boolean, label?: string, block?: string, chars?: number, error?: string}>} The attachment block or why not.
  attachPick: (workspace: string | null) => ipcRenderer.invoke('attach:pick', workspace),
  // @sps preload.attachCompose
  // @what Join the owner's message with attachment blocks under the count/size caps (owner Q10e).
  // @params {string} message - Typed message.
  // @params {string[]} blocks - Attachment blocks.
  // @sideEffects none (pure core function in main)
  // @returns {Promise<{ok: boolean, text?: string, error?: string}>} The composed message or why not.
  attachCompose: (message: string, blocks: string[]) => ipcRenderer.invoke('attach:compose', message, blocks),
  // @sps preload.gitDiff
  // @what Read-only diff of one workspace-relative path against HEAD.
  // @params {string} cwd - Repository directory.
  // @params {string} filePath - Workspace-relative path.
  // @sideEffects none (read-only git diff via IPC).
  // @returns {Promise<{ok: boolean, output: string}>} The diff text.
  gitDiff: (cwd: string, filePath: string) => ipcRenderer.invoke('git:diff', cwd, filePath),
  // @sps preload.gitInit
  // @what Start version history in a folder that has none (explicit owner action).
  // @params {string} cwd - The folder.
  // @sideEffects Runs a local `git init` in main; commits nothing.
  // @returns {Promise<{ok: boolean, output: string}>} Success plus git's output.
  gitInit: (cwd: string) => ipcRenderer.invoke('git:init', cwd),
  // @sps preload.gitAnalyze
  // @what Detect git mismatches in a repository (read-only analysis).
  // @params {string} cwd - Repository directory.
  // @sideEffects Runs local git read commands via IPC.
  // @returns {Promise<RecoveryFinding[]>} Detected findings with safe fixes.
  gitAnalyze: (cwd: string) => ipcRenderer.invoke('git:analyze', cwd),
  // @sps preload.gitRecover
  // @what Execute one safe git recovery command.
  // @params {string} cwd - Repository directory.
  // @params {FindingKind} kind - Finding kind being fixed.
  // @params {Record<string, string>} params - Fix parameters.
  // @sideEffects Runs the local git recovery command via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  gitRecover: (cwd: string, kind: FindingKind, params: Record<string, string>) =>
    ipcRenderer.invoke('git:recover', cwd, kind, params),
  // @sps preload.loadTree
  // @what Parse a .nexus file via the main process.
  // @params {string} file - Path to the .nexus file.
  // @sideEffects Reads the file via IPC.
  // @returns {Promise<ParseResult>} Parsed document and errors.
  loadTree: (file: string) => ipcRenderer.invoke('tree:load', file),
  // @sps preload.treeLibrary
  // @what List the trees to choose from: the project's own and the shipped ones, with their descriptions.
  // @params {string} [cwd] - Open project folder.
  // @sideEffects IPC round-trip to main.
  // @returns {Promise<TreeEntry[]>} The trees.
  treeLibrary: (cwd?: string) => ipcRenderer.invoke('tree:library', cwd),
  // @sps preload.saveTree
  // @what Serialize and save a tree document.
  // @params {string} file - Destination path.
  // @params {NexusDoc} doc - Document to serialize.
  // @sideEffects Writes the file via IPC.
  // @returns {Promise<boolean>} True when saved.
  saveTree: (file: string, doc: NexusDoc) => ipcRenderer.invoke('tree:save', file, doc),
  // @sps preload.treePick
  // @what Open a native file dialog for .nexus trees: to open one, or to name the file a tree is saved to.
  // @params {boolean} [save] - True for the save dialog.
  // @sideEffects Opens a native file dialog via IPC.
  // @returns {Promise<string | null>} Chosen path or null.
  treePick: (save?: boolean) => ipcRenderer.invoke('tree:pick', save),
  // @sps preload.startAgent
  // @what Start a CLI agent session in a workspace.
  // @params {string} cwd - Workspace directory.
  // @params {string} runtime - Allow-listed runtime id.
  // @params {string} prompt - Initial prompt line.
  // @params {{reasoning: string, permission: string, tokenLimit: number}} opts - Reasoning/permission/token options.
  // @params {string} [context] - Extra system context (e.g. enabled skills).
  // @params {Record<string, string>} [tags] - Tracker dimension tags for usage recording.
  // @params {string} [worktreeBranch] - Node's worktree branch; the session runs there when present.
  // @params {string} [nodeName] - Selected node name (concurrency accounting per node).
  // @sideEffects Spawns the agent process via IPC.
  // @returns {Promise<number>} Session id.
  startAgent: (cwd: string, runtime: string, prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string) =>
    ipcRenderer.invoke('agent:start', cwd, runtime, prompt, opts, context, tags, worktreeBranch, nodeName),
  // @sps preload.resumeSession
  // @what Resume a prior CLI session — continue the most recent, or resume one by id.
  // @params {string} cwd - Workspace directory.
  // @params {string} runtime - Allow-listed runtime id.
  // @params {string} sessionId - Session id to resume ('' continues the most recent).
  // @params {{reasoning: string, permission: string, tokenLimit: number}} opts - Reasoning/permission/token options.
  // @params {string} [context] - Extra system context (e.g. enabled skills).
  // @params {Record<string, string>} [tags] - Tracker dimension tags for usage recording.
  // @params {string} [worktreeBranch] - Node's worktree branch; the session runs there when present.
  // @params {string} [nodeName] - Selected node name (concurrency accounting per node).
  // @sideEffects Spawns the resumed agent process via IPC. Zero-traffic: no prompt is sent.
  // @returns {Promise<{ok: boolean, id?: number, error?: string}>} ok=false with an error when the runtime cannot resume.
  resumeSession: (cwd: string, runtime: string, sessionId: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, nodeName?: string) =>
    ipcRenderer.invoke('agent:resume', cwd, runtime, sessionId, opts, context, tags, worktreeBranch, nodeName),
  // @sps preload.concurrencyGet
  // @what Read one project's resolved concurrency ceilings.
  // @params {string} project - Project key (workspace basename).
  // @sideEffects none
  // @returns {Promise<{maxOperations: number, maxSubagents: number, sessionTimeoutMinutes: number}>} Effective ceilings and timeout.
  concurrencyGet: (project: string) => ipcRenderer.invoke('concurrency:get', project),
  // @sps preload.concurrencySet
  // @what Persist one project's concurrency ceilings and session timeout (clamped).
  // @params {string} project - Project key (workspace basename).
  // @params {{maxOperations?: number, maxSubagents?: number, sessionTimeoutMinutes?: number}} patch - Values to merge.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<{maxOperations: number, maxSubagents: number, sessionTimeoutMinutes: number}>} Stored values.
  concurrencySet: (project: string, patch: { maxOperations?: number; maxSubagents?: number; sessionTimeoutMinutes?: number }) =>
    ipcRenderer.invoke('concurrency:set', project, patch),
  // @sps preload.projectRuntimesGet
  // @what Read the runtime ids disabled for one project (G9; empty = all allowed).
  // @params {string} project - Project key (workspace basename).
  // @sideEffects none
  // @returns {Promise<string[]>} The disabled runtime ids.
  projectRuntimesGet: (project: string) => ipcRenderer.invoke('project-runtimes:get', project),
  // @sps preload.projectRuntimesSet
  // @what Persist the owner's per-project runtime disable list (G9).
  // @params {string} project - Project key (workspace basename).
  // @params {string[]} disabled - Runtime ids to disable (sanitised in main).
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<string[]>} The stored list.
  projectRuntimesSet: (project: string, disabled: string[]) => ipcRenderer.invoke('project-runtimes:set', project, disabled),
  // @sps preload.treeCapGet
  // @what Read the tree-wide active-session ceiling (owner Q4).
  // @params none
  // @sideEffects none
  // @returns {Promise<number>} The effective ceiling.
  treeCapGet: () => ipcRenderer.invoke('tree-cap:get'),
  // @sps preload.treeCapSet
  // @what Persist the tree-wide active-session ceiling (clamped in main).
  // @params {number} value - Owner-chosen ceiling.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<number>} The stored (clamped) value.
  treeCapSet: (value: number) => ipcRenderer.invoke('tree-cap:set', value),
  // @sps preload.negotiationCapGet
  // @what Read the negotiation round cap for negotiate= pairs.
  // @params none
  // @sideEffects none
  // @returns {Promise<number>} The effective round cap.
  negotiationCapGet: () => ipcRenderer.invoke('negotiation-cap:get'),
  // @sps preload.negotiationCapSet
  // @what Persist the negotiation round cap (clamped in main).
  // @params {number} value - Owner-chosen round cap.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<number>} The stored (clamped) value.
  negotiationCapSet: (value: number) => ipcRenderer.invoke('negotiation-cap:set', value),
  // @sps preload.relayLimitsGet
  // @what Read the resolved relay limits with their built-in defaults (the
  //       settings UI shows every lock, never a hidden constant).
  // @params none
  // @sideEffects none
  // @returns {Promise<{current: Record<string, number>, defaults: Record<string, number>}>} Current and default limits.
  relayLimitsGet: () => ipcRenderer.invoke('relay-limits:get'),
  // @sps preload.relayLimitsSet
  // @what Persist user overrides for relay limits (clamped in main).
  // @params {Record<string, number>} patch - Key -> candidate value.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<Record<string, number>>} The resolved limits after the patch.
  relayLimitsSet: (patch: Record<string, number>) => ipcRenderer.invoke('relay-limits:set', patch),
  // @sps preload.pipelineCapsGet
  // @what Read the resolved pipeline caps (contract sections + relay package)
  //       with their built-in defaults.
  // @params none
  // @sideEffects none
  // @returns {Promise<object>} Current and default cap sets.
  pipelineCapsGet: () => ipcRenderer.invoke('pipeline-caps:get'),
  // @sps preload.pipelineCapsSet
  // @what Persist user overrides for pipeline caps (clamped in main).
  // @params {{sections?: Record<string, number>, relay?: Record<string, number>}} patch - Candidate values.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<object>} The resolved caps after the patch.
  pipelineCapsSet: (patch: { sections?: Record<string, number>; relay?: Record<string, number> }) => ipcRenderer.invoke('pipeline-caps:set', patch),
  // @sps preload.limitsPresetsGet
  // @what Read the named limit presets (low/medium/high/ultra; low = the
  //       built-in defaults) as one-click starting points for the settings UI.
  // @params none
  // @sideEffects none
  // @returns {Promise<Record<string, LimitPresetView>>} The preset map.
  limitsPresetsGet: () => ipcRenderer.invoke('limits-presets:get'),
  // @sps preload.defaultRuntimeGet
  // @what Read the machine-level preferred runtime (owner 2026-12-09).
  // @params none
  // @sideEffects none
  // @returns {Promise<string>} The preferred runtime id, or ''.
  defaultRuntimeGet: () => ipcRenderer.invoke('default-runtime:get'),
  // @sps preload.defaultRuntimeSet
  // @what Persist the machine-level preferred runtime ('' clears it).
  // @params {string} value - Runtime id, or '' for none.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<string>} The stored value.
  defaultRuntimeSet: (value: string) => ipcRenderer.invoke('default-runtime:set', value),
  // @sps preload.localModelsFind
  // @what List the model servers on this computer with their models.
  // @params none
  // @sideEffects Asks this computer for its models via IPC.
  // @returns {Promise<Array<{id: string, name: string, baseUrl: string, models: string[]}>>} The servers that answered.
  localModelsFind: () => ipcRenderer.invoke('local-models:find'),
  // @sps preload.relaySend
  // @what Send the owner's message to a node session; when the node has
  //       children the main process relays the reply down the tree in tree
  //       order, runs the header gates, and reports back (deterministic relay).
  // @params {number} sessionId - Root session id.
  // @params {string} line - The owner's message.
  // @params {RelayRequestView} req - Tree snapshot, tree file, paused nodes, per-node options.
  // @sideEffects Invokes the relay over IPC (sends traffic).
  // @returns {Promise<{ok: boolean, relayed?: boolean, error?: string}>} Whether the Send was accepted and relays.
  relaySend: (sessionId: number, line: string, req: RelayRequestView) => ipcRenderer.invoke('relay:send', sessionId, line, req),
  // @sps preload.onRelay
  // @what Subscribe to relay events: a child session started (step), a status
  //       line (note), the report back (report), and the relay's end (done).
  // @params {(o: RelayEventView) => void} cb - Callback receiving typed events.
  // @sideEffects Registers four IPC listeners.
  // @returns {void}
  onRelay: (cb: (o: RelayEventView) => void) => {
    for (const type of ['step', 'note', 'report', 'done'] as const) {
      ipcRenderer.on('relay:' + type, (_e, o: Omit<RelayEventView, 'type'>) => cb({ ...o, type }));
    }
  },
  // @sps preload.parseCommand
  // @what Classify an input line as an app command, a native command, or a plain message.
  // @params {string} line - The raw input line.
  // @sideEffects Invokes the pure slash-command parser via IPC.
  // @returns {Promise<{kind: 'app' | 'native' | 'plain', name: string, args: string, raw: string}>} The parsed input.
  parseCommand: (line: string) => ipcRenderer.invoke('command:parse', line),
  // @sps preload.getRuntimeCapabilities
  // @what Resolve a runtime's session capabilities (resumption support + native commands).
  // @params {string} runtime - Runtime identifier.
  // @sideEffects Invokes the capability registry via IPC.
  // @returns {Promise<{runtime: string, resume: {continueLast: string[] | null, resumeById: string[] | null}, nativeCommands: string[], interactive: boolean}>} The capabilities.
  getRuntimeCapabilities: (runtime: string) => ipcRenderer.invoke('runtime:capabilities', runtime),
  // @sps preload.delegateAgent
  // @what Delegate a task or review to another agent, spawning its session.
  // @params {string} cwd - Workspace directory.
  // @params {string} from - Delegating agent name.
  // @params {string} to - Receiving agent name.
  // @params {string} runtime - Receiving agent's runtime id.
  // @params {'task' | 'review'} kind - Delegation kind.
  // @params {string} prompt - Instruction for the receiver.
  // @params {{reasoning: string, permission: string, tokenLimit: number}} opts - Reasoning/permission/token options.
  // @params {string} [context] - Extra system context (e.g. enabled skills).
  // @params {Record<string, string>} [tags] - Tracker dimension tags for usage recording.
  // @params {string} [worktreeBranch] - Receiving node's worktree branch; its session runs there when present.
  // @sideEffects Spawns the receiving agent process via IPC.
  // @returns {Promise<{taskId: number, sessionId: number}>} Delegation and session ids.
  delegateAgent: (cwd: string, from: string, to: string, runtime: string, kind: 'task' | 'review', prompt: string, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string) =>
    ipcRenderer.invoke('agent:delegate', cwd, from, to, runtime, kind, prompt, opts, context, tags, worktreeBranch),
  // @sps preload.loopStart
  // @what Start a recursive improvement loop (the Run press is the explicit authorization).
  // @params {string} cwd - Workspace directory.
  // @params {object} req - Loop request (project, objective, node, nodePrompt, runtime, maxPasses, roles, treeFile, tools, ownRuntimes, pause, permissions per node; continueId and note to go on with an earlier run).
  // @params {object} opts - Chat options.
  // @params {string} [context] - Skill context block.
  // @params {Record<string, string>} [tags] - Tracker dimension tags.
  // @params {string} [worktreeBranch] - Loop node's worktree branch; pass sessions run there when present.
  // @params {string[]} [pausedRoles] - Node names whose paused gate refuses dispatch (skipped, never spawned).
  // @sideEffects Spawns pass sessions via IPC (traffic only because of this call).
  // @returns {Promise<{run: LoopRunView, sessionId: number}>} The run and its first pass session.
  loopStart: (cwd: string, req: { project: string; objective: string; node: string; nodePrompt?: string; runtime: string; maxPasses: number; roles?: LoopRole[]; treeFile?: string; tools?: string; ownRuntimes?: boolean; pause?: boolean; permissions?: Record<string, string>; continueId?: string; note?: string }, opts: { reasoning: string; permission: string; tokenLimit: number }, context?: string, tags?: Record<string, string>, worktreeBranch?: string, pausedRoles?: string[]) =>
    ipcRenderer.invoke('loop:start', cwd, req, opts, context, tags, worktreeBranch, pausedRoles),
  // @sps preload.loopStop
  // @what Immediately stop a loop (kills the current pass, blocks further passes).
  // @params {string} runId - Loop run identifier.
  // @sideEffects Kills the live pass session via IPC.
  // @returns {Promise<LoopRunView | null>} The stopped run view, or null when unknown.
  loopStop: (runId: string) => ipcRenderer.invoke('loop:stop', runId),
  // @sps preload.loopComplete
  // @what Record the owner's explicit attestation that the objective is met.
  // @params {string} runId - Loop run identifier.
  // @params {string} [evidence] - Optional note recording the gate evidence.
  // @sideEffects Marks the run complete via IPC.
  // @returns {Promise<LoopRunView | null>} The completed run view, or null when unknown.
  loopComplete: (runId: string, evidence?: string) => ipcRenderer.invoke('loop:complete', runId, evidence),
  // @sps preload.loopList
  // @what Read a project's recorded loop runs (the pass-record trail).
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<LoopRunView[]>} Run views, newest first.
  loopList: (project: string) => ipcRenderer.invoke('loop:list', project),
  // @sps preload.onLoopState
  // @what Subscribe to loop state changes (pass ends, stop, completion).
  // @params {(v: LoopRunView) => void} cb - Callback receiving the run view.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onLoopState: (cb: (v: LoopRunView) => void) => {
    ipcRenderer.on('loop:state', (_e, v: LoopRunView) => cb(v));
  },
  // @sps preload.onLoopPass
  // @what Subscribe to loop session starts (one per phase session of a pass).
  // @params {(o: {runId: string, sessionId: number, pass: number, phase?: string, node?: string}) => void} cb - Callback.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onLoopPass: (cb: (o: { runId: string; sessionId: number; pass: number; phase?: string; node?: string; label?: string }) => void) => {
    ipcRenderer.on('loop:pass', (_e, o: { runId: string; sessionId: number; pass: number; phase?: string; node?: string; label?: string }) => cb(o));
  },
  // @sps preload.onLoopNote
  // @what Subscribe to a loop pass's relay-round status lines (owner Q8).
  // @params {(o: {runId: string, text: string, meta?: RelayNoteView}) => void} cb - Listener.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onLoopNote: (cb: (o: { runId: string; text: string; meta?: RelayNoteView }) => void) => {
    ipcRenderer.on('loop:note', (_e, o: { runId: string; text: string; meta?: RelayNoteView }) => cb(o));
  },
  // @sps preload.delegationHistory
  // @params none
  // @what Read the delegation history.
  // @sideEffects none
  // @returns {Promise<unknown[]>} All delegation records.
  delegationHistory: () => ipcRenderer.invoke('delegation:history'),
  // @sps preload.worktreeList
  // @what List worktrees of the workspace repository.
  // @params {string} cwd - Repository directory.
  // @sideEffects Runs local git commands via IPC.
  // @returns {Promise<Array<{path: string, branch?: string, head?: string}>>} Worktree entries.
  worktreeList: (cwd: string) => ipcRenderer.invoke('worktree:list', cwd),
  // @sps preload.worktreeCreate
  // @what Create a task worktree in the app data directory.
  // @params {string} cwd - Repository directory.
  // @params {string} name - Task name.
  // @params {string} [base] - Base ref (default HEAD).
  // @sideEffects Creates the worktree via IPC.
  // @returns {Promise<{ok: boolean, path?: string, branch?: string, error?: string}>} Result.
  worktreeCreate: (cwd: string, name: string, base?: string) => ipcRenderer.invoke('worktree:create', cwd, name, base),
  // @sps preload.worktreeRemove
  // @what Remove a task worktree.
  // @params {string} cwd - Repository directory.
  // @params {string} name - Task name.
  // @sideEffects Removes the worktree via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  worktreeRemove: (cwd: string, name: string) => ipcRenderer.invoke('worktree:remove', cwd, name),
  // @sps preload.worktreeResolve
  // @what Resolve a tree node's worktree branch to its directory (read-only).
  // @params {string} cwd - Repository directory.
  // @params {string} branch - Branch name recorded on the node.
  // @sideEffects none (read-only resolution via IPC).
  // @returns {Promise<string | null>} The worktree path, or null when the branch has none.
  worktreeResolve: (cwd: string, branch: string) => ipcRenderer.invoke('worktree:resolve', cwd, branch),
  // @sps preload.usageTotals
  // @params none
  // @what Read per-project usage totals (estimates).
  // @sideEffects none
  // @returns {Promise<Record<string, {sessions: number, requests: number, outputBytes: number, estTokens: number}>>} Totals per project.
  usageTotals: () => ipcRenderer.invoke('usage:totals'),
  // @sps preload.boardsList
  // @what Read all kanban boards for a project.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<Board[]>} The project's boards.
  boardsList: (project: string) => ipcRenderer.invoke('boards:list', project),
  // @sps preload.boardsCreate
  // @what Create a kanban board (default columns) for a project.
  // @params {string} project - Project key.
  // @params {string} name - Board name.
  // @sideEffects Persists the board via IPC.
  // @returns {Promise<Board>} The created board.
  boardsCreate: (project: string, name: string) => ipcRenderer.invoke('boards:create', project, name),
  // @sps preload.boardsRemove
  // @what Delete a board.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  boardsRemove: (project: string, boardId: string) => ipcRenderer.invoke('boards:remove', project, boardId),
  // @sps preload.boardsAddColumn
  // @what Append a column to a board.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} title - Column title.
  // @sideEffects Persists the change via IPC.
  // @returns {Promise<unknown>} The created column.
  boardsAddColumn: (project: string, boardId: string, title: string) => ipcRenderer.invoke('boards:addColumn', project, boardId, title),
  // @sps preload.boardsRemoveColumn
  // @what Delete a column and its cards.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} columnId - Column identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  boardsRemoveColumn: (project: string, boardId: string, columnId: string) => ipcRenderer.invoke('boards:removeColumn', project, boardId, columnId),
  // @sps preload.boardsAddCard
  // @what Add a card to a column.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} columnId - Target column.
  // @params {string} title - Card title.
  // @params {string} [notes] - Optional initial notes.
  // @sideEffects Persists the card via IPC.
  // @returns {Promise<unknown>} The created card.
  boardsAddCard: (project: string, boardId: string, columnId: string, title: string, notes?: string) =>
    ipcRenderer.invoke('boards:addCard', project, boardId, columnId, title, notes),
  // @sps preload.boardsUpdateCard
  // @what Patch a card's title, notes, or milestone attachment.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @params {CardPatch} patch - Fields to change.
  // @sideEffects Persists the change via IPC.
  // @returns {Promise<unknown>} The updated card.
  boardsUpdateCard: (project: string, boardId: string, cardId: string, patch: CardPatch) =>
    ipcRenderer.invoke('boards:updateCard', project, boardId, cardId, patch),
  // @sps preload.boardsMoveCard
  // @what Move a card to a column and position.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card to move.
  // @params {string} toColumnId - Destination column.
  // @params {string | null} [beforeCardId] - Insert before this card (null appends).
  // @sideEffects Persists the move via IPC.
  // @returns {Promise<unknown>} The moved card.
  boardsMoveCard: (project: string, boardId: string, cardId: string, toColumnId: string, beforeCardId?: string | null) =>
    ipcRenderer.invoke('boards:moveCard', project, boardId, cardId, toColumnId, beforeCardId ?? null),
  // @sps preload.boardsRemoveCard
  // @what Delete a card.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  boardsRemoveCard: (project: string, boardId: string, cardId: string) => ipcRenderer.invoke('boards:removeCard', project, boardId, cardId),
  // @sps preload.boardsAddChecklistItem
  // @what Append a checklist item to a card.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @params {string} text - Item text.
  // @sideEffects Persists the item via IPC.
  // @returns {Promise<unknown>} The created item.
  boardsAddChecklistItem: (project: string, boardId: string, cardId: string, text: string) =>
    ipcRenderer.invoke('boards:addChecklistItem', project, boardId, cardId, text),
  // @sps preload.boardsToggleChecklistItem
  // @what Flip a checklist item's done state.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @params {string} itemId - Item identifier.
  // @sideEffects Persists the toggle via IPC.
  // @returns {Promise<unknown>} The toggled item.
  boardsToggleChecklistItem: (project: string, boardId: string, cardId: string, itemId: string) =>
    ipcRenderer.invoke('boards:toggleChecklistItem', project, boardId, cardId, itemId),
  // @sps preload.boardsRemoveChecklistItem
  // @what Delete a checklist item.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @params {string} itemId - Item identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  boardsRemoveChecklistItem: (project: string, boardId: string, cardId: string, itemId: string) =>
    ipcRenderer.invoke('boards:removeChecklistItem', project, boardId, cardId, itemId),
  // @sps preload.boardsAddMilestone
  // @what Add a milestone to a board.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} title - Milestone title.
  // @params {string} [due] - Optional due date string.
  // @sideEffects Persists the milestone via IPC.
  // @returns {Promise<unknown>} The created milestone.
  boardsAddMilestone: (project: string, boardId: string, title: string, due?: string) =>
    ipcRenderer.invoke('boards:addMilestone', project, boardId, title, due),
  // @sps preload.boardsToggleMilestone
  // @what Flip a milestone's done state.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} milestoneId - Milestone identifier.
  // @sideEffects Persists the toggle via IPC.
  // @returns {Promise<unknown>} The toggled milestone.
  boardsToggleMilestone: (project: string, boardId: string, milestoneId: string) =>
    ipcRenderer.invoke('boards:toggleMilestone', project, boardId, milestoneId),
  // @sps preload.boardsRemoveMilestone
  // @what Delete a milestone and detach it from cards.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} milestoneId - Milestone identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  boardsRemoveMilestone: (project: string, boardId: string, milestoneId: string) =>
    ipcRenderer.invoke('boards:removeMilestone', project, boardId, milestoneId),
  // @sps preload.boardsExportRtf
  // @what Export a card's notes and checklist as an RTF file via the save dialog.
  // @params {string} project - Project key.
  // @params {string} boardId - Board identifier.
  // @params {string} cardId - Card identifier.
  // @sideEffects Opens a native save dialog and writes the RTF file via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result ('cancelled' when dismissed).
  boardsExportRtf: (project: string, boardId: string, cardId: string) =>
    ipcRenderer.invoke('boards:exportRtf', project, boardId, cardId),
  // @sps preload.filesOpen
  // @what Open a file with the OS default application (file delivery in chat).
  //       G6: the main process refuses anything outside the workspace/app data
  //       and never opens executable or script extensions.
  // @params {string} filePath - Absolute path to an existing file.
  // @params {string} [workspace] - The current workspace, used by the safety rule.
  // @sideEffects Opens the file via the OS shell when allowed.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  filesOpen: (filePath: string, workspace?: string) => ipcRenderer.invoke('files:open', filePath, workspace),
  // @sps preload.filesReveal
  // @what Reveal a file in the OS file manager (file delivery in chat).
  // @params {string} filePath - Absolute path to an existing file.
  // @sideEffects Opens the file manager at the file's location.
  // @returns {Promise<boolean>} True when revealed.
  filesReveal: (filePath: string) => ipcRenderer.invoke('files:reveal', filePath),
  // @sps preload.artifactsList
  // @what List a card's stored artifacts (documents and drawings).
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @sideEffects none
  // @returns {Promise<ArtifactMeta[]>} Artifact metadata list.
  artifactsList: (project: string, cardId: string) => ipcRenderer.invoke('artifacts:list', project, cardId),
  // @sps preload.artifactsSaveDoc
  // @what Save a text document for a card.
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @params {string} name - Document base name.
  // @params {string} text - Document content.
  // @sideEffects Writes the artifact file via IPC.
  // @returns {Promise<ArtifactMeta>} Saved artifact metadata.
  artifactsSaveDoc: (project: string, cardId: string, name: string, text: string) =>
    ipcRenderer.invoke('artifacts:saveDoc', project, cardId, name, text),
  // @sps preload.artifactsLoadDoc
  // @what Read a stored document.
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @params {string} name - Document base name.
  // @sideEffects none
  // @returns {Promise<string>} Document content.
  artifactsLoadDoc: (project: string, cardId: string, name: string) =>
    ipcRenderer.invoke('artifacts:loadDoc', project, cardId, name),
  // @sps preload.artifactsSaveDrawing
  // @what Save a PNG drawing (data URL) for a card.
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @params {string} name - Drawing base name.
  // @params {string} dataUrl - PNG data URL.
  // @sideEffects Writes the artifact file via IPC.
  // @returns {Promise<ArtifactMeta>} Saved artifact metadata.
  artifactsSaveDrawing: (project: string, cardId: string, name: string, dataUrl: string) =>
    ipcRenderer.invoke('artifacts:saveDrawing', project, cardId, name, dataUrl),
  // @sps preload.artifactsLoadDrawing
  // @what Read a stored drawing as a PNG data URL.
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @params {string} name - Drawing base name.
  // @sideEffects none
  // @returns {Promise<string>} PNG data URL.
  artifactsLoadDrawing: (project: string, cardId: string, name: string) =>
    ipcRenderer.invoke('artifacts:loadDrawing', project, cardId, name),
  // @sps preload.artifactsRemove
  // @what Delete one stored artifact.
  // @params {string} project - Project key.
  // @params {string} cardId - Card identifier.
  // @params {ArtifactMeta} meta - Artifact to remove.
  // @sideEffects Deletes the artifact file via IPC.
  // @returns {Promise<boolean>} True when removed.
  artifactsRemove: (project: string, cardId: string, meta: ArtifactMeta) =>
    ipcRenderer.invoke('artifacts:remove', project, cardId, meta),
  // @sps preload.buildsList
  // @what Read all Build Mode builds for a project.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<Build[]>} The project's builds.
  buildsList: (project: string) => ipcRenderer.invoke('builds:list', project),
  // @sps preload.buildsCreate
  // @what Create a build with an initial plan.
  // @params {string} project - Project key.
  // @params {string} name - Build name.
  // @params {string[]} [planLines] - Initial step texts.
  // @sideEffects Persists the build via IPC.
  // @returns {Promise<Build>} The created build.
  buildsCreate: (project: string, name: string, planLines?: string[]) =>
    ipcRenderer.invoke('builds:create', project, name, planLines),
  // @sps preload.buildsRemove
  // @what Delete a build.
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  buildsRemove: (project: string, buildId: string) => ipcRenderer.invoke('builds:remove', project, buildId),
  // @sps preload.buildsAddStep
  // @what Append a plan step (optionally sensitive/approval-gated).
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @params {string} text - Step text.
  // @params {boolean} [needsApproval] - Mark sensitive.
  // @sideEffects Persists the step via IPC.
  // @returns {Promise<BuildStep>} The created step.
  buildsAddStep: (project: string, buildId: string, text: string, needsApproval?: boolean) =>
    ipcRenderer.invoke('builds:addStep', project, buildId, text, needsApproval),
  // @sps preload.buildsRemoveStep
  // @what Delete a plan step.
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @params {string} stepId - Step identifier.
  // @sideEffects Persists the removal via IPC.
  // @returns {Promise<boolean>} True when removed.
  buildsRemoveStep: (project: string, buildId: string, stepId: string) =>
    ipcRenderer.invoke('builds:removeStep', project, buildId, stepId),
  // @sps preload.buildsSetStepStatus
  // @what Move a step through its lifecycle.
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @params {string} stepId - Step identifier.
  // @params {StepStatus} status - New step status.
  // @sideEffects Persists the change via IPC.
  // @returns {Promise<Build>} The updated build.
  buildsSetStepStatus: (project: string, buildId: string, stepId: string, status: StepStatus) =>
    ipcRenderer.invoke('builds:setStepStatus', project, buildId, stepId, status),
  // @sps preload.buildsDecide
  // @what Record an approval decision for a sensitive step.
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @params {string} stepId - Step identifier.
  // @params {'approved' | 'denied'} decision - The decision.
  // @params {string} [note] - Optional reviewer note.
  // @sideEffects Persists the decision via IPC.
  // @returns {Promise<Build>} The updated build.
  buildsDecide: (project: string, buildId: string, stepId: string, decision: 'approved' | 'denied', note?: string) =>
    ipcRenderer.invoke('builds:decide', project, buildId, stepId, decision, note),
  // @sps preload.buildsComplete
  // @what Complete a build (writes its markdown report and returns its path).
  // @params {string} project - Project key.
  // @params {string} buildId - Build identifier.
  // @sideEffects Writes the report file via IPC.
  // @returns {Promise<{build: Build, reportPath: string}>} Completed build and report path.
  buildsComplete: (project: string, buildId: string) =>
    ipcRenderer.invoke('builds:complete', project, buildId),
  // @sps preload.testsQueue
  // @what Queue a test run as a Build step (sensitive unless auto-approved).
  // @params {string} cwd - Workspace (or worktree) whose tests should run.
  // @params {string} nodeName - Agent node the run belongs to.
  // @params {boolean} autoApprove - Owner flag: queue a non-sensitive step.
  // @params {string} [project] - Project whose BUILD panel holds the step (default 'tests').
  // @sideEffects Persists the queued step via IPC.
  // @returns {Promise<{buildId: string, stepId: string, sensitive: boolean}>} Queued step identity.
  testsQueue: (cwd: string, nodeName: string, autoApprove: boolean, project?: string) =>
    ipcRenderer.invoke('tests:queue', cwd, nodeName, autoApprove, project),
  // @sps preload.testsRun
  // @what Run the queued test run once its Build step is approved (or non-sensitive).
  // @params {string} cwd - Workspace (or worktree) whose tests should run.
  // @params {string} [project] - Project the step was queued under (default 'tests').
  // @sideEffects Spawns the test suite via IPC; updates the Build step.
  // @returns {Promise<{ok: boolean, code: number, output: string}>} Exit code and output tail.
  testsRun: (cwd: string, project?: string) => ipcRenderer.invoke('tests:run', cwd, project),
  // @sps preload.automationConnectors
  // @what Read a project's connector configurations.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<ConnectorConfig[]>} The connectors.
  automationConnectors: (project: string) => ipcRenderer.invoke('automation:connectors', project),
  // @sps preload.automationSetConnector
  // @what Insert or update a connector configuration.
  // @params {string} project - Project key.
  // @params {ConnectorConfig} config - The configuration.
  // @sideEffects Persists via IPC.
  // @returns {Promise<ConnectorConfig>} The stored configuration.
  automationSetConnector: (project: string, config: ConnectorConfig) =>
    ipcRenderer.invoke('automation:setConnector', project, config),
  // @sps preload.automationRemoveConnector
  // @what Delete a connector configuration.
  // @params {string} project - Project key.
  // @params {string} id - Connector identifier.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when removed.
  automationRemoveConnector: (project: string, id: string) =>
    ipcRenderer.invoke('automation:removeConnector', project, id),
  // @sps preload.automationWorkflows
  // @what Read a project's workflows.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<Workflow[]>} The workflows.
  automationWorkflows: (project: string) => ipcRenderer.invoke('automation:workflows', project),
  // @sps preload.automationCreateWorkflow
  // @what Create a workflow with parsed step lines.
  // @params {string} project - Project key.
  // @params {string} name - Workflow name.
  // @params {string} stepsText - Step lines ("action key=value …").
  // @sideEffects Persists via IPC.
  // @returns {Promise<Workflow>} The created workflow.
  automationCreateWorkflow: (project: string, name: string, stepsText: string) =>
    ipcRenderer.invoke('automation:createWorkflow', project, name, stepsText),
  // @sps preload.automationSetWorkflowSteps
  // @what Replace a workflow's steps.
  // @params {string} project - Project key.
  // @params {string} workflowId - Workflow identifier.
  // @params {string} stepsText - Step lines.
  // @sideEffects Persists via IPC.
  // @returns {Promise<Workflow>} The updated workflow.
  automationSetWorkflowSteps: (project: string, workflowId: string, stepsText: string) =>
    ipcRenderer.invoke('automation:setWorkflowSteps', project, workflowId, stepsText),
  // @sps preload.automationRemoveWorkflow
  // @what Delete a workflow (and its triggers).
  // @params {string} project - Project key.
  // @params {string} workflowId - Workflow identifier.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when removed.
  automationRemoveWorkflow: (project: string, workflowId: string) =>
    ipcRenderer.invoke('automation:removeWorkflow', project, workflowId),
  // @sps preload.automationTriggers
  // @what Read a project's triggers.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<Trigger[]>} The triggers.
  automationTriggers: (project: string) => ipcRenderer.invoke('automation:triggers', project),
  // @sps preload.automationAddTrigger
  // @what Bind an event to a workflow.
  // @params {string} project - Project key.
  // @params {TriggerEvent} event - Event to listen for.
  // @params {string} workflowId - Target workflow.
  // @params {boolean} [enabled] - Initial enable state.
  // @sideEffects Persists via IPC.
  // @returns {Promise<Trigger>} The created trigger.
  automationAddTrigger: (project: string, event: TriggerEvent, workflowId: string, enabled?: boolean) =>
    ipcRenderer.invoke('automation:addTrigger', project, event, workflowId, enabled),
  // @sps preload.automationSetTriggerEnabled
  // @what Flip a trigger's enable flag.
  // @params {string} project - Project key.
  // @params {string} triggerId - Trigger identifier.
  // @params {boolean} enabled - New state.
  // @sideEffects Persists via IPC.
  // @returns {Promise<Trigger>} The updated trigger.
  automationSetTriggerEnabled: (project: string, triggerId: string, enabled: boolean) =>
    ipcRenderer.invoke('automation:setTriggerEnabled', project, triggerId, enabled),
  // @sps preload.automationRemoveTrigger
  // @what Delete a trigger.
  // @params {string} project - Project key.
  // @params {string} triggerId - Trigger identifier.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when removed.
  automationRemoveTrigger: (project: string, triggerId: string) =>
    ipcRenderer.invoke('automation:removeTrigger', project, triggerId),
  // @sps preload.onAutomationNotify
  // @what Subscribe to automation notices (workflow steps and time limits); a connection a step asked sends its answer along.
  // @params {(o: {project: string, text: string, reply?: string}) => void} cb - Callback.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onAutomationNotify: (cb: (o: { project: string; text: string; reply?: string }) => void) => {
    ipcRenderer.on('automation:notify', (_e, o: { project: string; text: string; reply?: string }) => cb(o));
  },
  // @sps preload.skillsList
  // @what Read all skills (built-ins first).
  // @params none
  // @sideEffects none
  // @returns {Promise<Skill[]>} The skills.
  skillsList: () => ipcRenderer.invoke('skills:list'),
  // @sps preload.skillsCreate
  // @what Add a custom skill.
  // @params {string} name - Skill name.
  // @params {string} description - Short description.
  // @params {string} body - Instruction body.
  // @sideEffects Persists via IPC.
  // @returns {Promise<Skill>} The created skill.
  skillsCreate: (name: string, description: string, body: string) =>
    ipcRenderer.invoke('skills:create', name, description, body),
  // @sps preload.skillsUpdate
  // @what Edit a custom skill.
  // @params {string} id - Skill identifier.
  // @params {{name?: string, description?: string, body?: string}} patch - Fields to change.
  // @sideEffects Persists via IPC.
  // @returns {Promise<Skill>} The updated skill.
  skillsUpdate: (id: string, patch: { name?: string; description?: string; body?: string }) =>
    ipcRenderer.invoke('skills:update', id, patch),
  // @sps preload.skillsRemove
  // @what Delete a custom skill.
  // @params {string} id - Skill identifier.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when removed.
  skillsRemove: (id: string) => ipcRenderer.invoke('skills:remove', id),
  // @sps preload.skillsContext
  // @what Compose the context block for enabled skill ids.
  // @params {string[]} ids - Enabled skill ids.
  // @sideEffects none
  // @returns {Promise<string>} The context block ('' when none).
  skillsContext: (ids: string[]) => ipcRenderer.invoke('skills:context', ids),
  // @sps preload.pluginsList
  // @what List installed declarative plugins.
  // @params none
  // @sideEffects none
  // @returns {Promise<InstalledPlugin[]>} The installed plugins.
  pluginsList: () => ipcRenderer.invoke('plugins:list'),
  // @sps preload.pluginsInstall
  // @what Validate and install a plugin manifest from JSON.
  // @params {string} json - Raw manifest JSON.
  // @sideEffects Writes the manifest via IPC.
  // @returns {Promise<InstalledPlugin>} The installed plugin.
  pluginsInstall: (json: string) => ipcRenderer.invoke('plugins:install', json),
  // @sps preload.pluginsRemove
  // @what Uninstall a plugin.
  // @params {string} id - Plugin identifier.
  // @sideEffects Deletes the plugin via IPC.
  // @returns {Promise<boolean>} True when removed.
  pluginsRemove: (id: string) => ipcRenderer.invoke('plugins:remove', id),
  // @sps preload.trackersList
  // @what Read all tracker definitions (built-ins first).
  // @params none
  // @sideEffects none
  // @returns {Promise<TrackerDef[]>} The tracker definitions.
  trackersList: () => ipcRenderer.invoke('trackers:list'),
  // @sps preload.trackersCreate
  // @what Define a custom tracker.
  // @params {string} name - Tracker name.
  // @params {string[]} dims - Dimension names.
  // @sideEffects Persists via IPC.
  // @returns {Promise<TrackerDef>} The created tracker.
  trackersCreate: (name: string, dims: string[]) => ipcRenderer.invoke('trackers:create', name, dims),
  // @sps preload.trackersRemove
  // @what Delete a custom tracker.
  // @params {string} id - Tracker identifier.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when removed.
  trackersRemove: (id: string) => ipcRenderer.invoke('trackers:remove', id),
  // @sps preload.trackersTotals
  // @what Read aggregated totals for a tracker.
  // @params {string} id - Tracker identifier.
  // @sideEffects none
  // @returns {Promise<TrackerTotals[]>} Totals rows.
  trackersTotals: (id: string) => ipcRenderer.invoke('trackers:totals', id),
  // @sps preload.trackersGetContext
  // @what Read a project's client/product tracker labels.
  // @params {string} project - Project key.
  // @sideEffects none
  // @returns {Promise<TrackerContext>} The labels.
  trackersGetContext: (project: string) => ipcRenderer.invoke('trackers:getContext', project),
  // @sps preload.trackersSetContext
  // @what Store a project's client/product tracker labels.
  // @params {string} project - Project key.
  // @params {TrackerContext} ctx - The labels.
  // @sideEffects Persists via IPC.
  // @returns {Promise<boolean>} True when saved.
  trackersSetContext: (project: string, ctx: TrackerContext) => ipcRenderer.invoke('trackers:setContext', project, ctx),
  // @sps preload.runtimesEffective
  // @params none
  // @what Read the effective runtime list (built-ins + defaults + user settings).
  // @sideEffects none
  // @returns {Promise<Array<Record<string, unknown>>>} Effective runtime definitions.
  runtimesEffective: () => ipcRenderer.invoke('runtimes:effective'),
  // @sps preload.runtimesDownload
  // @what Open a runtime's official download page in the OS browser.
  // @params {string} id - Runtime identifier.
  // @sideEffects Opens the external browser via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  runtimesDownload: (id: string) => ipcRenderer.invoke('runtimes:download', id),
  // @sps preload.openLink
  // @what Open a web page in the OS browser.
  // @params {string} address - The page's address (http or https).
  // @sideEffects Opens the external browser via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  openLink: (address: string) => ipcRenderer.invoke('link:open', address),
  // @sps preload.settingsAll
  // @params none
  // @what Read all user runtime overrides.
  // @sideEffects none
  // @returns {Promise<Record<string, Record<string, unknown>>>} Override map.
  settingsAll: () => ipcRenderer.invoke('settings:all'),
  // @sps preload.settingsSet
  // @what Merge a patch into a runtime's user override.
  // @params {string} id - Runtime identifier.
  // @params {Record<string, unknown>} patch - Fields to merge.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<boolean>} True when saved.
  settingsSet: (id: string, patch: Record<string, unknown>) => ipcRenderer.invoke('settings:set', id, patch),
  // @sps preload.settingsRemove
  // @what Delete a custom runtime's override.
  // @params {string} id - Runtime identifier.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<boolean>} True when an override existed.
  settingsRemove: (id: string) => ipcRenderer.invoke('settings:remove', id),
  // @sps preload.loopCapGet
  // @params none
  // @what Read the owner-configurable loop pass ceiling.
  // @sideEffects none
  // @returns {Promise<number>} The configured ceiling (default 20, bound 1..2,000,000,000).
  loopCapGet: () => ipcRenderer.invoke('loop-cap:get'),
  // @sps preload.loopCapSet
  // @what Persist the owner-configurable loop pass ceiling.
  // @params {number} value - Owner-chosen ceiling.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<number>} The clamped value actually stored.
  loopCapSet: (value: number) => ipcRenderer.invoke('loop-cap:set', value),
  // @sps preload.loopSetupGet
  // @params none
  // @what Read how loops were last set up (tools, own runtimes).
  // @sideEffects none
  // @returns {Promise<LoopSetupView>} The setup.
  loopSetupGet: () => ipcRenderer.invoke('loop-setup:get'),
  // @sps preload.loopSetupSet
  // @what Remember the owner's loop setup.
  // @params {Partial<LoopSetupView>} patch - Changed values.
  // @sideEffects Persists settings via IPC.
  // @returns {Promise<LoopSetupView>} The stored setup.
  loopSetupSet: (patch: Partial<LoopSetupView>) => ipcRenderer.invoke('loop-setup:set', patch),
  // @sps preload.runtimeSetKey
  // @what Store an API key encrypted at rest (OS-level encryption).
  // @params {string} id - Credential id (e.g. 'anthropic').
  // @params {string} key - Plaintext key (never returned, never logged).
  // @sideEffects Writes the encrypted credential blob via IPC.
  // @returns {Promise<{ok: boolean, error?: string}>} Result.
  runtimeSetKey: (id: string, key: string) => ipcRenderer.invoke('runtime:setKey', id, key),
  // @sps preload.onAgentOutput
  // @what Subscribe to agent output chunks.
  // @params {(o: AgentOutput) => void} cb - Callback receiving output chunks.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onAgentOutput: (cb: (o: AgentOutput) => void) => {
    ipcRenderer.on('agent:output', (_e, o: AgentOutput) => cb(o));
  },
  // @sps preload.onAgentExit
  // @what Subscribe to agent session exit events.
  // @params {(o: {id: number, code: number | null, timedOut?: boolean}) => void} cb - Callback receiving exit info.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onAgentExit: (cb: (o: { id: number; code: number | null; timedOut?: boolean }) => void) => {
    ipcRenderer.on('agent:exit', (_e, o: { id: number; code: number | null; timedOut?: boolean }) => cb(o));
  },
  // @sps preload.onAgentTurn
  // @what Subscribe to an open session starting or finishing work on a message.
  // @params {(o: {id: number, busy: boolean}) => void} cb - Callback receiving the session and whether it is working.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onAgentTurn: (cb: (o: { id: number; busy: boolean }) => void) => {
    ipcRenderer.on('agent:turn', (_e, o: { id: number; busy: boolean }) => cb(o));
  },
  // @sps preload.onAgentAsk
  // @what Subscribe to agents asking the owner something: to allow a step, or a question of their own.
  // @params {(o: AgentAskView) => void} cb - Callback receiving the session, the question's number, and the question.
  // @sideEffects Registers an IPC listener.
  // @returns {void}
  onAgentAsk: (cb: (o: AgentAskView) => void) => {
    ipcRenderer.on('agent:ask', (_e, o: AgentAskView) => cb(o));
  },
  // @sps preload.answerAgent
  // @what Answer an agent's question.
  // @params {number} ask - The question's number.
  // @params {string} text - The answer; '' skips the question.
  // @sideEffects Lets the agent go on, via IPC.
  // @returns {void}
  answerAgent: (ask: number, text: string) => ipcRenderer.send('agent:answer', ask, text),
  // @sps preload.sendAgentInput
  // @what Send one input line to a session.
  // @params {number} id - Session id.
  // @params {string} line - Input text.
  // @params {object} [opts] - The agent's current reasoning/permission/token options.
  // @sideEffects Writes to the agent process via IPC.
  // @returns {void}
  sendAgentInput: (id: number, line: string, opts?: { reasoning: string; permission: string; tokenLimit: number }) => ipcRenderer.send('agent:input', id, line, opts),
  // @sps preload.stopAgent
  // @what Stop a session.
  // @params {number} id - Session id.
  // @sideEffects Kills the agent process via IPC.
  // @returns {void}
  stopAgent: (id: number) => ipcRenderer.send('agent:stop', id),
} satisfies NexusApi);