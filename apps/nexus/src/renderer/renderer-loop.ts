/**
 * @file renderer-loop.ts — LOOP tab: set up a loop over the agent tree, watch each stage while it
 * runs, answer when it pauses, continue it with a note, and read what every pass did.
 */

/** One stage of a pass: an agent's session, the tree's checks, or the wrap-up. */
interface StageLive {
  node: string;
  role: 'agent' | 'checks' | 'wrap';
  row: LoopPreviewLite | null;
  st: 'wait' | 'run' | 'ok' | 'bad' | 'skip';
  session: number | null;
  from: number;
  ms: number;
  calls: Set<string>;
  now: string;
  why: string;
}

/** The pass that is running, as the LOOP tab shows it. */
interface LoopLive { runId: string; pass: number; from: number; stages: StageLive[] }

/** Something to know or solve before a loop starts, with buttons that solve it. */
interface LoopTip { tone: 'warn' | 'err' | 'info'; text: string; actions: HTMLElement[] }

/** What the tab shows: a loop at work, one that can go on, or the setup of a new one. */
type LoopMode = 'busy' | 'again' | 'new';

/** What each choice of "Agents may" means. */
const LOOP_TOOLS_TEXT: Record<string, string> = {
  off: 'Agents only pass text to each other. No file is read or changed.',
  read: 'Agents can read the project. Nothing is changed. On Strata they can also look things up on the web.',
  write: 'Agents can edit files in the project and run commands. Reviewers only read. On Strata they can also look things up on the web.',
};

/** How a finished or paused run is worded, with its colour. */
const LOOP_STATUS_TEXT: Record<string, [string, string]> = {
  running: ['running', 'ok'], waiting: ['waiting for you', 'warn'], stopped: ['stopped', 'mute'],
  'cap-reached': ['all passes done', 'info'], complete: ['goal met', 'ok'],
};

/** The running pass; null when none runs. */
let loopLive: LoopLive | null = null;


/**
 * @sps renderer.saveLoopSetup
 * @what Remember a changed loop setting (tools, own runtimes, pause) and show what it means for the next loop.
 * @params {Partial<LoopSetupLite>} patch - The changed value.
 * @sideEffects Persists settings through the bridge; mutates state.loopSetup and the DOM.
 * @returns {Promise<void>} Resolves when the setting is stored and shown.
 */
function saveLoopSetup(patch: Partial<LoopSetupLite>): Promise<void> {
  return window.nexus.loopSetupSet(patch).then((v) => { state.loopSetup = v; renderLoop(); })
    .catch((e: Error) => { tell(`loop setup not saved: ${e.message}`, 'err'); renderLoop(); });
}


/**
 * @sps renderer.loopRoot
 * @what The agent the next loop starts from: the one chosen in the tab, else the top of the tree.
 * @params none
 * @sideEffects none
 * @returns {NexusNodeLite | undefined} The agent, or undefined without a tree.
 */
function loopRoot(): NexusNodeLite | undefined {
  const nodes = state.doc?.nodes ?? [];
  return nodes.find((n) => n.name === state.loopNode) ?? nodes.find((n) => !n.parent) ?? nodes[0];
}


/**
 * @sps renderer.loopFits
 * @what Tell whether a run belongs to the loaded tree, so that it can go on.
 * @params {LoopRunLite} run - The run.
 * @sideEffects none
 * @returns {boolean} True when its agent is in the tree and it ran from the same file.
 */
function loopFits(run: LoopRunLite): boolean {
  const file = (run.treeFile ?? '').replace(/\\/g, '/');
  return !!state.doc?.nodes.some((n) => n.name === run.node) && (!file || file === (state.treeFile ?? '').replace(/\\/g, '/'));
}


/**
 * @sps renderer.loopMode
 * @what Decide what the tab shows: a loop at work, one that can go on, or the setup of a new one.
 * @params none
 * @sideEffects none
 * @returns {LoopMode} The mode.
 */
function loopMode(): LoopMode {
  const run = state.loopRun;
  if (state.loopStarting || run?.status === 'running') return 'busy';
  return run && !state.loopNew && run.status !== 'complete' && loopFits(run) ? 'again' : 'new';
}


/** The owner's note for the next pass while it is being written: it survives a redraw and a start that was refused. */
let loopNote = '';

/**
 * @sps renderer.loopAsks
 * @what Tell whether the loop on screen is paused because it needs the owner's answer.
 * @params none
 * @sideEffects none
 * @returns {boolean} True while it waits.
 */
function loopAsks(): boolean {
  return loopMode() === 'again' && state.loopRun?.status === 'waiting';
}


/**
 * @sps renderer.richText
 * @what Show text an agent wrote formatted (lists, code, bold) in a box of its own.
 * @params {string} cls - Class of the box.
 * @params {string} text - The text.
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLElement} The box.
 */
function richText(cls: string, text: string): HTMLElement {
  const box = mkEl('div', cls + ' rich');
  renderNoteBlocks(coreNotes.parseNotes(text), box);
  return box;
}


/**
 * @sps renderer.loopRuntimeOf
 * @what The runtime a loop would run a node on: the same effective runtime the
 *       cards show, or the node's own when "Each agent on its own runtime" is on.
 * @params {NexusNodeLite} node - The node.
 * @sideEffects none
 * @returns {string} The runtime id.
 */
function loopRuntimeOf(node: NexusNodeLite): string {
  return coreLoopTools.loopRuntimeFor(node.runtime, state.loopSetup.ownRuntimes, () => effectiveNodeRuntime(node));
}


/**
 * @sps renderer.loopDriver
 * @what Look up how a runtime can use tools in a loop.
 * @params {string} id - Runtime id.
 * @sideEffects none
 * @returns {'claude' | 'codex' | 'strata' | 'api' | null} The tool driver, or null when the runtime is unknown or text only.
 */
function loopDriver(id: string): 'claude' | 'codex' | 'strata' | 'api' | null {
  const e = state.effective.find((x) => x.id === id);
  return e ? coreLoopTools.toolDriverFor(e) : null;
}


/**
 * @sps renderer.loopPreviewRows
 * @what List what one pass of a loop on a node would run (core/loop-tools
 *       loopPreview). A tree without a file runs direct sub-agents only, so
 *       deeper levels and negotiation are left out, as main does.
 * @params {NexusNodeLite} root - The loop node.
 * @sideEffects none
 * @returns {LoopPreviewLite[]} The rows in running order.
 */
function loopPreviewRows(root: NexusNodeLite): LoopPreviewLite[] {
  const all = state.doc?.nodes ?? [];
  const nodes = state.treeFile ? all
    : [root, ...all.filter((n) => n.parent === root.name).map((n) => ({ ...n, negotiate: undefined }))];
  return coreLoopTools.loopPreview(root, nodes, {
    mode: state.loopSetup.tools,
    paused: [...state.paused],
    // @sps renderer.loopPreviewRows.permissionOf
    // @what Look up a node's Permissions choice.
    // @params {string} n - Node name.
    // @sideEffects none
    // @returns {string} The choice; 'auto' when none was made.
    permissionOf: (n: string) => state.nodeOpts.get(n)?.permission ?? 'auto',
    runtimeOf: loopRuntimeOf,
    driverOf: loopDriver,
  });
}


/**
 * @sps renderer.loopRuntimeProblem
 * @what Tell why a runtime cannot take part in a loop right now.
 * @params {string} id - Runtime id.
 * @sideEffects none
 * @returns {string} The reason with where to fix it, or '' when it can run.
 */
function loopRuntimeProblem(id: string): string {
  const e = state.effective.find((x) => x.id === id);
  if (!e) return id === coreRegistry.DEFAULT_RUNTIME_TOKEN ? 'no local runtime is ready: start one, or choose a runtime for the agents' : `runtime '${id}' is not set up`;
  if (e.hidden) return `runtime '${id}' is hidden (Settings → Hidden runtimes)`;
  if (!state.runtimes[id] || state.runtimes[id].available) return '';
  return e.api ? `runtime '${id}' does not answer at ${e.baseUrl || 'its address'}` : `runtime '${id}' is not installed`;
}


/**
 * @sps renderer.loopProblems
 * @what Collect what would stop a loop on a node: runtimes that cannot run, with the agents that need them.
 * @params {NexusNodeLite} root - The loop node.
 * @sideEffects none
 * @returns {string[]} One line per problem.
 */
function loopProblems(root: NexusNodeLite): string[] {
  const by = new Map<string, string[]>();
  for (const r of loopPreviewRows(root)) {
    const p = loopRuntimeProblem(r.runtime);
    if (p) by.set(p, [...(by.get(p) ?? []), r.node]);
  }
  return [...by].map(([p, names]) => `${p} (needed by ${names.length > 3 ? plural(names.length, 'agent') : names.join(', ')})`);
}


/**
 * @sps renderer.loopStages
 * @what List the stages of one pass in order: every agent, the tree's checks, and the wrap-up.
 * @params {NexusNodeLite} root - The loop node.
 * @sideEffects none
 * @returns {StageLive[]} The stages, none started.
 */
function loopStages(root: NexusNodeLite): StageLive[] {
  const rows = loopPreviewRows(root);
  const out = rows.map((r) => newStage(r.node, 'agent', r));
  if (rows[0]?.step === 'lead') {
    if (state.treeInfo?.gates.length) out.push(newStage('Checks', 'checks', null));
    out.push(newStage(root.name, 'wrap', null));
  }
  return out;
}


/**
 * @sps renderer.newStage
 * @what Build one stage that has not started.
 * @params {string} node - Agent name, or 'Checks'.
 * @params {StageLive['role']} role - What the stage is.
 * @params {LoopPreviewLite | null} row - Its preview row, for agents.
 * @sideEffects none
 * @returns {StageLive} The stage.
 */
function newStage(node: string, role: StageLive['role'], row: LoopPreviewLite | null): StageLive {
  return { node, role, row, st: 'wait', session: null, from: 0, ms: 0, calls: new Set(), now: '', why: '' };
}


/**
 * @sps renderer.loopPassEvent
 * @what Take a session start of the running pass into the live stage list; a new pass begins a new list.
 * @params {{runId: string, sessionId: number, pass: number, phase?: string, node?: string, label?: string}} o - The event.
 * @sideEffects Mutates loopLive.
 * @returns {void}
 */
function loopPassEvent(o: { runId: string; sessionId: number; pass: number; phase?: string; node?: string; label?: string }): void {
  if (!loopLive || loopLive.runId !== o.runId || loopLive.pass !== o.pass) {
    const root = state.doc?.nodes.find((n) => n.name === o.node);
    if (!root) return;
    loopLive = { runId: o.runId, pass: o.pass, from: Date.now(), stages: loopStages(root) };
  }
  const { stages } = loopLive;
  for (const s of stages) if (s.st === 'run') stageEnd(s, 'ok');
  const last = stages[stages.length - 1];
  let stage: StageLive | undefined;
  if (o.phase === 'plan') stage = stages[0];
  else if (o.phase === 'synthesize') {
    stage = last;
    for (const s of stages) if (s !== last && s.st === 'wait') { s.st = 'skip'; s.why = s.why || 'not needed in this pass'; }
  } else {
    stage = stages.find((s, i) => i > 0 && s.role === 'agent' && s.node === o.node);
    if (!stage && o.node) {
      // The tree changed between two passes: show the new agent where it runs.
      stage = newStage(o.node, 'agent', null);
      const at = stages.findIndex((s) => s.role !== 'agent');
      stages.splice(at < 0 ? stages.length : at, 0, stage);
    }
  }
  if (!stage) return;
  stage.st = 'run';
  stage.session = o.sessionId;
  stage.from = Date.now();
  stage.now = o.label ?? '';
}


/**
 * @sps renderer.stageEnd
 * @what Close a running stage with its result and time.
 * @params {StageLive} s - The stage.
 * @params {'ok' | 'bad' | 'skip'} st - The result.
 * @params {string} [why] - What went wrong.
 * @sideEffects Mutates the stage.
 * @returns {void}
 */
function stageEnd(s: StageLive, st: 'ok' | 'bad' | 'skip', why = ''): void {
  if (s.st === 'run') s.ms += Date.now() - s.from;
  s.st = st;
  s.now = '';
  if (why) s.why = why;
}


/**
 * @sps renderer.loopSessionEnd
 * @what Take the end of a session into the live stage list.
 * @params {number} id - Session id.
 * @params {number | null} code - Exit code (null = stopped).
 * @params {boolean} [timedOut] - True when the time limit ended it.
 * @sideEffects Mutates loopLive; re-renders the list when the session belongs to it.
 * @returns {void}
 */
function loopSessionEnd(id: number, code: number | null, timedOut = false): void {
  const s = loopLive?.stages.find((x) => x.session === id && x.st === 'run');
  if (!s) return;
  stageEnd(s, code === 0 && !timedOut ? 'ok' : 'bad', timedOut ? 'stopped by the time limit' : code === null ? 'stopped' : code === 0 ? '' : s.why || `ended with an error (code ${code})`);
  renderLoopStages();
}


/**
 * @sps renderer.loopNoteEvent
 * @what Take a loop note into the live stage list: tool calls, why an agent failed, skipped agents, and checks.
 * @params {RelayNoteLite} [m] - The structured note.
 * @sideEffects Mutates loopLive; re-renders the stage list.
 * @returns {void}
 */
function loopNoteEvent(m?: RelayNoteLite): void {
  if (!loopLive || !m) return;
  const { stages } = loopLive;
  if (m.kind === 'tool') {
    const s = stages.find((x) => x.session === m.session);
    if (!s) return;
    s.calls.add(m.callId ?? String(s.calls.size));
    if (s.st === 'run') s.now = [m.tool, m.detail].filter(Boolean).join(' ');
  } else if (m.kind === 'work') {
    // The session's end follows at once and draws the row.
    const s = stages.find((x) => x.session === m.session);
    if (s && m.outcome === 'failed' && m.detail) s.why = m.detail;
    return;
  } else if (m.kind === 'skip') {
    const s = stages.find((x) => x.node === m.node && x.st === 'wait');
    if (s) { s.st = 'skip'; s.why = 'paused'; }
  } else if (m.kind === 'result' && m.outcome !== 'ok') {
    const s = stages.find((x) => x.node === m.node && x.st === 'wait');
    if (s) { s.st = 'bad'; s.why = m.detail ?? 'not started'; }
  } else if (m.kind === 'gate') {
    const s = stages.find((x) => x.role === 'checks');
    if (!s) return;
    if (!m.outcome) {
      if (s.st !== 'run') { s.from = Date.now(); s.st = s.st === 'bad' ? 'bad' : 'run'; }
      s.now = m.detail ?? '';
    } else if (m.outcome === 'pass') stageEnd(s, s.why && s.st === 'bad' ? 'bad' : 'ok');
    else if (m.outcome === 'skipped') { if (s.st === 'wait') stageEnd(s, 'skip', `${m.detail}: nothing to check yet`); }
    else stageEnd(s, 'bad', `${m.detail} → ${m.outcome}`);
  } else return;
  renderLoopStages();
}


/**
 * @sps renderer.stageRow
 * @what Build the row of one stage: number or state, name, runtime and access, or the time it took.
 * @params {StageLive} s - The stage.
 * @params {number} index - Its place, from 0.
 * @params {boolean} live - True while the pass runs.
 * @sideEffects Creates detached DOM elements; a click selects the agent in the tree.
 * @returns {HTMLElement} The row.
 */
function stageRow(s: StageLive, index: number, live: boolean): HTMLElement {
  const el = mkEl('div', 'stage is-' + s.st);
  const dot = mkEl('span', 'stage-dot');
  if (s.st === 'run') dot.appendChild(icon('loop'));
  else if (s.st === 'ok') dot.appendChild(icon('check'));
  else if (s.st === 'bad') dot.appendChild(icon('x'));
  else if (s.st === 'skip') dot.appendChild(icon('minus'));
  else dot.textContent = String(index + 1);
  const step = s.row?.step;
  const verb = s.role === 'wrap' ? ' wraps up' : step === 'lead' ? ' plans' : step === 'review' ? ' reviews' : step === 'negotiate' ? ' negotiates' : '';
  const name = mkEl('span', 'stage-name', s.node);
  if (verb) name.appendChild(mkEl('span', 'muted', verb));
  const right = mkEl('span', 'stage-time');
  if (s.st === 'run') { right.dataset.from = String(s.from - s.ms); right.textContent = spanText(Date.now() - s.from + s.ms); }
  else if (live && s.st !== 'wait') right.textContent = s.st === 'skip' ? 'skipped' : (s.calls.size ? plural(s.calls.size, 'step') + ' · ' : '') + spanText(s.ms);
  else if (s.row) {
    const web = loopWeb(s.row.runtime, s.row.access) === 'yes' ? ', can look things up on the web' : '';
    const can = s.row.textOnly ? ['warn', 'text only: this runtime has no tools in loops'] : s.row.access === 'write' ? ['tool', 'edits files and runs commands' + web] : s.row.access === 'read' ? ['eye', 'reads files' + web] : ['text', 'text only'];
    right.append(icon(can[0], 'small'), ' ' + s.row.runtime);
    right.title = `${s.row.runtime}: ${can[1]}`;
  }
  el.append(dot, name, right);
  if (s.role === 'checks' && s.st === 'wait') el.appendChild(mkEl('span', 'stage-sub', (state.treeInfo?.gates ?? []).join(', ')));
  if (s.st === 'run' && s.now) el.appendChild(mkEl('span', 'stage-now', s.now));
  if (s.why && (s.st === 'bad' || s.st === 'skip')) el.appendChild(mkEl('span', 'stage-sub' + (s.st === 'bad' ? ' loop-warn' : ''), s.why));
  if (s.role !== 'checks') {
    el.title = right.title || 'Show this agent in the tree';
    el.addEventListener('click', () => selectNode(s.node, true));
  }
  return el;
}


/**
 * @sps renderer.renderLoopStages
 * @what Show the stages: live while a pass runs, else what one pass of the next loop will run, who does it, on which
 *       runtime and with which access, followed by what the owner should know about the traffic and the commands.
 * @params none
 * @sideEffects Mutates the DOM (#loop-preview).
 * @returns {void}
 */
function renderLoopStages(): void {
  const box = $('loop-preview');
  const run = state.loopRun;
  const live = loopMode() === 'busy' && loopLive !== null && (state.loopStarting || loopLive.runId === run?.id);
  const root = loopMode() === 'again' ? state.doc?.nodes.find((n) => n.name === run?.node) : loopRoot();
  const stages = live ? loopLive!.stages : root ? loopStages(root) : [];
  box.textContent = '';
  if (!stages.length) return;
  const agents = stages.filter((s) => s.role === 'agent');
  if (!live) box.appendChild(mkEl('h2', '', 'Each pass: ' + plural(agents.length, 'agent') + (stages.some((s) => s.role === 'checks') ? ', then the checks' : '')));
  const list = mkEl('div', 'stages');
  stages.forEach((s, i) => list.appendChild(stageRow(s, i, live)));
  box.appendChild(list);
  if (live) return;
  // Who sends what where, before anything starts.
  const local = [...new Set(agents.filter((s) => s.row?.access === 'write' && loopDriver(s.row.runtime) === 'api').map((s) => s.row!.runtime))];
  const cli = agents.some((s) => state.effective.some((e) => e.id === s.row?.runtime && !e.api));
  if (cli) box.appendChild(mkEl('p', 'muted', 'CLI agents send their traffic to their provider themselves; Nexus does not filter it.'));
  if (local.length) box.appendChild(mkEl('p', 'muted', `${local.join(', ')} works with tools Nexus runs: file edits stay inside the project, but npm and node commands are not sandboxed.`));
  if (agents.some((s) => s.row && s.row.access !== 'off' && loopDriver(s.row.runtime) === 'strata')) {
    box.appendChild(mkEl('p', 'muted', 'Strata works with its own tools. Nexus refuses steps that reach outside the project, but commands are not sandboxed, and what Strata looks up on the web is not filtered by Nexus.'));
  }
}


/**
 * @sps renderer.loopWeb
 * @what Tell whether an agent on this runtime could look things up on the web in a loop.
 * @params {string} id - Runtime id.
 * @params {'off' | 'read' | 'write'} access - What the agent may do.
 * @sideEffects none
 * @returns {'yes' | 'maybe' | 'no'} 'maybe' when it depends on the runtime's own settings.
 */
function loopWeb(id: string, access: 'off' | 'read' | 'write'): 'yes' | 'maybe' | 'no' {
  const e = state.effective.find((x) => x.id === id);
  return e ? coreLoopTools.webAccess(e, access) : 'no';
}


/**
 * @sps renderer.webLacking
 * @what Name the agents of this tree that should look things up on the web but could not in the next loop.
 * @params {NexusNodeLite} root - The loop node.
 * @sideEffects none
 * @returns {string[]} Their names.
 */
function webLacking(root: NexusNodeLite): string[] {
  const rows = loopPreviewRows(root);
  return (state.treeInfo?.web ?? []).filter((name) => {
    const r = rows.find((x) => x.node === name);
    return !!r && loopWeb(r.runtime, r.access) === 'no';
  });
}


/**
 * @sps renderer.runWebOn
 * @what Give the agents that need the web a runtime of their own that has it, turn on own runtimes and the tools it needs,
 *       and save the tree, because a loop reads the saved file.
 * @params {string[]} names - The agents.
 * @params {string} runtime - The runtime.
 * @sideEffects Mutates the tree; persists the loop setup and the tree file; re-renders.
 * @returns {Promise<void>} Resolves when all is stored.
 */
async function runWebOn(names: string[], runtime: string): Promise<void> {
  for (const n of state.doc?.nodes ?? []) if (names.includes(n.name)) n.runtime = runtime;
  state.treeDirty = true;
  const tools = state.loopSetup.tools;
  await saveLoopSetup({ ownRuntimes: true, tools: tools !== 'off' && loopWeb(runtime, tools) === 'yes' ? tools : 'write' });
  await saveTreeNow();
  renderAll();
}


/**
 * @sps renderer.webTip
 * @what Say why agents that should look things up on the web could not in the next loop, with the button that changes it: more
 *       rights when their runtime has the web, else a runtime that has it, first the one on this computer.
 * @params {NexusNodeLite} root - The loop node.
 * @params {string[]} names - The agents (webLacking).
 * @sideEffects Creates detached DOM elements.
 * @returns {LoopTip | null} The tip; null when the tip about the tree's own settings already covers it.
 */
function webTip(root: NexusNodeLite, names: string[]): LoopTip | null {
  const who = `${names.join(' and ')} should look things up on the web`;
  const them = names.length === 1 ? 'it' : 'them';
  const rows = loopPreviewRows(root).filter((r) => names.includes(r.node));
  if (state.loopSetup.tools === 'off' && rows.every((r) => loopWeb(r.runtime, 'write') !== 'no')) {
    if (state.treeInfo?.loop && state.treeInfo.loop.tools !== 'off') return null;
    return { tone: 'warn', text: who + ', but “Text only” gives no agent any tools.', actions: [mkBtn('Use “Edit + run”', { icon: 'check', click: () => { void saveLoopSetup({ tools: 'write' }); } })] };
  }
  const ready = state.effective.filter((e) => !e.hidden && runtimeUsable(e.id) && coreLoopTools.webAccess(e, 'write') === 'yes');
  const best = ready.find((e) => e.agentTools) ?? ready[0];
  const off = state.effective.some((e) => e.agentTools && !e.agentTools.includes('search'));
  return {
    tone: 'warn',
    text: `${who}, and could not in this loop. ${off ? 'Web search is switched off in Strata (Settings, Tools). ' : best ? '' : 'The Strata app or Claude Code can do that. '}Without it they use what is in the project and say what is missing.`,
    actions: best && rows.some((r) => r.runtime !== best.id) ? [mkBtn(`Run ${them} on ${best.id === 'claude' ? 'Claude Code' : best.id}`, { icon: 'globe', title: 'Sets the runtime of these agents in the tree, saves the tree, and turns on “Each agent on its own runtime”', click: () => { void runWebOn(names, best.id); } })] : [],
  };
}


/**
 * @sps renderer.loopTips
 * @what Collect what the owner should solve or know before pressing Run, each with the button that does it.
 * @params {NexusNodeLite} root - The loop node.
 * @sideEffects Creates detached DOM elements.
 * @returns {LoopTip[]} The tips, most pressing first.
 */
function loopTips(root: NexusNodeLite): LoopTip[] {
  const tips: LoopTip[] = [];
  const info = state.treeInfo;
  const setup = state.loopSetup;
  // @sps renderer.loopTips.again
  // @what Build the "Check again" and "Settings" buttons of a runtime problem.
  // @params none
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement[]} The buttons.
  const again = (): HTMLElement[] => [
    mkBtn('Check again', { icon: 'refresh', click: () => { void checkRuntimes(); } }),
    mkBtn('Settings', { click: () => setTab('settings') }),
  ];
  if (!state.workspace) tips.push({ tone: 'warn', text: 'Open the project folder the agents should work in.', actions: [mkBtn('Open folder', { icon: 'folder', click: () => { void openWorkspaceClicked(); } })] });
  if (state.treeDirty && state.treeFile) tips.push({ tone: 'warn', text: 'The tree has unsaved changes. A loop reads the saved file.', actions: [mkBtn('Save tree', { icon: 'save', click: () => { void saveTreeNow(); } })] });
  if (state.paused.has(root.name)) tips.push({ tone: 'warn', text: `${root.name} is paused.`, actions: [mkBtn('Resume it', { icon: 'play', click: () => toggleNodePaused(root.name) })] });
  if (Object.keys(state.runtimes).length) {
    const problems = loopProblems(root);
    for (const p of problems) tips.push({ tone: 'err', text: p[0].toUpperCase() + p.slice(1) + '.', actions: again() });
    const fallback = problems.length ? '' : defaultRuntimeProblem();
    if (fallback) tips.push({ tone: 'warn', text: fallback, actions: again() });
  }
  if (info?.loop && (info.loop.tools !== setup.tools || (info.loop.pause && !setup.pause))) {
    const words = `This tree is made for “${{ off: 'Text only', read: 'Read files', write: 'Edit + run' }[info.loop.tools]}”${info.loop.pause ? ' and may pause between passes: when it needs you, or when nothing is left to do' : ''}.`;
    tips.push({ tone: 'info', text: words + (info.loop.tools === 'write' ? ' Its agents save their work as files.' : ''), actions: [mkBtn('Use these settings', { icon: 'check', click: () => { void saveLoopSetup({ ...info.loop! }); } })] });
  }
  const web = webLacking(root);
  const noWeb = web.length ? webTip(root, web) : null;
  if (noWeb) tips.push(noWeb);
  const maybe = loopPreviewRows(root).some((r) => info?.web.includes(r.node) && loopWeb(r.runtime, r.access) === 'maybe');
  if (!web.length && maybe) {
    tips.push({ tone: 'info', text: 'Codex looks things up on the web only when its own settings allow it.', actions: [] });
  }
  // What the owner would have to do without web access is no news when the agents have it.
  const hasWeb = !!info?.web.length && !web.length && !maybe;
  if (info?.owner && !(hasWeb && /^without web access\b/i.test(info.owner))) tips.push({ tone: 'info', text: 'Your part: ' + info.owner + (/[.!?]$/.test(info.owner) ? '' : '.'), actions: [] });
  return tips;
}


/**
 * @sps renderer.resultFolder
 * @what Read the folder a tree writes its result to from the tree's own description.
 * @params none
 * @sideEffects none
 * @returns {string} The folder with its slash, or '' when the tree names none.
 */
function resultFolder(): string {
  return /^[\w.-]+\//.exec(state.treeInfo?.files ?? '')?.[0] ?? '';
}


/**
 * @sps renderer.openResults
 * @what Open the folder with the loop's results in the file manager.
 * @params none
 * @sideEffects Opens a window outside the app; shows a toast when the folder is not there.
 * @returns {void}
 */
function openResults(): void {
  const dir = resultFolder();
  if (!state.workspace || !dir) return;
  void window.nexus.filesOpen(joinPathLite(state.workspace, dir), state.workspace)
    .then((r) => { if (!r.ok) toast(r.error === 'file not found' ? `There is no ${dir} folder yet.` : r.error ?? 'could not open the folder', 'warn'); });
}


/**
 * @sps renderer.renderLoopAbout
 * @what Introduce the loaded tree: what it does, how many agents, where the result goes, and how it is checked.
 * @params {LoopMode} mode - What the tab shows.
 * @sideEffects Mutates the DOM (#loop-about).
 * @returns {void}
 */
function renderLoopAbout(mode: LoopMode): void {
  const box = $('loop-about');
  box.textContent = '';
  box.className = '';
  if (mode !== 'new') return;
  box.className = 'card';
  const info = state.treeInfo;
  const head = mkEl('div', 'loop-title');
  head.append(icon('loop'), mkEl('h3', '', treeTitle()), mkBtn('Change', { cls: 'link', title: 'Choose another agent tree', click: () => openOverlay('trees') }));
  box.append(head, mkEl('p', 'muted', info?.about || 'Runs the agents of this tree one after another, again and again, each pass building on the last.'));
  const facts = mkEl('div', 'loop-facts');
  facts.appendChild(mkEl('span', 'chip', plural(state.doc?.nodes.length ?? 0, 'agent')));
  if (info?.files) { const c = mkEl('span', 'chip', 'result: ' + (resultFolder() || 'in your project')); c.title = info.files; facts.appendChild(c); }
  if (info?.gates.length) { const c = mkEl('span', 'chip', 'checked by a command'); c.title = info.gates.join('\n'); facts.appendChild(c); }
  if (info?.web.length) { const c = mkEl('span', 'chip', 'uses the web'); c.title = info.web.join(', '); facts.appendChild(c); }
  box.appendChild(facts);
}


/**
 * @sps renderer.renderRunCard
 * @what Show the run: its progress and clock while it works; afterwards how it ended, what it asks, where things stand, and
 *       a field for the owner's note. Rebuilt only when the run changed, so that a half-written note stays.
 * @params {LoopMode} mode - What the tab shows.
 * @sideEffects Mutates the DOM (#loop-run-card).
 * @returns {void}
 */
function renderRunCard(mode: LoopMode): void {
  const box = $('loop-run-card');
  const run = state.loopRun;
  const done = mode === 'new' && !!run && run.status === 'complete' && !state.loopNew && loopFits(run);
  const key = JSON.stringify([mode, done, state.loopStarting, run?.id, run?.status, run?.passCount, run?.maxPasses, mode === 'busy' ? loopLive?.pass : 0, !!state.workspace]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.textContent = '';
  if (mode === 'new' && !done) {
    if (run && loopFits(run)) box.appendChild(mkBtn('Back to the last loop', { icon: 'history', cls: 'link', click: () => { state.loopNew = false; renderLoop(); } }));
    return;
  }
  const card = mkEl('div', 'run-card' + (mode === 'busy' ? ' live' : run?.status === 'waiting' ? ' ask' : ''));
  const head = mkEl('div', 'run-head');
  box.appendChild(card);
  card.appendChild(head);
  if (mode === 'busy') {
    const starting = state.loopStarting || !run;
    const pass = loopLive?.pass ?? (run ? run.passCount + 1 : 1);
    const clock = mkEl('span', 'stage-time');
    clock.dataset.from = String(loopLive?.from ?? Date.now());
    head.append(mkEl('span', 'dot running'), mkEl('b', '', starting ? 'Starting…' : `Pass ${pass} of ${run!.maxPasses}`), clock);
    if (starting) return;
    if (run!.maxPasses > 1 && run!.maxPasses <= 24) {
      const steps = mkEl('div', 'steps');
      for (let i = 1; i <= run!.maxPasses; i++) steps.appendChild(mkEl('i', i < pass ? 'is-done' : i === pass ? 'is-now' : ''));
      card.appendChild(steps);
    }
    card.appendChild(mkEl('div', 'run-goal', run!.objective));
    return;
  }
  const [word, tone] = LOOP_STATUS_TEXT[run!.status] ?? [run!.status, 'mute'];
  head.append(mkEl('b', '', plural(run!.passCount, 'pass', 'passes') + ' done'), mkPill(word, tone));
  card.appendChild(mkEl('div', 'run-goal', run!.objective));
  if (run!.status === 'complete' && run!.completionEvidence) card.appendChild(mkEl('div', 'muted', 'Checked by you: ' + run!.completionEvidence));
  if (run!.ask) card.appendChild(richText('note run-ask', run!.ask));
  const stands = run!.state?.text.trim();
  if (stands) {
    const d = mkEl('details', 'relay-details') as HTMLDetailsElement;
    d.open = !run!.ask && stands.length < 600;
    d.append(mkEl('summary', '', 'Where it stands'), richText('relay-body', stands));
    card.appendChild(d);
  }
  const row = mkEl('div', 'run-actions');
  if (resultFolder() && state.workspace) row.appendChild(mkBtn('Open ' + resultFolder(), { icon: 'folder', click: openResults }));
  row.appendChild(mkBtn('New loop', { icon: 'plus', click: () => { state.loopNew = true; renderLoop(); $('loop-objective').focus(); } }));
  if (mode === 'again') {
    const note = mkEl('textarea', '') as HTMLTextAreaElement;
    note.id = 'loop-note';
    note.rows = 3;
    note.value = loopNote;
    note.addEventListener('input', () => { loopNote = note.value; });
    note.placeholder = run!.status === 'waiting' ? 'Your answer. Every agent reads it first.' : 'Anything the next pass should do differently? (optional)';
    card.appendChild(note);
  }
  card.appendChild(row);
}


/**
 * @sps renderer.renderLoopLog
 * @what Show what every finished pass did, newest first: each session's result, its tool calls, and its summary; below it
 *       the project's earlier loops.
 * @params none
 * @sideEffects Mutates the DOM (#loop-log).
 * @returns {void}
 */
function renderLoopLog(): void {
  const box = $('loop-log');
  const run = state.loopRun;
  const others = state.loopRuns.filter((r) => r.id !== run?.id);
  const key = JSON.stringify([run?.id, run?.status, run?.passes.length, others.length, state.loopNew]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.textContent = '';
  if (run && run.passes.length && !state.loopNew) {
    box.appendChild(mkEl('h2', '', 'What each pass did'));
    const last = run.state?.log.length ? run.state.log[run.state.log.length - 1] : null;
    if (run.state && run.state.version > 0) {
      const line = mkEl('div', 'muted', `project state v${run.state.version}` + (last ? ` · last wrap-up: ${last.accepted.length} accepted, ${last.modified.length} changed, ${last.rejected.length} rejected` : ''));
      line.title = 'The wrap-up of every pass decides which proposals of the agents go into the project state';
      box.appendChild(line);
    }
    run.passes.slice(-8).reverse().forEach((p, i) => box.appendChild(passEntry(p, i === 0 && run.status !== 'running')));
  }
  if (others.length) {
    const d = mkEl('details', 'group') as HTMLDetailsElement;
    d.appendChild(mkEl('summary', '', 'Earlier loops'));
    const list = mkEl('div', 'insp-list');
    for (const r of others.slice(0, 12)) {
      const [word, tone] = LOOP_STATUS_TEXT[r.status] ?? [r.status, 'mute'];
      const b = mkEl('div', 'insp-link');
      const name = mkEl('span', 'insp-link-name', r.objective.length > 90 ? r.objective.slice(0, 90) + '…' : r.objective);
      b.title = `${r.objective}\n${new Date(r.createdAt).toLocaleString()} · ${r.node}${r.treeFile ? ' · ' + r.treeFile : ''}`;
      b.append(name, mkPill(word, tone));
      b.addEventListener('click', () => { if (state.loopRun?.status === 'running') return; state.loopRun = r; state.loopNew = false; loopNote = ''; renderLoop(); });
      list.appendChild(b);
    }
    d.appendChild(list);
    d.style.marginTop = '10px';
    box.appendChild(d);
  }
}


/**
 * @sps renderer.outcomeWord
 * @what Word how a pass or a session ended the way the rest of the window does.
 * @params {string} outcome - The recorded outcome.
 * @sideEffects none
 * @returns {string} The word.
 */
function outcomeWord(outcome: string): string {
  return ({ killed: 'stopped', timeout: 'time limit' } as Record<string, string>)[outcome] ?? outcome;
}


/**
 * @sps renderer.passEntry
 * @what Build the record of one finished pass.
 * @params {LoopRunLite['passes'][number]} p - The pass.
 * @params {boolean} open - True to show its sessions at once.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLElement} The entry.
 */
function passEntry(p: LoopRunLite['passes'][number], open: boolean): HTMLElement {
  const d = mkEl('details', 'loop-pass') as HTMLDetailsElement;
  d.open = open;
  const head = mkEl('summary', '');
  const calls = (p.roleRecords ?? []).reduce((n, r) => n + (r.tools?.calls ?? 0), 0);
  const failed = (p.roleRecords ?? []).filter((r) => ['failed', 'timeout'].includes(r.outcome)).length;
  head.append(mkEl('b', '', 'Pass ' + p.pass), mkEl('span', 'muted', (calls ? plural(calls, 'tool call') + ' · ' : '') + (p.endedMs !== null ? spanText(p.endedMs - p.startedMs) : '')),
    p.outcome === 'ok' && failed ? mkPill(plural(failed, 'agent') + ' failed', 'warn')
      : mkPill(outcomeWord(p.outcome), p.outcome === 'ok' ? 'ok' : ['skipped', 'killed'].includes(p.outcome) ? 'mute' : 'err'));
  const body = mkEl('div', 'loop-pass-body');
  if (p.reflection?.issues.length) body.appendChild(mkEl('div', 'loop-warn', p.reflection.issues.join('; ')));
  for (const r of p.roleRecords ?? []) {
    const role = mkEl('div', 'loop-role');
    const line = mkEl('div', 'loop-role-head');
    const verb = r.phase === 'plan' ? ' planned' : r.phase === 'synthesize' ? ' wrapped up' : r.kind === 'review' ? ' reviewed' : '';
    line.append(mkEl('b', '', r.node + verb));
    if (r.tools) line.appendChild(mkEl('span', 'muted', toolCountText(r.tools)));
    const bad = r.outcome !== 'ok' || r.status === 'failure';
    line.appendChild(mkPill(r.outcome !== 'ok' ? outcomeWord(r.outcome) : r.status && r.status !== 'success' ? r.status : 'ok', ['skipped', 'killed'].includes(r.outcome) ? 'mute' : bad ? 'err' : r.status === 'incomplete' ? 'warn' : 'ok'));
    role.appendChild(line);
    if (r.problem) role.appendChild(mkEl('div', 'loop-warn', r.problem));
    if (r.summary) role.appendChild(mkEl('div', 'loop-summary', r.summary.length > 420 ? r.summary.slice(0, 420) + '…' : r.summary));
    body.appendChild(role);
  }
  d.append(head, body);
  return d;
}


/**
 * @sps renderer.toolCountText
 * @what Word a session's tool-call counts ("5 tool calls, 1 failed, 2 refused").
 * @params {{calls: number, failed: number, denied: number}} t - The counts.
 * @sideEffects none
 * @returns {string} The text.
 */
function toolCountText(t: { calls: number; failed: number; denied: number }): string {
  return plural(t.calls, 'tool call') + (t.failed ? `, ${t.failed} failed` : '') + (t.denied ? `, ${t.denied} refused` : '');
}


/**
 * @sps renderer.renderLoopNodes
 * @what Fill the "Run" list: the whole tree, or only one agent and the ones below it.
 * @params {NexusNodeLite | undefined} root - The current choice.
 * @sideEffects Mutates the DOM (#loop-node, #loop-start-row).
 * @returns {void}
 */
function renderLoopNodes(root: NexusNodeLite | undefined): void {
  const sel = $('loop-node') as HTMLSelectElement;
  const nodes = state.doc?.nodes ?? [];
  const key = nodes.map((n) => `${n.name}<${n.parent ?? ''}`).join('|');
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.textContent = '';
    const top = nodes.find((n) => !n.parent) ?? nodes[0];
    for (const n of nodes) {
      const o = document.createElement('option');
      o.value = n.name;
      o.textContent = n === top ? `the whole tree (${n.name})` : nodes.some((c) => c.parent === n.name) ? `${n.name} and the agents below it` : `only ${n.name}`;
      sel.appendChild(o);
    }
  }
  if (root) sel.value = root.name;
  $('loop-start-row').classList.toggle('hidden', nodes.length < 2);
}


/**
 * @sps renderer.renderLoop
 * @params none
 * @what Render the LOOP tab: a loop at work with its live stages; one that ended or waits, with its question and a note
 *       for the next pass; or the setup of a new one with what still has to be solved. While a loop runs its setup is
 *       out of sight, because a run keeps what it started with.
 * @sideEffects Mutates the DOM (LOOP tab, #loop-dot).
 * @returns {void}
 */
function renderLoop(): void {
  const run = state.loopRun;
  const mode = loopMode();
  const busy = mode === 'busy';
  const setup = state.loopSetup;
  const root = mode === 'again' ? state.doc?.nodes.find((n) => n.name === run?.node) : loopRoot();
  if (!busy) loopLive = null;
  for (const r of Array.from(document.querySelectorAll('input[name="loop-tools"]')) as HTMLInputElement[]) r.checked = r.value === setup.tools;
  ($('loop-own') as HTMLInputElement).checked = setup.ownRuntimes;
  ($('loop-pause') as HTMLInputElement).checked = setup.pause;
  $('loop-tools-note').textContent = LOOP_TOOLS_TEXT[setup.tools];
  renderLoopNodes(root);
  renderLoopCount(root);
  const goal = $('loop-objective') as HTMLTextAreaElement;
  goal.placeholder = state.treeInfo?.example ? 'For example: ' + state.treeInfo.example : 'What should be there at the end?';
  $('loop-example').classList.toggle('hidden', !state.treeInfo?.example || !!goal.value.trim());
  $('loop-setup').classList.toggle('hidden', busy);
  ($('loop-setup').firstElementChild as HTMLElement).classList.toggle('hidden', mode !== 'new');
  $('loop-start-row').classList.toggle('hidden', mode !== 'new' || (state.doc?.nodes.length ?? 0) < 2);
  renderLoopAbout(mode);
  renderRunCard(mode);
  const tips = $('loop-tips');
  tips.textContent = '';
  if (!busy && root) {
    for (const t of loopTips(root)) {
      const n = mkEl('div', 'note' + (t.tone === 'warn' ? '' : ' note-' + t.tone));
      const body = mkEl('div', 'note-body', t.text);
      if (t.actions.length) { const row = mkEl('div', 'note-actions'); row.append(...t.actions); body.appendChild(row); }
      n.append(icon(t.tone === 'info' ? 'info' : 'warn'), body);
      tips.appendChild(n);
    }
  }
  const runBtn = $('loop-run') as HTMLButtonElement;
  runBtn.classList.toggle('hidden', busy);
  runBtn.disabled = busy;
  $('loop-passes-word').textContent = mode === 'again' ? 'More passes' : 'Passes';
  runBtn.lastElementChild!.textContent = mode === 'again' ? (run!.status === 'waiting' ? 'Answer and continue' : 'Continue') : 'Run loop';
  const stopBtn = $('loop-stop') as HTMLButtonElement;
  stopBtn.classList.toggle('hidden', !busy);
  stopBtn.classList.toggle('grow', busy);
  stopBtn.disabled = run?.status !== 'running' || state.loopStarting;
  $('loop-finish').classList.toggle('hidden', mode !== 'again');
  ($('loop-complete') as HTMLButtonElement).disabled = !run || run.status === 'complete';
  const status = $('loop-status');
  status.textContent = state.loopStarting ? 'starting…' : !run ? 'no loop running'
    : `loop ${run.node}: ${(LOOP_STATUS_TEXT[run.status] ?? [run.status])[0]} · pass ${run.passCount}/${run.maxPasses}`;
  status.classList.toggle('hidden', !!run || state.loopStarting);
  const dot = $('loop-dot');
  dot.className = 'tab-dot' + (busy ? ' st-running' : run?.status === 'waiting' ? ' st-waiting' : ' hidden');
  renderLoopStages();
  renderLoopLog();
}


/**
 * @sps renderer.renderLoopCount
 * @what Say how many agent sessions the chosen number of passes means.
 * @params {NexusNodeLite | undefined} [root] - The loop node.
 * @sideEffects Mutates the DOM (#loop-count).
 * @returns {void}
 */
function renderLoopCount(root = loopRoot()): void {
  const per = root ? loopStages(root).filter((s) => s.role !== 'checks').length : 0;
  const passes = Math.max(1, Math.trunc(Number(($('loop-passes') as HTMLInputElement).value)) || 1);
  $('loop-count').textContent = per ? `= ${plural(per * passes, 'session')}` : '';
}


/**
 * @sps renderer.loopTick
 * @what Move the clocks of the running pass on.
 * @params none
 * @sideEffects Mutates the DOM (time texts of the LOOP tab).
 * @returns {void}
 */
function loopTick(): void {
  if (!loopLive) return;
  for (const el of Array.from(document.querySelectorAll('#panel-loop [data-from]')) as HTMLElement[]) el.textContent = spanText(Date.now() - Number(el.dataset.from));
}


/**
 * @sps renderer.loopStartClicked
 * @params none
 * @what Start a loop, or continue the last one with the owner's note: the press is the explicit authorization for the
 *       loop's traffic and for the tool use the stage list shows. Refuses a paused agent, a missing folder or goal, unsaved
 *       tree edits (main reads the saved tree each pass), and any agent whose runtime cannot run; runtimes are looked up
 *       once more before that refusal, since a local server may have started meanwhile. The passes are capped by the saved
 *       "Most passes per loop" setting (state.loopCap), with a note when the number had to be lowered.
 * @sideEffects Sets state.loopStarting until the start settles (double-click guard, see renderLoop); invokes the
 *       preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function loopStartClicked(): void {
  const mode = loopMode();
  if (mode === 'busy') return;
  const earlier = mode === 'again' ? state.loopRun! : null;
  const node = earlier ? state.doc?.nodes.find((n) => n.name === earlier.node) : loopRoot();
  if (!node) return;
  // Paused gate (owner Q2): a paused node refuses loop dispatch. The gate
  // answer comes before the workspace hint — the gate is about the node.
  if (state.paused.has(node.name)) {
    tell(`${node.name} is paused — resume it before running a loop (paused gates new dispatches; running tasks finish).`, 'warn', { label: 'Resume it', run: () => toggleNodePaused(node.name) });
    return;
  }
  if (!state.workspace) { needFolder('the agents work in it'); return; }
  const objective = earlier ? earlier.objective : ($('loop-objective') as HTMLTextAreaElement).value.trim();
  if (!objective) {
    tell('a loop needs a goal: say what should be there at the end.');
    $('loop-objective').focus();
    return;
  }
  if (state.treeDirty && state.treeFile) {
    tell('save the tree first: a loop reads the saved tree at the start of every pass, so your unsaved changes would be ignored.', 'warn', { label: 'Save tree', run: () => { void saveTreeNow(); } });
    return;
  }
  const raw = Number(($('loop-passes') as HTMLInputElement).value);
  // Owner 2026-12-11: the ceiling is the saved setting (1 to 2,000,000,000,
  // default 20) — never a fixed 20 here. Main re-checks it.
  const cap = state.loopCap;
  const asked = Number.isFinite(raw) ? Math.max(Math.trunc(raw), 1) : 3;
  const maxPasses = Math.min(asked, cap);
  if (asked > cap) tell(`${asked} passes asked, but the most passes per loop is ${cap}, so ${cap} run. Raise it in Settings → Loops and sessions.`);
  const note = earlier ? loopNote.trim() : '';
  const opts = optsFor(node.name);
  const ws = state.workspace;
  clearToast('loop-ask');
  state.loopStarting = true;
  state.loopEarlyNotes = [];
  loopLive = null;
  renderLoop();
  const checked: Promise<string[]> = !loopProblems(node).length ? Promise.resolve([])
    : loadRuntimes().then(() => { renderAll(); return loopProblems(node); });
  void checked.then((problems) => {
    if (problems.length) throw new Error('loop not started. ' + problems.join('; '));
    return window.nexus.skillsContext([...state.enabledSkills]);
  }).then((context) => {
    // The pass is a runner-driven sequence: the node plans, its sub-agents do
    // their part, then the node wraps up. Owner 2026-12-09: every loop agent,
    // the loop node included, honours the same effective-runtime rule as the
    // dropdown, unless the owner chose "Each agent on its own runtime".
    const nodes = state.doc?.nodes ?? [];
    const runtime = loopRuntimeOf(node);
    return window.nexus.loopStart(ws, {
      project: projectKey() ?? 'default', objective, node: node.name,
      nodePrompt: node.prompt ?? '', runtime, maxPasses,
      roles: nodes.filter((n) => n.parent === node.name)
        .map((n) => ({ name: n.name, runtime: loopRuntimeOf(n), role: n.role, prompt: n.prompt, worktree: n.worktree })),
      // D13: the tree file lets main re-snapshot engine roles at each cycle
      // start (saved tree edits apply from the next cycle, never mid-cycle).
      treeFile: state.treeFile ?? undefined,
      tools: state.loopSetup.tools,
      ownRuntimes: state.loopSetup.ownRuntimes,
      pause: state.loopSetup.pause,
      permissions: Object.fromEntries(nodes.map((n) => [n.name, state.nodeOpts.get(n.name)?.permission ?? 'auto'])),
      continueId: earlier?.id,
      note: note || undefined,
    }, opts, context, trackerTags(), node.worktree, [...state.paused]).then(({ run, sessionId }) => {
      state.loopRun = run;
      state.loopNew = false;
      loopNote = '';
      const old = earlier && state.chats.some((c) => c.id === state.loopChatId) ? state.loopChatId : null;
      const chatId = old ?? addChat(node.name, runtime, sessionId);
      state.loopChatId = chatId;
      if (old !== null) { bindSession(state.chats.find((c) => c.id === old)!, sessionId); state.activeChat = old; }
      appendMessage(chatId, 'system', earlier
        ? `[improve-loop continued] ${plural(run.maxPasses - run.passCount, 'more pass', 'more passes')} on ${node.name}.${note ? ' Your note: ' + note : ''}`
        : `[improve-loop started] objective: ${objective} — max ${run.maxPasses} passes on ${node.name}. Each pass builds on the previous. Stop at any time; only you can mark the objective met.`);
      for (const n of state.loopEarlyNotes) if (n.runId === run.id) appendRelayNote(chatId, n.text, n.meta);
      setTab('loop');
      renderAll();
    });
  })
    .catch((e: Error) => tell(e.message, 'err'))
    .finally(() => { state.loopStarting = false; state.loopEarlyNotes = []; renderLoop(); });
}


/**
 * @sps renderer.loopStopClicked
 * @params none
 * @what Immediately stop the running loop (kills the current pass, blocks the rest).
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function loopStopClicked(): void {
  const run = state.loopRun;
  if (!run || run.status !== 'running') return;
  void window.nexus.loopStop(run.id).then((view) => {
    if (view) {
      state.loopRun = view;
      appendMessage(state.loopChatId ?? state.activeChat ?? -1, 'system', '[improve-loop stopped] no further passes will run.');
      renderAll();
    }
  }).catch((e: Error) => tell(`loop stop failed: ${e.message}`, 'err'));
}


/**
 * @sps renderer.loopCompleteClicked
 * @params none
 * @what Record the owner's explicit attestation that the objective is met —
 *       the only path to 'complete'.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function loopCompleteClicked(): void {
  const run = state.loopRun;
  if (!run || run.status === 'complete') return;
  const evidence = ($('loop-evidence') as HTMLInputElement).value.trim();
  void window.nexus.loopComplete(run.id, evidence || undefined).then((view) => {
    if (view) {
      state.loopRun = view;
      ($('loop-evidence') as HTMLInputElement).value = '';
      appendMessage(state.loopChatId ?? state.activeChat ?? -1, 'system',
        '[improve-loop] objective marked met by the owner' + (evidence ? ` (evidence: ${evidence})` : '') + '. Pass records stay available for reflection.');
      toast('Marked as met.', 'ok');
      renderAll();
    }
  }).catch((e: Error) => tell(`marking the loop met failed: ${e.message}`, 'err'));
}


/**
 * @sps renderer.refreshLoops
 * @params none
 * @what Load the open project's loops, so that the last one can go on and the earlier ones can be read again.
 * @sideEffects Mutates state.loopRun and state.loopRuns; invokes the preload bridge; re-renders the tab.
 * @returns {void}
 */
function refreshLoops(): void {
  const project = projectKey();
  if (!project) return;
  void window.nexus.loopList(project).then((runs) => {
    if (project !== projectKey()) return;
    state.loopRuns = runs;
    // A run of another project does not belong on this screen, unless it is still at work.
    if (state.loopRun && state.loopRun.status !== 'running' && state.loopRun.project !== project) state.loopRun = null;
    if (!state.loopRun && runs.length) state.loopRun = runs[0];
    renderLoop();
  });
}


/**
 * @sps renderer.loopStateEvent
 * @what Take the run's new state after a pass; say so when the loop ended or waits for the owner: in the Loop tab when it is open, else with a message that leads there.
 * @params {LoopRunLite} v - The run.
 * @sideEffects Mutates state.loopRun and state.loopRuns; re-renders; sets the passes that are left; may scroll the tab or show a toast.
 * @returns {void}
 */
function loopStateEvent(v: LoopRunLite): void {
  const ended = state.loopRun?.id === v.id && state.loopRun.status === 'running' && v.status !== 'running';
  state.loopRun = v;
  state.loopRuns = [v, ...state.loopRuns.filter((r) => r.id !== v.id)];
  renderAll();
  if (!ended || v.status === 'complete') return;
  const seen = state.tab === 'loop' && !state.overlayOpen;
  if (v.status === 'waiting') {
    // Continue goes on with the passes that are left.
    ($('loop-passes') as HTMLInputElement).value = String(Math.max(1, v.maxPasses - v.passCount));
    renderLoopCount();
    if (seen) $('loop-run-card').scrollIntoView({ block: 'nearest' });
    else toast('The loop is paused and waits for you.', 'warn', { label: 'Show', run: () => { closeOverlay(); setTab('loop'); $('loop-note')?.focus(); } }, 'loop-ask');
  } else if (v.status === 'cap-reached' && !seen) toast(`The loop is done: ${plural(v.passCount, 'pass', 'passes')}.`, 'ok', { label: 'Show', run: () => setTab('loop') });
  refreshGit();
}


/**
 * @sps renderer.wireLoop
 * @params none
 * @what Wire the LOOP tab and load its saved setup.
 * @sideEffects Registers DOM listeners and a one-second clock; invokes the preload bridge.
 * @returns {void}
 */
function wireLoop(): void {
  const passes = $('loop-passes') as HTMLInputElement;
  const goal = $('loop-objective') as HTMLTextAreaElement;
  // @sps renderer.wireLoop.step
  // @what Change the number of passes by one, within its limits.
  // @params {number} d - +1 or -1.
  // @sideEffects Mutates the DOM (#loop-passes, #loop-count).
  // @returns {void}
  const step = (d: number): void => {
    passes.value = String(Math.min(state.loopCap, Math.max(1, (Math.trunc(Number(passes.value)) || 1) + d)));
    renderLoopCount();
  };
  $('loop-less').addEventListener('click', () => step(-1));
  $('loop-more').addEventListener('click', () => step(1));
  passes.addEventListener('input', () => renderLoopCount());
  goal.addEventListener('input', () => $('loop-example').classList.toggle('hidden', !state.treeInfo?.example || !!goal.value.trim()));
  goal.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter' && e.ctrlKey) loopStartClicked(); });
  $('loop-example').addEventListener('click', () => { goal.value = state.treeInfo?.example ?? ''; $('loop-example').classList.add('hidden'); goal.focus(); });
  $('loop-tools').addEventListener('change', (e: Event) => { void saveLoopSetup({ tools: (e.target as HTMLInputElement).value as LoopSetupLite['tools'] }); });
  $('loop-own').addEventListener('change', () => { void saveLoopSetup({ ownRuntimes: ($('loop-own') as HTMLInputElement).checked }); });
  $('loop-pause').addEventListener('change', () => { void saveLoopSetup({ pause: ($('loop-pause') as HTMLInputElement).checked }); });
  $('loop-node').addEventListener('change', () => { state.loopNode = ($('loop-node') as HTMLSelectElement).value; selectNode(state.loopNode, true); });
  $('loop-run').addEventListener('click', loopStartClicked);
  $('loop-stop').addEventListener('click', loopStopClicked);
  $('loop-complete').addEventListener('click', loopCompleteClicked);
  window.setInterval(loopTick, 1000);
  void window.nexus.loopSetupGet().then((v) => { state.loopSetup = v; renderLoop(); });
  void window.nexus.loopCapGet().then((c) => { state.loopCap = c; syncLoopCapInput(); });
}
