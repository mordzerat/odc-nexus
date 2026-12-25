/**
 * @file renderer-shell.ts — Application shell: the tabs of the right side, the panel window with its
 * list, the launch buttons in the top bar, and the keyboard shortcuts.
 */

/** Tabs of the right side with their shortcut (Alt + letter). */
const RAIL_TABS: Array<{ id: RailTab; key: string }> = [{ id: 'agent', key: 'A' }, { id: 'loop', key: 'O' }, { id: 'git', key: 'G' }, { id: 'settings', key: 'S' }];

/** Panels of the panel window, in the order of its list. */
const OVERLAY_PANELS: Array<{ id: string; icon: string; label: string; key: string; about: string }> = [
  { id: 'trees', icon: 'tree', label: 'Trees', key: 'R', about: 'Ready-made teams of agents. Choose one, give it a goal, and let it work in a loop.' },
  { id: 'board', icon: 'board', label: 'Boards', key: 'B', about: 'Plan your work as cards in columns. Any message of an agent can become a card.' },
  { id: 'build', icon: 'list', label: 'Build', key: 'L', about: 'A list of steps to tick off. Steps can wait for your approval, and a finished build writes a report.' },
  { id: 'worktree', icon: 'branch', label: 'Worktrees', key: 'W', about: 'Second copies of the project on branches of their own, so that agents do not get in each other\'s way.' },
  { id: 'automate', icon: 'bolt', label: 'Automate', key: 'U', about: 'Let the app do something by itself when an agent\'s session ends.' },
  { id: 'skills', icon: 'spark', label: 'Skills', key: 'K', about: 'Instructions your agents get when they start.' },
  { id: 'trackers', icon: 'bars', label: 'Usage', key: 'T', about: 'How much your agents have worked, sorted the way you need it.' },
  { id: 'conv', icon: 'chat', label: 'Conversations', key: 'C', about: 'What every agent of the tree has said, in one view.' },
  { id: 'help', icon: 'help', label: 'Help', key: 'H', about: 'How to get things done with ODC Nexus.' },
];

/** What had the focus before the panel window opened. */
let overlayOpener: HTMLElement | null = null;


/**
 * @sps renderer.setTab
 * @what Switch the tab of the right side (agent, loop, git or settings; the other panels live in the panel window).
 * @params {RailTab} tab - Tab to activate.
 * @sideEffects Mutates state and DOM visibility/classes; selecting GIT refreshes git status via the preload bridge.
 * @returns {void}
 */
function setTab(tab: RailTab): void {
  state.tab = tab;
  renderTabs();
  if (tab === 'git') refreshGit();
}


/**
 * @sps renderer.refreshOverlayPanel
 * @what Refresh the data of one panel when it is shown (panels without a refresher are ignored).
 * @params {string} id - Panel id.
 * @sideEffects Invokes the matching refresh function (preload bridge, DOM, state).
 * @returns {void}
 */
function refreshOverlayPanel(id: string): void {
  if (id === 'trees') refreshLibrary();
  else if (id === 'worktree') refreshWorktrees();
  else if (id === 'board') refreshBoards();
  else if (id === 'build') refreshBuilds();
  else if (id === 'automate') refreshAutomation();
  else if (id === 'skills') refreshSkills();
  else if (id === 'trackers') refreshTrackers();
}


/**
 * @sps renderer.renderTabs
 * @params none
 * @what Reflect the active tab of the right side in the button bar and the panels' visibility.
 * @sideEffects Mutates DOM classes, attributes and display styles.
 * @returns {void}
 */
function renderTabs(): void {
  for (const { id } of RAIL_TABS) {
    const on = state.tab === id;
    $('tab-' + id).classList.toggle('active', on);
    $('tab-' + id).setAttribute('aria-selected', String(on));
    $('panel-' + id).style.display = on ? '' : 'none';
  }
}


/**
 * @sps renderer.openOverlay
 * @what Open the panel window on one of its panels and put the cursor where typing makes sense.
 * @params {string} [tab] - Panel to show (defaults to the last one).
 * @sideEffects Mutates state and DOM (#panel-overlay*); refreshes the shown panel's data; moves the focus.
 * @returns {void}
 */
function openOverlay(tab?: string): void {
  if (tab) state.overlayTab = tab;
  if (!state.overlayOpen) overlayOpener = document.activeElement as HTMLElement | null;
  state.overlayOpen = true;
  renderOverlay();
  refreshOverlayPanel(state.overlayTab);
  if (state.overlayTab === 'trees') $('library-search').focus();
  else ($('panel-overlay-tabs').querySelector('.active') as HTMLElement | null)?.focus({ preventScroll: true });
}


/**
 * @sps renderer.closeOverlay
 * @what Hide the panel window and give the focus back to what opened it.
 * @params none
 * @sideEffects Mutates state and DOM (#panel-overlay*); moves the focus.
 * @returns {void}
 */
function closeOverlay(): void {
  if (!state.overlayOpen) return;
  state.overlayOpen = false;
  renderOverlay();
  overlayOpener?.focus({ preventScroll: true });
  overlayOpener = null;
}


/**
 * @sps renderer.renderOverlay
 * @params none
 * @what Show or hide the panel window, mark the active panel in its list and in the top bar, and show only that panel.
 * @sideEffects Mutates DOM (#panel-overlay*, #panel-launch, #tab-panels).
 * @returns {void}
 */
function renderOverlay(): void {
  $('panel-overlay').classList.toggle('hidden', !state.overlayOpen);
  $('tab-panels').classList.toggle('active', state.overlayOpen);
  for (const btn of Array.from(document.querySelectorAll('[data-panel]')) as HTMLElement[]) {
    const inWindow = btn.classList.contains('tab');
    btn.classList.toggle('active', (inWindow || state.overlayOpen) && btn.dataset.panel === state.overlayTab);
  }
  const at = OVERLAY_PANELS.find((p) => p.id === state.overlayTab) ?? OVERLAY_PANELS[0];
  $('panel-overlay-title').textContent = at.label;
  $('panel-overlay-about').textContent = at.about;
  // Boards fill the height with their columns; the other panels scroll as a page.
  for (const p of OVERLAY_PANELS) $('panel-' + p.id).style.display = p.id !== at.id ? 'none' : p.id === 'board' ? 'flex' : 'block';
  // Owner Q4: keep the conversation tree fresh whenever it is on screen.
  if (state.overlayOpen && state.overlayTab === 'conv') renderConvTree();
}


/**
 * @sps renderer.shortcut
 * @what Carry out a keyboard shortcut: Esc closes the topmost window, Ctrl+F finds an agent, Alt and a letter opens a tab or a panel.
 * @params {KeyboardEvent} e - The key press.
 * @sideEffects Mutates state and the DOM; stops the browser's own use of the key.
 * @returns {void}
 */
function shortcut(e: KeyboardEvent): void {
  if (($('choice') as HTMLDialogElement).open) return;
  if (e.key === 'Escape') {
    if (state.attach) closeAttachments();
    else closeOverlay();
    return;
  }
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'f') {
    e.preventDefault();
    closeOverlay();
    ($('tree-search') as HTMLInputElement).select();
    return;
  }
  // With AltGr (Ctrl+Alt) people type characters.
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  const tab = RAIL_TABS.find((t) => t.key.toLowerCase() === key);
  const panel = OVERLAY_PANELS.find((p) => p.key.toLowerCase() === key);
  if (!tab && !panel) return;
  e.preventDefault();
  if (tab) { closeOverlay(); setTab(tab.id); } else if (panel) openOverlay(panel.id);
}


/**
 * @sps renderer.wireShell
 * @params none
 * @what Build the launch buttons and the list of the panel window, and connect tabs, window and shortcuts.
 * @sideEffects Mutates the DOM; registers listeners.
 * @returns {void}
 */
function wireShell(): void {
  for (const { id } of RAIL_TABS) $('tab-' + id).addEventListener('click', () => setTab(id));
  for (const p of OVERLAY_PANELS) {
    const launch = mkBtn(p.label, { icon: p.icon, cls: 'launch', title: `${p.about} (Alt+${p.key})`, click: () => openOverlay(p.id) });
    launch.dataset.panel = p.id;
    $('panel-launch').appendChild(launch);
    const tab = mkBtn(p.label, { icon: p.icon, cls: 'tab', click: () => openOverlay(p.id) });
    tab.dataset.panel = p.id;
    tab.appendChild(mkEl('kbd', '', 'Alt+' + p.key));
    $('panel-overlay-tabs').appendChild(tab);
  }
  $('tab-panels').addEventListener('click', () => { if (state.overlayOpen) closeOverlay(); else openOverlay(); });
  $('panel-overlay-close').addEventListener('click', closeOverlay);
  // A press outside closes; a text selection that ends outside does not.
  $('panel-overlay').addEventListener('mousedown', (e: MouseEvent) => { if (e.target === $('panel-overlay')) closeOverlay(); });
  $('usage-bar').addEventListener('click', () => openOverlay('trackers'));
  document.addEventListener('keydown', shortcut);
}
