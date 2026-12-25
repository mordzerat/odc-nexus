/**
 * @file renderer-inspector.ts — AGENT tab: who the selected agent is and what it is doing, its
 * settings (editable in place), the files it changed, and its test runs.
 */

/** Usual roles offered while typing; any single word works. */
const ROLES = ['orchestrator', 'planner', 'researcher', 'writer', 'implementer', 'reviewer'];

/** True when a re-render was skipped because the owner was typing in the tab; it follows when the field is left. */
let inspectorStale = false;

/** Changed files last read for the Files sub-tab. */
let filesView: { node: string; cwd: string; status: GitStatusLite } | null = null;

/** True while a test run is being queued or carried out (double-click guard; survives re-renders). */
let testsBusy = false;

/** A test run that waits for the owner's approval. */
let testsAsk: { node: string; cwd: string; project: string; buildId: string; stepId: string } | null = null;


/**
 * @sps renderer.joinPathLite
 * @what Join a repository root with a repository-relative path using the
 *       separator the root already uses (no path normalization).
 * @params {string} root - Repository (or worktree) directory.
 * @params {string} rel - Repository-relative path from porcelain status.
 * @sideEffects none
 * @returns {string} The joined path.
 */
function joinPathLite(root: string, rel: string): string {
  const sep = root.includes('\\') ? '\\' : '/';
  return root.endsWith(sep) || root.endsWith('/') ? root + rel : root + sep + rel;
}


/**
 * @sps renderer.statusPill
 * @what Build the coloured label of an agent's status.
 * @params {string} name - The agent.
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLElement} The label.
 */
function statusPill(name: string): HTMLElement {
  const status = shownStatus(name);
  const tone: Record<string, string> = { running: 'ok', open: 'info', completed: 'info', waiting: 'warn', paused: 'warn', blocked: 'err' };
  const pill = mkPill(statusWord(status), tone[status] ?? 'mute');
  const since = [...state.sessionNode].filter(([id, n]) => n === name && state.busy.has(id)).map(([id]) => state.busy.get(id)!);
  pill.title = since.length ? 'At work for ' + spanText(Date.now() - Math.min(...since))
    : status === 'open' ? 'Its session is open and waits for a message' : status === 'blocked' ? 'Its last session ended with an error' : '';
  return pill;
}


/**
 * @sps renderer.afterEdit
 * @params none
 * @what Mark the tree as changed and redraw everything a moment later, so that the click that ended an edit still meets its button.
 * @sideEffects Mutates state.treeDirty; schedules a re-render.
 * @returns {void}
 */
function afterEdit(): void {
  state.treeDirty = true;
  renderTreeStatus();
  window.setTimeout(renderAll, 200);
}


/**
 * @sps renderer.renameAgent
 * @what Give an agent another name and carry over everything that refers to it.
 * @params {NexusNodeLite} n - The agent.
 * @params {string} to - The new name.
 * @sideEffects Mutates the tree and the maps keyed by agent name.
 * @returns {string} '' when renamed, else why not.
 */
function renameAgent(n: NexusNodeLite, to: string): string {
  const from = n.name;
  if (!AGENT_NAME.test(to)) return 'A name is one word: a letter first, then letters, digits, - or _.';
  if (state.doc?.nodes.some((x) => x !== n && x.name === to)) return `There already is an agent called ${to}.`;
  if ([...state.sessionNode.values()].includes(from) || loopMode() === 'busy') return `${from} is in use. Rename it when its session or the loop has ended.`;
  n.name = to;
  for (const x of state.doc?.nodes ?? []) {
    if (x.parent === from) x.parent = to;
    if (x.negotiate === from) x.negotiate = to;
  }
  for (const c of state.chats) if (c.node === from) c.node = to;
  for (const set of [state.paused, state.collapsed]) if (set.delete(from)) set.add(to);
  // @sps renderer.renameAgent.moveKey
  // @what Move an entry of a map from the old name to the new one.
  // @params {Map<string, T>} map - The map.
  // @sideEffects Mutates the map.
  // @returns {void}
  const moveKey = <T>(map: Map<string, T>): void => { const v = map.get(from); if (v !== undefined) { map.delete(from); map.set(to, v); } };
  moveKey(state.nodeOpts);
  moveKey(state.worktreeCounts);
  state.statuses[to] = state.statuses[from] ?? { status: 'idle', activity: 0 };
  delete state.statuses[from];
  if (state.testsOutput[from] !== undefined) { state.testsOutput[to] = state.testsOutput[from]; delete state.testsOutput[from]; }
  if (state.pendingSwaps[from]) { state.pendingSwaps[to] = state.pendingSwaps[from]; delete state.pendingSwaps[from]; }
  if (state.loopNode === from) state.loopNode = to;
  if (state.selected === from) state.selected = to;
  return '';
}


/**
 * @sps renderer.removeAgent
 * @what Take an agent and everything below it out of the tree. The message offers to undo it.
 * @params {NexusNodeLite} n - The agent.
 * @sideEffects Closes waiting sessions of the removed agents; mutates the tree and state; re-renders; shows a toast.
 * @returns {void}
 */
function removeAgent(n: NexusNodeLite): void {
  const doc = state.doc;
  if (!doc) return;
  const gone = subtreeOf(n.name);
  if (gone.size === doc.nodes.length) { toast('A tree needs at least one agent.', 'warn'); return; }
  if (loopMode() === 'busy' || [...gone].some(agentBusy)) { toast(`${n.name} is in use. Stop its session or the loop first.`, 'warn'); return; }
  const before = doc.nodes;
  for (const name of gone) { endSessions(name); delete state.statuses[name]; }
  doc.nodes = before.filter((x) => !gone.has(x.name)).map((x) => (x.negotiate && gone.has(x.negotiate) ? { ...x, negotiate: undefined } : x));
  state.treeDirty = true;
  state.selected = n.parent ?? doc.nodes[0].name;
  if (state.loopNode && gone.has(state.loopNode)) state.loopNode = null;
  renderAll();
  toast(`${n.name}${gone.size > 1 ? ' and ' + plural(gone.size - 1, 'sub-agent') : ''} removed from the tree.`, 'info', { label: 'Undo', run: () => {
    if (state.doc !== doc) return;
    doc.nodes = before;
    for (const name of gone) state.statuses[name] = { status: 'idle', activity: 0 };
    state.selected = n.name;
    renderAll();
  } });
}


/**
 * @sps renderer.moveAgent
 * @what Move an agent earlier or later among its siblings, which is the order they work in. The whole block (the agent and
 *       everything below it) trades places with the neighbour's block; other agents keep their positions.
 * @params {NexusNodeLite} n - The agent.
 * @params {number} delta - -1 for earlier, +1 for later.
 * @sideEffects Mutates the order of the tree; marks it unsaved; re-renders (nothing without such a neighbour).
 * @returns {void}
 */
function moveAgent(n: NexusNodeLite, delta: number): void {
  const list = state.doc?.nodes ?? [];
  const sibs = list.filter((x) => (x.parent ?? '') === (n.parent ?? ''));
  const other = sibs[sibs.indexOf(n) + delta];
  if (!other) return;
  const names = [subtreeOf(n.name), subtreeOf(other.name)];
  const [mine, theirs] = names.map((set) => list.filter((x) => set.has(x.name)));
  const slots = list.map((x, i) => (names.some((set) => set.has(x.name)) ? i : -1)).filter((i) => i >= 0);
  const merged = delta < 0 ? [...mine, ...theirs] : [...theirs, ...mine];
  slots.forEach((slot, i) => { list[slot] = merged[i]; });
  state.treeDirty = true;
  renderAll();
}


/**
 * @sps renderer.agentLink
 * @what Build a row with an agent's status that selects the agent.
 * @params {NexusNodeLite} m - The agent.
 * @sideEffects Creates detached DOM elements with a click listener.
 * @returns {HTMLElement} The row.
 */
function agentLink(m: NexusNodeLite): HTMLElement {
  const status = shownStatus(m.name);
  const row = mkBtn('', { cls: 'insp-link', click: () => selectNode(m.name, true) });
  row.append(mkEl('span', 'dot ' + status), mkEl('span', 'insp-link-name', m.name), mkEl('span', 'muted', status === 'idle' ? m.role ?? '' : status === 'open' ? 'ready' : status));
  return row;
}


/**
 * @sps renderer.inspField
 * @what Build a labelled field.
 * @params {string} label - Its name.
 * @params {HTMLElement} el - The input.
 * @params {string} [tip] - Tooltip.
 * @params {HTMLElement} [extra] - A button at the right of the name.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLElement} The field.
 */
function inspField(label: string, el: HTMLElement, tip = '', extra?: HTMLElement): HTMLElement {
  const box = mkEl('label', 'field');
  const head = mkEl('span', 'field-head', label);
  if (extra) head.appendChild(extra);
  box.append(head, el);
  if (tip) box.title = tip;
  return box;
}


/**
 * @sps renderer.renderOverviewTab
 * @what Show and edit the agent's name, role, instructions, runtime, folder and critic, and list its sub-agents and latest delegations.
 * @params {HTMLElement} box - Container.
 * @params {NexusNodeLite} n - The agent.
 * @sideEffects Mutates the DOM; edits mutate the tree and mark it unsaved.
 * @returns {void}
 */
function renderOverviewTab(box: HTMLElement, n: NexusNodeLite): void {
  const nodes = state.doc?.nodes ?? [];
  const name = document.createElement('input');
  name.type = 'text';
  name.id = 'insp-name-input';
  name.spellcheck = false;
  name.value = n.name;
  name.addEventListener('change', () => {
    const why = name.value.trim() === n.name ? '' : renameAgent(n, name.value.trim());
    if (why) { toast(why, 'warn'); name.value = n.name; return; }
    name.value = n.name;
    afterEdit();
  });
  const role = document.createElement('input');
  role.type = 'text';
  role.id = 'insp-role';
  role.spellcheck = false;
  role.setAttribute('list', 'insp-roles');
  role.value = n.role ?? '';
  // One word: a tree file holds a role without quotes.
  role.addEventListener('change', () => { n.role = role.value.trim().replace(/[\s"]+/g, '-') || undefined; role.value = n.role ?? ''; afterEdit(); });
  const roles = document.createElement('datalist');
  roles.id = 'insp-roles';
  for (const r of ROLES) { const o = document.createElement('option'); o.value = r; roles.appendChild(o); }
  const pair = mkEl('div', 'insp-pair');
  pair.append(inspField('Name', name), inspField('Role', role, 'One word. In a loop, a "reviewer" reads and judges, but never changes files.'), roles);
  const prompt = document.createElement('textarea');
  prompt.id = 'insp-prompt';
  prompt.rows = 5;
  prompt.value = n.prompt ?? '';
  prompt.placeholder = 'What is this agent for, and what should it hand over?';
  // Edits mark the tree unsaved and never send anything.
  prompt.addEventListener('input', () => { n.prompt = prompt.value.trim() || undefined; state.treeDirty = true; renderTreeStatus(); });
  prompt.addEventListener('change', afterEdit);
  // Only fills the message box: the owner still presses Send.
  const use = mkBtn('Put in message box', { id: 'insp-prompt-use', cls: 'link', title: 'Copy the instructions into the message box. You still press Send.', click: () => {
    if (!prompt.value.trim()) return;
    const input = $('chat-input') as HTMLTextAreaElement;
    input.value = prompt.value.trim();
    growInput();
    input.focus();
  } });
  box.append(pair, inspField('Instructions', prompt, 'Used when this agent works in a loop, gets a delegated task, or a message is passed on through the tree.', use));

  const pend = state.pendingSwaps[n.name];
  if (pend) {
    // Deferred runtime swap (D9 §4.1.1): the pending target with the force option.
    const note = mkEl('div', 'note');
    const body = mkEl('div', 'note-body', `Changes to ${pend.runtime} when its current task has ended. The conversation does not carry over.`);
    const row = mkEl('div', 'note-actions');
    row.appendChild(mkBtn('Stop it and change now', { id: 'node-swap-force', title: 'Stops the running session and applies the change. Nothing is restarted or sent.', click: () => forceSwapNow(n.name) }));
    body.appendChild(row);
    note.append(icon('clock'), body);
    box.appendChild(note);
  }

  // Owner sync rule (2026-12-09): cards, flow view, conversations, and the
  // dropdown all show the runtime the agent runs on now; the saved one is
  // disclosed here whenever the two differ.
  const facts = mkEl('div', 'insp-facts');
  // @sps renderer.renderOverviewTab.fact
  // @what Add one row to the facts.
  // @params {string} key - Its name.
  // @params {Array<string | HTMLElement>} value - Texts and controls.
  // @sideEffects Mutates the detached list.
  // @returns {void}
  const fact = (key: string, ...value: Array<string | HTMLElement>): void => { const v = mkEl('span', 'insp-val'); v.append(...value); facts.append(mkEl('span', 'insp-key', key), v); };
  const eff = effectiveNodeRuntime(n);
  fact('Runs on', eff === coreRegistry.DEFAULT_RUNTIME_TOKEN ? 'no local runtime is ready: start one, or choose a runtime ' : `${eff} ${runtimeState(eff).ready ? runtimeState(eff).text : '(' + runtimeState(eff).text + ')'} `, mkBtn('Change', { cls: 'link', click: () => {
    const sel = $('runtime-select') as HTMLSelectElement;
    sel.focus();
    sel.showPicker();
  } }));
  if (eff !== n.runtime || eff === coreRegistry.DEFAULT_RUNTIME_TOKEN) {
    fact('Saved runtime', n.runtime === coreRegistry.DEFAULT_RUNTIME_TOKEN ? defaultTokenText() : `${n.runtime} (${runtimeState(n.runtime).text})`);
  }
  // Per-node worktrees (Stage B): the agent's own branch with live counts.
  const counts = state.worktreeCounts.get(n.name);
  fact('Works in', n.worktree ? `its own copy, branch ${n.worktree}` + (counts ? ` (${counts.changes} changed, ${counts.untracked} new)` : '')
    : state.workspace ? 'the project folder' : 'no project open yet');
  if (n.worktree && !counts) void refreshNodeWorktreeCounts(n.name);
  const siblings = nodes.filter((x) => x !== n && x.parent && x.parent === n.parent);
  if (siblings.length) {
    const critic = document.createElement('select');
    critic.id = 'insp-critic';
    critic.title = 'This agent drafts and the critic objects, round after round, until the critic agrees. Only an agreed draft goes on.';
    for (const s of ['', ...siblings.map((x) => x.name)]) { const o = document.createElement('option'); o.value = s; o.textContent = s || 'nobody'; critic.appendChild(o); }
    critic.value = n.negotiate ?? '';
    critic.addEventListener('change', () => { n.negotiate = critic.value || undefined; afterEdit(); });
    fact('Must convince', critic);
  }
  box.appendChild(facts);

  const kids = nodes.filter((x) => x.parent === n.name);
  if (kids.length) {
    const list = mkEl('div', 'insp-list');
    list.append(mkEl('div', 'insp-h', plural(kids.length, 'sub-agent') + ', in running order'), ...kids.map(agentLink));
    box.appendChild(list);
  }
  const mine = state.delegationRecords.filter((r) => r.from === n.name || r.to === n.name).slice(-4).reverse();
  if (mine.length) {
    const list = mkEl('div', 'insp-list');
    list.appendChild(mkEl('div', 'insp-h', 'Latest delegations'));
    for (const r of mine) {
      const row = mkEl('div', 'flow-delegation st-' + r.status, `${r.from === n.name ? '→ ' + r.to : '← ' + r.from} · ${r.kind} · ${r.status}`);
      row.title = r.prompt;
      list.appendChild(row);
    }
    box.appendChild(list);
  }
}


/**
 * @sps renderer.renderFilesTab
 * @what Files sub-tab (Stage D): the changed files of the folder the agent works in, its own worktree or the project,
 *       each with its changes and Open/Reveal. The last known list is shown at once and read again in the background.
 * @params {HTMLElement} box - Container.
 * @params {NexusNodeLite} n - The agent.
 * @sideEffects Mutates the DOM; reads the folder's git status over the bridge; mutates filesView.
 * @returns {void}
 */
function renderFilesTab(box: HTMLElement, n: NexusNodeLite): void {
  const list = mkEl('div', 'insp-files');
  box.appendChild(list);
  if (!state.workspace) {
    list.appendChild(emptyState('folder', 'No project open', 'There is no workspace yet. Open one to see what this agent changes.', [openFolderBtn()]));
    return;
  }
  // @sps renderer.renderFilesTab.show
  // @what Show a folder's changed files.
  // @params {string} cwd - The folder.
  // @params {GitStatusLite} st - Its git status.
  // @sideEffects Mutates the list.
  // @returns {void}
  const show = (cwd: string, st: GitStatusLite): void => {
    const where = mkEl('div', 'muted', cwd === state.workspace ? 'Changed in the project folder, by anyone:' : `Changed in its own copy (branch ${n.worktree}):`);
    list.replaceChildren(...(!st.isRepo ? [emptyState('branch', 'No version history here', 'Changes can only be listed in a git repository. The Git tab can start one.', [mkBtn('Open the Git tab', { click: () => setTab('git') })])]
      : st.changes.length ? [where, changeList(cwd, st.changes)]
      : [emptyState('check', 'No changes', 'Every file is as it was in the last commit.')]));
  };
  const known = filesView?.node === n.name ? filesView : null;
  if (known) show(known.cwd, known.status);
  void (async () => {
    try {
      const cwd = await nodeCwd(n);
      if (!cwd) return;
      const status = await window.nexus.gitStatus(cwd);
      if (known && known.cwd === cwd && JSON.stringify(known.status) === JSON.stringify(status)) return;
      filesView = { node: n.name, cwd, status };
      if (list.isConnected) show(cwd, status);
    } catch (e) { list.textContent = 'could not load changed files: ' + (e as Error).message; }
  })();
}


/**
 * @sps renderer.runQueuedTests
 * @what Carry out the queued test run and show its result.
 * @params {string} node - The agent it was queued for.
 * @params {string} cwd - The folder it was queued for.
 * @sideEffects Runs the project's test command in main; mutates state.testsOutput.
 * @returns {Promise<void>} Resolves when the run has ended.
 */
async function runQueuedTests(node: string, cwd: string): Promise<void> {
  state.testsOutput[node] = 'running…';
  renderInspector();
  const res = await window.nexus.testsRun(cwd, projectKey() || undefined);
  state.testsOutput[node] = (res.ok ? 'PASS (exit 0)\n' : `FAIL (exit ${res.code})\n`) + res.output;
}


/**
 * @sps renderer.testsStep
 * @what Do one step of a test run with the buttons locked, and show what went wrong.
 * @params {string} node - The agent.
 * @params {() => Promise<void>} step - The step.
 * @sideEffects Mutates testsBusy and state.testsOutput; re-renders the tab.
 * @returns {Promise<void>} Resolves when the step is done.
 */
async function testsStep(node: string, step: () => Promise<void>): Promise<void> {
  if (testsBusy) return;
  testsBusy = true;
  renderInspector();
  try { await step(); } catch (e) { state.testsOutput[node] = 'The tests could not run: ' + (e as Error).message; } finally { testsBusy = false; renderInspector(); }
}


/**
 * @sps renderer.renderTestsTab
 * @what Tests sub-tab (Stage D): run the project's own tests in the agent's folder. The run goes through the approval gate
 *       of the Build panel (owner Q4): it is queued as a step that needs approval, and the approval can be given right here;
 *       with "Without asking" a step without approval is queued instead.
 * @params {HTMLElement} box - Container.
 * @params {NexusNodeLite} n - The agent.
 * @sideEffects Mutates the DOM; the buttons queue, decide and run the step over the bridge.
 * @returns {void}
 */
function renderTestsTab(box: HTMLElement, n: NexusNodeLite): void {
  const auto = mkEl('label', 'switch');
  auto.title = 'Skip the approval step. Every run is still listed in the Build panel.';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = 'tests-auto';
  cb.checked = state.testsAutoApprove;
  cb.addEventListener('change', () => { state.testsAutoApprove = cb.checked; });
  auto.append(cb, mkEl('i', ''), mkEl('span', '', 'Without asking me'));
  const run = mkBtn(testsBusy ? 'Running…' : 'Run the tests', { icon: 'play', cls: 'primary', id: 'tests-queue', disabled: testsBusy, click: () => {
    void testsStep(n.name, async () => {
      const cwd = await nodeCwd(n);
      if (!cwd) { needFolder('tests run in a project folder'); return; }
      const q = await window.nexus.testsQueue(cwd, n.name, state.testsAutoApprove, projectKey() || undefined);
      testsAsk = q.sensitive ? { node: n.name, cwd, project: projectKey() || 'tests', buildId: q.buildId, stepId: q.stepId } : null;
      if (!q.sensitive) await runQueuedTests(n.name, cwd);
    });
  } });
  const row = mkEl('div', 'input-row');
  row.append(run, mkEl('span', 'grow'), auto);
  box.append(mkEl('p', 'muted', 'Runs the project\'s own tests (npm test) in the folder this agent works in.'), row);
  const ask = testsAsk?.node === n.name ? testsAsk : null;
  if (ask) {
    // @sps renderer.renderTestsTab.decide
    // @what Record the owner's decision on the queued run, and run it when approved.
    // @params {boolean} ok - True to run it.
    // @sideEffects Records the decision in the build ledger; may run the tests; re-renders.
    // @returns {void}
    const decide = (ok: boolean): void => {
      testsAsk = null;
      void testsStep(n.name, async () => {
        await window.nexus.buildsDecide(ask.project, ask.buildId, ask.stepId, ok ? 'approved' : 'denied', 'decided in the Agent tab');
        if (ok) await runQueuedTests(n.name, ask.cwd);
      });
    };
    const note = mkEl('div', 'note');
    const body = mkEl('div', 'note-body', 'This runs commands of the project on your computer. Go ahead?');
    const btns = mkEl('div', 'note-actions');
    btns.append(mkBtn('Approve and run', { id: 'tests-run', cls: 'primary', click: () => decide(true) }), mkBtn('No', { click: () => decide(false) }));
    body.appendChild(btns);
    note.append(icon('warn'), body);
    box.appendChild(note);
  }
  const out = state.testsOutput[n.name];
  if (!out) return;
  const cut = out.indexOf('\n');
  const verdict = cut > 0 ? out.slice(0, cut) : '';
  if (/^(PASS|FAIL)/.test(verdict)) box.appendChild(mkPill(verdict.startsWith('PASS') ? 'passed' : 'failed', verdict.startsWith('PASS') ? 'ok' : 'err'));
  const pre = mkEl('pre', 'insp-tests-out', /^(PASS|FAIL)/.test(verdict) ? out.slice(cut + 1).trim() || 'no output' : out);
  pre.id = 'tests-output';
  box.appendChild(pre);
}


/**
 * @sps renderer.renderInspector
 * @params none
 * @what Render the AGENT tab for the selected agent: who it is and what it is doing, its actions, and the open sub-tab
 *       (overview, files, tests). Left alone while the owner is typing in it.
 * @sideEffects Mutates the DOM (#agent-inspector) and inspectorStale.
 * @returns {void}
 */
function renderInspector(): void {
  const box = $('agent-inspector');
  inspectorStale = typingIn(box);
  if (inspectorStale) return;
  const nodes = state.doc?.nodes ?? [];
  const n = nodes.find((x) => x.name === state.selected);
  if (!n) { box.replaceChildren(emptyState('agent', 'No agent chosen', 'Click an agent in the tree to see and change it.')); return; }
  const head = mkEl('div', 'insp-head');
  const titles = mkEl('div', 'insp-titles');
  const under = mkEl('div', 'muted', n.parent ? 'under ' : 'top of the tree');
  if (n.parent) under.appendChild(mkBtn(n.parent, { cls: 'link', title: 'Go to it', click: () => selectNode(n.parent!, true) }));
  titles.append(mkEl('div', 'insp-name', n.name), under);
  head.append(mkEl('span', 'tnode-avatar ' + hueClass(n), initialsOf(n.name)), titles, statusPill(n.name));

  const paused = state.paused.has(n.name);
  const siblings = nodes.filter((x) => (x.parent ?? '') === (n.parent ?? ''));
  const at = siblings.indexOf(n);
  const tools = mkEl('div', 'insp-tools');
  tools.append(
    // Dispatch gate (Stage C): a control over new tasks, never a suspension.
    mkBtn(paused ? 'Resume' : 'Pause', { icon: paused ? 'play' : 'pause', id: 'node-pause-toggle', title: paused ? 'Let new tasks go to this agent again' : 'No new task goes to this agent until you resume it. A running one finishes.', click: () => toggleNodePaused(n.name) }),
    mkBtn('Agent', { icon: 'plus', title: 'Add an agent under this one', click: () => addChildAgent(n.name) }),
    // D13: sibling order IS the running order of loops.
    mkBtn('', { icon: 'up', id: 'node-move-up', title: 'Work earlier: move it before its neighbour', disabled: at <= 0, click: () => moveAgent(n, -1) }),
    mkBtn('', { icon: 'down', id: 'node-move-down', title: 'Work later: move it behind its neighbour', disabled: at >= siblings.length - 1, click: () => moveAgent(n, 1) }),
    mkBtn('', { icon: 'branch', id: 'node-worktree-create', disabled: !state.workspace, title: state.workspace ? 'Give it its own copy of the project (a git worktree), so that its changes stay apart' : 'Open a project first: its own copy is a git worktree', click: () => { void createNodeWorktree(); } }),
    mkBtn('', { icon: 'trash', id: 'node-remove', title: 'Remove it from the tree', click: () => removeAgent(n) }),
  );

  // Sub-tabs (Stage D): overview (default), files, tests.
  const subtabs = mkEl('div', 'insp-subtabs');
  for (const t of ['overview', 'files', 'tests'] as const) {
    subtabs.appendChild(mkBtn(t[0].toUpperCase() + t.slice(1), { id: 'insp-tab-' + t, cls: 'insp-subtab' + (state.inspectorTab === t ? ' active' : ''), click: () => { state.inspectorTab = t; renderInspector(); } }));
  }
  const pane = mkEl('div', 'insp-pane');
  if (state.inspectorTab === 'files') renderFilesTab(pane, n);
  else if (state.inspectorTab === 'tests') renderTestsTab(pane, n);
  else renderOverviewTab(pane, n);
  const scroller = $('panel-agent');
  const top = scroller.scrollTop;
  box.replaceChildren(head, tools, subtabs, pane);
  scroller.scrollTop = top;
}


/**
 * @sps renderer.wireInspector
 * @params none
 * @what Bring the AGENT tab up to date once the owner has left a field that kept it from being redrawn.
 * @sideEffects Registers a DOM listener.
 * @returns {void}
 */
function wireInspector(): void {
  $('agent-inspector').addEventListener('focusout', () => window.setTimeout(() => { if (inspectorStale) renderInspector(); }, 250));
}
