/**
 * @file renderer-library.ts — AGENT TREES panel: choose a ready-made tree, open your own, or start a new one.
 */

/** Text in the gallery's search field. */
let librarySearch = '';


/**
 * @sps renderer.refreshLibrary
 * @params none
 * @what Load the trees to choose from (those shipped with the app and the .nexus files in the open project) and show them.
 * @sideEffects Invokes the preload bridge; mutates state.library and the DOM.
 * @returns {void}
 */
function refreshLibrary(): void {
  window.nexus.treeLibrary(state.workspace ?? undefined)
    .then((list) => { state.library = list; renderLibrary(); })
    .catch((e: Error) => { $('library-list').textContent = 'The trees could not be listed: ' + e.message; });
}


/**
 * @sps renderer.useTree
 * @what Load a tree from the gallery and show it: close the window and open the LOOP tab, where it is put to work.
 * @params {string} file - The tree's file.
 * @sideEffects Loads the tree; mutates state and the DOM.
 * @returns {Promise<void>} Resolves when it is shown.
 */
async function useTree(file: string): Promise<void> {
  if (!(await loadTreeFile(file))) return;
  if (state.loopRun?.status === 'running') toast('The running loop goes on with its own tree.');
  else state.loopNew = true;
  closeOverlay();
  setTab('loop');
  $('loop-objective').focus();
}


/**
 * @sps renderer.browseTree
 * @params none
 * @what Open a tree file chosen in the file dialog.
 * @sideEffects Opens a dialog; loads the tree.
 * @returns {Promise<void>} Resolves when it is loaded or cancelled.
 */
async function browseTree(): Promise<void> {
  const file = await window.nexus.treePick();
  if (!file || !(await loadTreeFile(file))) return;
  setHeaderMenu(null);
  closeOverlay();
}


/**
 * @sps renderer.newTree
 * @params none
 * @what Start a new tree with one agent that leads; the owner adds the others.
 * @sideEffects May ask about unsaved changes; mutates state and the DOM.
 * @returns {Promise<void>} Resolves when it is shown.
 */
async function newTree(): Promise<void> {
  if (!(await leaveTree())) return;
  applyTree({
    project: 'MyTree',
    nodes: [{ name: 'Orchestrator', runtime: coreRegistry.DEFAULT_RUNTIME_TOKEN, role: 'orchestrator', prompt: 'Plan the work for your agents. When they are done, check the result against the goal and say what is missing.' }],
  }, null, null);
  state.treeDirty = true;
  closeOverlay();
  setTab('agent');
  renderAll();
  toast('A new tree with one agent. Add the others with “Agent”, then save it.');
}


/**
 * @sps renderer.libraryCard
 * @what Build the card of one tree: what it makes, who works in it, where the result goes, and what it needs.
 * @params {TreeEntryLite} t - The tree.
 * @sideEffects Creates detached DOM elements; a click loads the tree.
 * @returns {HTMLElement} The card.
 */
function libraryCard(t: TreeEntryLite): HTMLElement {
  const current = t.file === (state.treeFile ?? '').replace(/\\/g, '/') || t.file === state.treeFile;
  const card = mkEl('div', 'lib-card' + (current ? ' current' : ''));
  const head = mkEl('div', 'lib-head');
  head.append(mkEl('span', 'tnode-avatar ' + hueClass({ name: t.title, runtime: '' }), initialsOf(t.title)), mkEl('h4', '', t.title));
  if (current) head.appendChild(mkPill('open', 'info'));
  const facts = mkEl('div', 'lib-facts');
  // @sps renderer.libraryCard.fact
  // @what Append one fact to the card.
  // @params {string} text - The fact.
  // @params {string} tip - Tooltip.
  // @sideEffects Mutates the detached card.
  // @returns {void}
  const fact = (text: string, tip: string): void => { const c = mkEl('span', 'tnode-chip', text); c.title = tip; facts.appendChild(c); };
  fact(plural(t.agents, 'agent'), t.stages.join(' → '));
  if (t.files) fact(/^[\w.-]+\//.exec(t.files)?.[0] ?? 'your files', 'Result: ' + t.files);
  if (t.gates.length) fact('checked', 'Every pass is checked with: ' + t.gates.join(', '));
  if (t.web.length) fact('uses the web', `${t.web.join(', ')} look things up; in a loop that works on Strata and Claude Code`);
  if (t.loop?.pause) fact('asks you', 'It asks you something between passes');
  const foot = mkEl('div', 'lib-foot');
  if (t.errors) foot.appendChild(mkPill(plural(t.errors, 'mistake'), 'err'));
  foot.append(facts, mkBtn(current ? 'Set up a loop' : 'Use', { disabled: t.errors > 0 }));
  // The whole card is the target; the button is there for the keyboard and says what a click does.
  if (!t.errors) card.addEventListener('click', () => { if (current) { closeOverlay(); setTab('loop'); } else void useTree(t.file); });
  card.append(head, mkEl('p', 'lib-about', t.about || t.stages.join(' → ')), foot);
  return card;
}


/**
 * @sps renderer.renderLibrary
 * @params none
 * @what Show the trees that match the search, the project's own first.
 * @sideEffects Mutates the DOM (#library-list).
 * @returns {void}
 */
function renderLibrary(): void {
  const box = $('library-list');
  box.textContent = '';
  const needle = librarySearch.trim().toLowerCase();
  const hits = state.library.filter((t) => !needle || [t.title, t.about, t.example, t.files, ...t.stages].some((x) => x.toLowerCase().includes(needle)));
  for (const own of [true, false]) {
    const list = hits.filter((t) => t.own === own);
    if (!list.length) continue;
    const sec = mkEl('section', '');
    const grid = mkEl('div', 'lib-grid');
    for (const t of list) grid.appendChild(libraryCard(t));
    sec.append(mkEl('h3', '', own ? 'In this project' : 'Ready-made'), grid);
    box.appendChild(sec);
  }
  if (!hits.length) box.appendChild(emptyState('search', 'No tree matches', 'Try another word, or start a new tree.'));
}


/**
 * @sps renderer.wireLibrary
 * @params none
 * @what Wire the gallery's search field and buttons.
 * @sideEffects Registers DOM listeners.
 * @returns {void}
 */
function wireLibrary(): void {
  const search = $('library-search') as HTMLInputElement;
  search.addEventListener('input', () => { librarySearch = search.value; renderLibrary(); });
  $('library-browse').addEventListener('click', () => { void browseTree(); });
  $('library-new').addEventListener('click', () => { void newTree(); });
}
