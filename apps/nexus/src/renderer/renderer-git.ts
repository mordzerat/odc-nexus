/**
 * @file renderer-git.ts — GIT tab (branch, commit box, changed files with their differences, last
 * commits, repository check), the worktree panel, and the conversation view.
 */

/** Files whose changes are unfolded, as "<folder>|<path>". */
const openDiffs = new Set<string>();

/** Changes last shown per file, so that a refresh does not flicker. */
const diffTexts = new Map<string, string>();

/** Most changed files and most lines of one file's changes on the screen. */
const GIT_SHOWN = { files: 150, lines: 600 };

/** The open project's last git status. */
let gitNow: GitStatusLite | null = null;


/**
 * @sps renderer.changeKind
 * @what Read what happened to a file from its line in git's short status.
 * @params {string} line - The line.
 * @sideEffects none
 * @returns {{letter: string, cls: string, word: string}} A letter, its colour class, and a word for it.
 */
function changeKind(line: string): { letter: string; cls: string; word: string } {
  const code = /^[ACDMRTU?!]{1,2}/.exec(line)?.[0] ?? 'M';
  if (code.includes('U') || code === 'AA' || code === 'DD') return { letter: '!', cls: 'm-del', word: 'both sides changed it: a merge conflict' };
  if (code.includes('D')) return { letter: 'D', cls: 'm-del', word: 'deleted' };
  if (code.includes('R')) return { letter: 'R', cls: 'm-mod', word: 'renamed' };
  if (code.includes('?') || code.includes('A')) return { letter: 'N', cls: 'm-add', word: 'new' };
  return { letter: 'M', cls: 'm-mod', word: 'changed' };
}


/**
 * @sps renderer.fillDiff
 * @what Show the text of a file's changes: added lines green, removed lines red, without git's own header lines.
 * @params {HTMLElement} box - Container.
 * @params {string} text - Output of git diff.
 * @sideEffects Mutates the container.
 * @returns {void}
 */
function fillDiff(box: HTMLElement, text: string): void {
  const all = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').filter((l) => !/^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode )/.test(l));
  box.replaceChildren(...all.slice(0, GIT_SHOWN.lines).map((l) => mkEl('div',
    l.startsWith('@@') ? 'd-hunk' : l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : l.startsWith('\\') ? 'd-meta' : '', l || ' ')));
  if (all.length > GIT_SHOWN.lines) box.appendChild(mkEl('div', 'd-meta', `… ${(all.length - GIT_SHOWN.lines).toLocaleString()} more lines`));
}


/**
 * @sps renderer.diffBox
 * @what Build the box with the changes of one file. What was shown last appears at once and is read again in the background.
 * @params {string} cwd - Folder of the repository.
 * @params {string} path - Path inside it.
 * @sideEffects Creates a detached DOM element that is filled over the bridge; mutates diffTexts.
 * @returns {HTMLElement} The box.
 */
function diffBox(cwd: string, path: string): HTMLElement {
  const key = cwd + '|' + path;
  const box = mkEl('div', 'diff');
  const known = diffTexts.get(key);
  if (known !== undefined) fillDiff(box, known);
  else box.appendChild(mkEl('div', 'd-meta', 'loading…'));
  void window.nexus.gitDiff(cwd, path).then((r) => {
    const text = r.output || (r.ok ? '\\ Nothing to show: the file is empty, binary, or very large.' : '\\ The changes could not be read.');
    if (text === known) return;
    diffTexts.set(key, text);
    fillDiff(box, text);
  }).catch((e: Error) => fillDiff(box, '\\ The changes could not be read: ' + e.message));
  return box;
}


/**
 * @sps renderer.changeList
 * @what Build the list of a folder's changed files. A click on a file unfolds what changed in it; the buttons open it or show it in its folder.
 * @params {string} cwd - Folder of the repository.
 * @params {string[]} lines - Lines of git's short status.
 * @sideEffects Creates detached DOM elements; clicks mutate openDiffs.
 * @returns {HTMLElement} The list.
 */
function changeList(cwd: string, lines: string[]): HTMLElement {
  const list = mkEl('div', 'git-list');
  for (const line of lines.slice(0, GIT_SHOWN.files)) {
    const path = coreGitStatus.changedPaths([line])[0] as string | undefined;
    if (!path) continue;
    const key = cwd + '|' + path;
    const kind = changeKind(line);
    const cut = path.replace(/\/$/, '').lastIndexOf('/') + 1;
    const row = mkEl('div', 'git-change-row' + (openDiffs.has(key) ? ' open' : ''));
    row.dataset.path = path;
    const name = mkBtn('', { cls: 'git-path', title: `${path}: ${kind.word}. Click to see the changes.`, click: () => {
      const open = !openDiffs.delete(key);
      if (open) openDiffs.add(key);
      row.classList.toggle('open', open);
      if (open) row.after(diffBox(cwd, path));
      else if (row.nextElementSibling?.classList.contains('diff')) row.nextElementSibling.remove();
    } });
    name.append(mkEl('span', 'git-mark ' + kind.cls, kind.letter), mkEl('span', 'git-name', path.slice(cut)), mkEl('span', 'git-dir', path.slice(0, cut)));
    const full = joinPathLite(cwd, path);
    row.append(name);
    if (kind.letter !== 'D') row.append(mkBtn('', { icon: 'open', title: 'Open the file', click: () => {
      void window.nexus.filesOpen(full, cwd).then((r) => { if (!r.ok) tell(r.error ?? 'could not open the file'); }).catch((e: Error) => tell(e.message, 'err'));
    } }), mkBtn('', { icon: 'folder', title: 'Show it in its folder', click: () => { void window.nexus.filesReveal(full).catch((e: Error) => tell(e.message, 'err')); } }));
    list.appendChild(row);
    if (openDiffs.has(key)) list.appendChild(diffBox(cwd, path));
  }
  if (lines.length > GIT_SHOWN.files) list.appendChild(mkEl('div', 'muted', `… and ${lines.length - GIT_SHOWN.files} more files`));
  return list;
}


/**
 * @sps renderer.showChange
 * @what Show what a session changed in a file: in the Git tab, or in the agent's Files tab when the agent works in its own copy of the project.
 * @params {DeliveredFile} f - The file.
 * @sideEffects Switches the right side; mutates state and the DOM.
 * @returns {void}
 */
function showChange(f: DeliveredFile): void {
  const agent = f.node && state.doc?.nodes.some((n) => n.name === f.node) ? f.node : null;
  const root = f.path.slice(0, f.path.length - f.name.length).replace(/[\\/]$/, '');
  openDiffs.add(root + '|' + f.name);
  if (agent) { state.inspectorTab = 'files'; setTab('agent'); selectNode(agent); } else setTab('git');
  let tries = 0;
  // @sps renderer.showChange.find
  // @what Scroll to the file once the list has been read; say so when it is not in the list any more.
  // @params none
  // @sideEffects Scrolls the panel; may show a toast; schedules itself a few times.
  // @returns {void}
  const find = (): void => {
    const rows = Array.from($(agent ? 'agent-inspector' : 'git-panel').querySelectorAll('.git-change-row')) as HTMLElement[];
    const row = rows.find((r) => r.dataset.path === f.name);
    if (row) { row.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
    if (++tries < 12) window.setTimeout(find, 150);
    else toast(`${f.name} has no open changes any more: it was committed or undone.`, 'info');
  };
  window.setTimeout(find, 150);
}


/**
 * @sps renderer.gitDo
 * @what Carry out a git action the owner confirmed: lock its button, show git's answer, and read the status again.
 * @params {HTMLButtonElement} btn - The button.
 * @params {string} done - Start of the message when it worked.
 * @params {string} failed - Start of the message when it did not.
 * @params {() => Promise<{ok: boolean, output: string}>} run - The action.
 * @sideEffects Runs git over the bridge; mutates the DOM (#git-out); shows a toast.
 * @returns {Promise<boolean>} True when it worked.
 */
async function gitDo(btn: HTMLButtonElement, done: string, failed: string, run: () => Promise<{ ok: boolean; output: string }>): Promise<boolean> {
  const out = $('git-out');
  btn.disabled = true;
  try {
    const r = await run();
    const text = (r.output || '').trim();
    out.classList.toggle('hidden', r.ok);
    out.textContent = r.ok ? '' : `${failed}\n${text}`;
    toast(r.ok ? `${done}${text ? ': ' + text.split('\n')[0] : ''}` : `${failed} The answer of git is in the Git tab.`, r.ok ? 'ok' : 'err');
    refreshGit();
    return r.ok;
  } catch (e) {
    out.classList.remove('hidden');
    out.textContent = `${failed}\n${(e as Error).message}`;
    toast(failed, 'err');
    return false;
  } finally { btn.disabled = false; }
}


/**
 * @sps renderer.renderGit
 * @what Show the git state of the open project: branch, number of changes (also on the tab), the changed files with their
 *       differences (the review surface, owner Q4), and the last commits. The commit message being written is never touched.
 * @params {GitStatusLite | null} status - Snapshot to display; null while no project is open.
 * @sideEffects Mutates the DOM (#git-panel, #git-count) and gitNow.
 * @returns {void}
 */
function renderGit(status: GitStatusLite | null): void {
  gitNow = status;
  const count = status?.isRepo ? status.changes.length : 0;
  $('git-count').textContent = count > 99 ? '99+' : String(count);
  $('git-count').classList.toggle('hidden', !count);
  $('git-body').classList.toggle('hidden', !status?.isRepo);
  $('git-check').classList.toggle('hidden', !status?.isRepo);
  $('git-none').replaceChildren(...(!status ? [emptyState('folder', 'No project open', 'Open the folder your agents should work in. Git then shows what they change.', [openFolderBtn()])]
    : status.isRepo ? []
    : [emptyState('branch', 'No version history yet', 'This folder is not a git repository. With one, you see every change an agent makes, can undo it, and get the changed files listed in the chat.', [
      mkBtn('Start version history', { icon: 'branch', cls: 'primary', title: 'Runs git init in the project folder. Nothing is committed or sent.', click: () => {
        const ws = state.workspace;
        if (!ws || !window.confirm(`Start a git repository in this folder?\n\n${ws}\n\nThis runs "git init". Nothing is committed or sent.`)) return;
        void window.nexus.gitInit(ws).then((r) => { toast(r.ok ? 'Version history started. Commit once to have a first version to go back to.' : r.output, r.ok ? 'ok' : 'err'); refreshGit(); }).catch((e: Error) => tell(e.message, 'err'));
      } })])]));
  if (!status?.isRepo) return;
  $('git-branch-label').textContent = status.branch ?? '?';
  const fetchLines = status.remotes.filter((l) => /\(fetch\)\s*$/.test(l));
  $('git-remotes').textContent = fetchLines.length
    ? 'remotes: ' + fetchLines.map((l) => l.replace(/\s*\(fetch\)\s*$/, '').replace(/\s+/, ' → ')).join(' · ')
    : 'remotes: none configured (local project)';
  $('git-push').classList.toggle('hidden', !fetchLines.length);
  ($('git-commit-all') as HTMLButtonElement).disabled = !count;
  $('git-commit-all').textContent = count ? `Commit ${plural(count, 'file')}` : 'Nothing to commit';
  $('git-changes').replaceChildren(count ? changeList(state.workspace!, status.changes) : mkEl('div', 'muted', 'No open changes: everything is in the last commit.'));
  $('git-changes-head').textContent = count ? plural(count, 'changed file') : 'Changes';
  $('git-commits').replaceChildren(...status.commits.slice(0, 5).map((c) => {
    const cut = c.indexOf(' ');
    const row = mkEl('div', 'commit-row');
    row.append(mkEl('code', '', c.slice(0, cut)), mkEl('span', '', c.slice(cut + 1)));
    row.title = c;
    return row;
  }));
  if (!status.commits.length) $('git-commits').appendChild(mkEl('div', 'muted', 'No commits yet.'));
}


/**
 * @sps renderer.fillBranches
 * @params none
 * @what Read the local branches into the switcher.
 * @sideEffects Invokes the preload bridge; mutates the DOM (#git-branch-select, #git-switch, #git-branch-msg).
 * @returns {Promise<void>} Resolves when they are shown.
 */
async function fillBranches(): Promise<void> {
  const ws = state.workspace;
  if (!ws) return;
  const sel = $('git-branch-select') as HTMLSelectElement;
  try {
    const b = await window.nexus.gitBranches(ws);
    sel.textContent = '';
    for (const br of b.branches) {
      const o = document.createElement('option');
      o.value = br;
      o.textContent = br + (br === b.current ? ' (current)' : '');
      sel.appendChild(o);
    }
    sel.value = b.current;
    ($('git-switch') as HTMLButtonElement).disabled = !b.ok || b.branches.length < 2;
  } catch (e) { $('git-branch-msg').textContent = 'could not list branches: ' + (e as Error).message; }
}


/**
 * @sps renderer.commitClicked
 * @params none
 * @what Commit every open change with the owner's message, after a confirming dialog (owner Q4). The message is cleared only when the commit worked.
 * @sideEffects May show a dialog; runs git over the bridge; mutates the DOM.
 * @returns {void}
 */
function commitClicked(): void {
  const ws = state.workspace;
  const box = $('git-commit-msg') as HTMLTextAreaElement;
  const msg = box.value.trim();
  const count = gitNow?.changes.length ?? 0;
  if (!ws || !count) return;
  if (!msg) { toast('Write in a few words what changed.', 'info'); box.focus(); return; }
  if (!window.confirm(`Commit ${count} change(s) on branch '${gitNow?.branch ?? '?'}' with message:\n\n${msg}`)) return;
  void gitDo($('git-commit-all') as HTMLButtonElement, 'Committed', 'The commit failed.', () => window.nexus.gitCommit(ws, msg)).then((ok) => { if (ok && box.value.trim() === msg) box.value = ''; });
}


/**
 * @sps renderer.switchBranchClicked
 * @params none
 * @what Owner Q10b (2026-12-11, FOUNDATION §4.3): check out the chosen branch after a confirming dialog. Main refuses with uncommitted changes or while agents run.
 * @sideEffects May show a dialog; runs git over the bridge; mutates the DOM.
 * @returns {void}
 */
function switchBranchClicked(): void {
  const ws = state.workspace;
  const target = ($('git-branch-select') as HTMLSelectElement).value;
  const here = gitNow?.branch ?? '?';
  if (!ws || !target) return;
  if (target === here) { $('git-branch-msg').textContent = `already on '${target}'`; return; }
  if (!window.confirm(`Switch from '${here}' to '${target}'?\n\nEvery agent working in this workspace will see the files of '${target}'. Refused if there are uncommitted changes or running agents.`)) return;
  void gitDo($('git-switch') as HTMLButtonElement, 'Switched', 'The branch was not switched.', () => window.nexus.gitSwitch(ws, target)).then((ok) => { if (ok) { $('git-switcher').classList.add('hidden'); void fillBranches(); } });
}


/**
 * @sps renderer.createBranchClicked
 * @params none
 * @what Owner Q10b: create a branch from the current one after a confirming dialog, and switch to it when that is ticked.
 * @sideEffects May show a dialog; runs git over the bridge; mutates the DOM.
 * @returns {void}
 */
function createBranchClicked(): void {
  const ws = state.workspace;
  const name = $('git-branch-name') as HTMLInputElement;
  const also = ($('git-branch-switchto') as HTMLInputElement).checked;
  const n = name.value.trim();
  if (!ws) return;
  if (!n) { $('git-branch-msg').textContent = 'enter a branch name'; name.focus(); return; }
  if (!window.confirm(`Create branch '${n}' from '${gitNow?.branch ?? 'HEAD'}'${also ? ' and switch to it' : ''}?`)) return;
  void gitDo($('git-branch-create') as HTMLButtonElement, 'Branch created', 'The branch was not created.', () => window.nexus.gitBranchCreate(ws, n, also)).then((ok) => { if (ok) { name.value = ''; void fillBranches(); } });
}


/**
 * @sps renderer.buildGitPanel
 * @params none
 * @what Build the parts of the GIT tab that stay: branch button with its switcher, commit box, answer of git, and the places for files and commits.
 * @sideEffects Mutates the DOM (#git-panel); registers listeners.
 * @returns {void}
 */
function buildGitPanel(): void {
  // @sps renderer.buildGitPanel.box
  // @what Create an element with an id.
  // @params {string} tag - Tag name.
  // @params {string} id - Its id.
  // @params {string} [cls] - Class attribute.
  // @params {string} [text] - Text content.
  // @sideEffects Creates a detached DOM element.
  // @returns {HTMLElement} The element.
  const box = (tag: string, id: string, cls = '', text?: string): HTMLElement => { const e = mkEl(tag, cls, text); e.id = id; return e; };
  const switcher = box('div', 'git-switcher', 'git-switcher hidden');
  const branch = mkBtn('', { icon: 'branch', id: 'git-branch', cls: 'git-branch', title: 'Switch to another branch or create one', click: () => {
    if (!switcher.classList.toggle('hidden')) void fillBranches();
  } });
  branch.append(box('span', 'git-branch-label', '', '?'), icon('chevron', 'small'));
  const top = mkEl('div', 'git-top');
  top.append(branch, mkBtn('', { icon: 'refresh', id: 'refresh-git', title: 'Read the state again', click: refreshGit }));
  const pick = mkEl('div', 'input-row');
  const sel = box('select', 'git-branch-select');
  sel.setAttribute('aria-label', 'Branch');
  pick.append(sel, mkBtn('Switch', { id: 'git-switch', title: 'Check out this branch. Refused while there are uncommitted changes or running agents; nothing is stashed or thrown away.', click: switchBranchClicked }));
  const name = box('input', 'git-branch-name') as HTMLInputElement;
  name.type = 'text';
  name.placeholder = 'new branch name';
  name.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') createBranchClicked(); });
  const make = mkEl('div', 'input-row');
  make.append(name, mkBtn('Create', { id: 'git-branch-create', click: createBranchClicked }));
  const also = mkEl('label', 'muted');
  const tick = box('input', 'git-branch-switchto') as HTMLInputElement;
  tick.type = 'checkbox';
  tick.checked = true;
  also.append(tick, 'switch to the new branch');
  switcher.append(pick, make, also, box('div', 'git-branch-msg', 'muted'), box('div', 'git-remotes', 'muted'));

  const msg = box('textarea', 'git-commit-msg') as HTMLTextAreaElement;
  msg.rows = 2;
  msg.placeholder = 'What changed? (Ctrl+Enter commits)';
  msg.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commitClicked(); } });
  const push = mkBtn('Push', { icon: 'up', id: 'git-push', title: 'Push the current branch to the configured remote. Git\'s network traffic is NOT filtered by Nexus (same disclosure as CLI agent traffic).', click: () => {
    const ws = state.workspace;
    if (!ws || !window.confirm('Push the current branch to the remote?\n\nGit\'s network traffic is NOT filtered by Nexus (the system git talks to the remote directly).')) return;
    void gitDo(push, 'Pushed', 'The push failed.', () => window.nexus.gitPush(ws));
  } });
  const row = mkEl('div', 'input-row');
  row.append(mkBtn('Commit', { id: 'git-commit-all', cls: 'primary grow', title: 'Save all open changes as a new version', click: commitClicked }), push);
  const commit = mkEl('div', 'git-commit');
  commit.append(msg, row, box('div', 'git-out', 'git-out hidden'));
  const body = box('div', 'git-body', 'hidden');
  body.append(top, switcher, commit, box('div', 'git-changes-head', 'insp-h', 'Changes'), box('div', 'git-changes'), mkEl('div', 'insp-h', 'Latest commits'), box('div', 'git-commits'));
  $('git-panel').replaceChildren(box('div', 'git-none'), body);
}


/** Agents whose whole conversation is unfolded in the conversations panel. */
const convOpen = new Set<string>();

/**
 * @sps renderer.saidBy
 * @what Collect what an agent said, and what you wrote to it, from its own chats and from the chat of a loop it worked in. Tool calls and status lines stay in the chat.
 * @params {string} name - The agent.
 * @sideEffects none
 * @returns {ChatMsg[]} Its messages, oldest first.
 */
function saidBy(name: string): ChatMsg[] {
  return state.chats.flatMap((c) => (state.transcripts.get(c.id) ?? []).filter((m) => !m.relay && !!m.text.trim()
    && (m.role === 'agent' ? (m.who ?? c.node) === name : m.role === 'user' && c.node === name)));
}


/**
 * @sps renderer.convNode
 * @what Show one agent in the conversations panel: who it is, what it handed on, and its latest answer; everything else it said unfolds on a click.
 * @params {NexusNodeLite} node - The agent.
 * @params {number} depth - Its depth in the tree (0 = top).
 * @sideEffects Creates detached DOM elements; the buttons open its chat or unfold its messages.
 * @returns {HTMLElement} The agent's block.
 */
function convNode(node: NexusNodeLite, depth: number): HTMLElement {
  const said = saidBy(node.name);
  const status = shownStatus(node.name);
  const wrap = mkEl('div', 'conv-node st-' + status);
  wrap.style.marginLeft = String(depth * 18) + 'px';
  const head = mkEl('div', 'conv-head');
  const chat = state.chats.filter((c) => c.node === node.name).pop() ?? state.chats.find((c) => c.id === state.loopChatId && said.length > 0);
  head.append(mkEl('span', 'dot ' + status), mkEl('strong', '', node.name), mkEl('span', 'muted', [runtimeLabel(node), node.role, said.length ? plural(said.length, 'message') : 'nothing said yet'].filter(Boolean).join(' · ')), mkEl('span', 'grow'));
  if (chat) head.appendChild(mkBtn('Open chat', { cls: 'link', click: () => { closeOverlay(); openChat(chat.id); } }));
  wrap.appendChild(head);
  for (const d of state.delegationRecords.filter((r) => r.from === node.name).slice(-6)) wrap.appendChild(mkEl('div', 'conv-deleg st-' + d.status, `→ ${d.to}: ${d.kind}, ${d.status}`));
  if (!said.length) return wrap;
  const open = convOpen.has(node.name);
  const last = said.filter((m) => m.role === 'agent').pop() ?? said[said.length - 1];
  const long = last.text.length > 420 || last.text.split('\n').length > 6;
  for (const m of open ? said.slice(-60) : [last]) {
    wrap.appendChild(richText('conv-msg' + (m.role === 'user' ? ' is-you' : '') + (!open && long ? ' is-clipped' : ''), m.text));
  }
  if (long || said.length > 1) {
    wrap.appendChild(mkBtn(open ? 'Show less' : said.length > 1 ? `Show all ${said.length} messages` : 'Show all', { cls: 'link', click: () => {
      if (open) convOpen.delete(node.name); else convOpen.add(node.name);
      renderConvTree();
    } }));
  }
  return wrap;
}


/**
 * @sps renderer.renderConvTree
 * @what Render the tree-rendered multi-agent conversation (owner Q4, FOUNDATION §4.1): every agent below the one it works for, with its latest answer and the tasks it handed on. An answer you are reading stays in place when the panel is refreshed.
 * @params none
 * @sideEffects Mutates the DOM (#conv-tree).
 * @returns {void}
 */
function renderConvTree(): void {
  const box = $('conv-tree');
  const nodes = state.doc?.nodes ?? [];
  if (!nodes.length) { box.replaceChildren(emptyState('tree', 'No agent tree loaded', 'Choose a tree to see the conversation of its agents.', [mkBtn('Choose a tree', { click: () => openOverlay('trees') })])); return; }
  // @sps renderer.renderConvTree.below
  // @what Show an agent and everyone below it.
  // @params {NexusNodeLite} node - The agent.
  // @params {number} depth - Its depth.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement[]} The blocks, in tree order.
  const below = (node: NexusNodeLite, depth: number): HTMLElement[] =>
    [convNode(node, depth), ...nodes.filter((x) => x.parent === node.name).flatMap((x) => below(x, depth + 1))];
  const spoken = nodes.some((n) => saidBy(n.name).length > 0);
  box.replaceChildren(...(spoken ? [] : [mkEl('p', 'muted', 'Nobody has said anything yet. Once agents work, everything they say appears here, sorted by who works for whom.')]),
    ...nodes.filter((n) => !n.parent).flatMap((n) => below(n, 0)));
}


/**
 * @sps renderer.refreshGit
 * @params none
 * @what Fetch and render git status for the current workspace.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshGit(): void {
  const ws = state.workspace;
  if (!ws) { renderGit(null); return; }
  window.nexus.gitStatus(ws).then((s) => {
    if (ws !== state.workspace) return;
    state.branch = s.isRepo ? (s.branch ?? null) : null;
    renderGit(s);
    renderAll();
  }).catch((e: Error) => { $('git-none').textContent = 'git status failed: ' + e.message; });
}


/**
 * @sps renderer.refreshGitRecovery
 * @params none
 * @what Run a read-only mismatch analysis on the workspace and render the findings.
 * @sideEffects Invokes the preload bridge; mutates the DOM (#git-recovery).
 * @returns {void}
 */
function refreshGitRecovery(): void {
  const ws = state.workspace;
  if (!ws) return;
  const box = $('git-recovery');
  box.textContent = 'checking…';
  window.nexus.gitAnalyze(ws).then((findings) => {
    renderGitRecovery(ws, findings);
  }).catch((e: Error) => { box.textContent = e.message; });
}


/**
 * @sps renderer.renderGitRecovery
 * @what Render mismatch findings with guided fix buttons. Destructive
 * fixes (none are auto-offered today) require a second confirming click.
 * @params {string} ws - Workspace directory (for fix execution).
 * @params {RecoveryFindingLite[]} findings - Detected findings.
 * @sideEffects Mutates the DOM (#git-recovery); wires fix buttons to IPC.
 * @returns {void}
 */
function renderGitRecovery(ws: string, findings: RecoveryFindingLite[]): void {
  const box = $('git-recovery');
  box.textContent = '';
  if (!findings.length) { box.append(mkPill('all good', 'ok'), ' The repository is in order.'); return; }
  for (const f of findings) {
    const row = mkEl('div', 'recovery-row');
    row.append(mkPill(f.severity === 'error' ? 'broken' : f.severity === 'warn' ? 'check this' : 'good to know', f.severity === 'error' ? 'err' : f.severity === 'warn' ? 'warn' : 'info'), mkEl('div', '', f.detail));
    if (f.fix.guidance) row.appendChild(mkEl('div', 'recovery-guidance', f.fix.guidance));
    if (f.fix.command.length) {
      const btn = mkBtn(f.fix.label, { click: () => {
        if (f.fix.destructive && btn.dataset.confirmed !== '1') {
          btn.dataset.confirmed = '1';
          btn.textContent = 'Confirm? (destructive)';
          return;
        }
        void window.nexus.gitRecover(ws, f.kind, f.fix.params ?? {}).then((res) => {
          if (res.ok) { toast('Fixed: ' + f.fix.label, 'ok'); refreshGitRecovery(); refreshGit(); } else row.appendChild(mkEl('div', 'recovery-guidance', `fix failed: ${res.error}`));
        });
      } });
      row.appendChild(btn);
    }
    box.appendChild(row);
  }
}


/**
 * @sps renderer.refreshWorktrees
 * @params none
 * @what Fetch and render the workspace's worktree list.
 * @sideEffects Invokes the preload bridge; mutates the DOM via renderWorktrees.
 * @returns {void}
 */
function refreshWorktrees(): void {
  const ws = state.workspace;
  if (!ws) { renderWorktrees(); return; }
  window.nexus.worktreeList(ws).then((list) => {
    if (ws !== state.workspace) return;
    state.worktrees = list;
    renderWorktrees();
  }).catch((e: Error) => { $('worktree-panel').textContent = 'could not list worktrees: ' + e.message; });
}


/**
 * @sps renderer.worktreeNameOf
 * @what Derive the task name from a worktree entry (nexus-<name> branch or path basename).
 * @params {WorktreeLite} wt - Worktree entry.
 * @sideEffects none
 * @returns {string} Task name.
 */
function worktreeNameOf(wt: WorktreeLite): string {
  if (wt.branch && wt.branch.startsWith('nexus-')) return wt.branch.slice('nexus-'.length);
  return wt.path.split(/[\\/]/).pop() ?? wt.path;
}


/**
 * @sps renderer.removeWorktree
 * @what Delete a worktree's folder after a question that names the work in it that would be lost.
 * @params {string} ws - The project folder.
 * @params {WorktreeLite} wt - The worktree.
 * @params {string} name - Its name.
 * @sideEffects Asks; runs git over the bridge; mutates the DOM; shows a toast.
 * @returns {Promise<void>} Resolves when it is removed, kept, or the failure is shown.
 */
async function removeWorktree(ws: string, wt: WorktreeLite, name: string): Promise<void> {
  try {
    const open = (await window.nexus.gitStatus(wt.path)).changes?.length ?? 0;
    const lost = open ? ` ${plural(open, 'file')} in it ${open === 1 ? 'is' : 'are'} not committed and will be lost.` : ' Nothing in it is uncommitted.';
    if (!window.confirm(`Remove worktree '${name}'? Its folder is deleted.${lost} The branch ${wt.branch ?? ''} with its commits stays.`)) return;
    const r = await window.nexus.worktreeRemove(ws, name);
    if (r.ok) toast(`Worktree ${name} removed.`, 'ok');
    else tell('worktree remove failed: ' + (r.error ?? 'unknown'), 'err');
    refreshWorktrees();
  } catch (e) { tell('worktree remove failed: ' + (e as Error).message, 'err'); }
}


/**
 * @sps renderer.renderWorktrees
 * @params none
 * @what Render the worktree panel: one card per copy of the project with its branch, its folder, the agents that work in it, and Open/Remove. The project folder itself, always git's first entry, cannot be removed.
 * @sideEffects Mutates the DOM (#worktree-panel); remove buttons confirm, disable until the IPC settles, and report a failed removal.
 * @returns {void}
 */
function renderWorktrees(): void {
  const panel = $('worktree-panel');
  const ws = state.workspace;
  if (!ws) { panel.replaceChildren(emptyState('folder', 'No project open', 'A worktree is a second copy of a project on its own branch, so that agents do not get in each other\'s way.', [openFolderBtn()])); return; }
  if (!state.worktrees.length) { panel.replaceChildren(emptyState('branch', 'Not a git repository', 'Worktrees need version history. The Git tab can start one.', [mkBtn('Open the Git tab', { click: () => { closeOverlay(); setTab('git'); } })])); return; }
  const grid = mkEl('div', 'wt-grid');
  state.worktrees.forEach((wt, i) => {
    const name = i ? worktreeNameOf(wt) : 'The project folder';
    const card = mkEl('div', 'card wt-card');
    const path = mkEl('div', 'wt-path muted', wt.path);
    path.title = wt.path;
    const users = (state.doc?.nodes ?? []).filter((n) => n.worktree && n.worktree === wt.branch).map((n) => n.name);
    card.append(mkEl('h3', '', name), path);
    const chips = mkEl('div', 'chips');
    if (wt.branch) chips.appendChild(mkEl('span', 'chip', '⎇ ' + wt.branch));
    for (const u of users) chips.appendChild(mkPill(u + ' works here', 'info'));
    if (chips.childElementCount) card.appendChild(chips);
    const row = mkEl('div', 'rt-actions');
    row.appendChild(mkBtn('Open folder', { icon: 'folder', click: () => { void window.nexus.filesReveal(wt.path).catch((e: Error) => tell(e.message, 'err')); } }));
    if (i) {
      const btn = mkBtn('Remove', { icon: 'trash', click: () => { btn.disabled = true; void removeWorktree(ws, wt, name).finally(() => { btn.disabled = false; }); } });
      row.appendChild(btn);
    }
    card.appendChild(row);
    grid.appendChild(card);
  });
  panel.replaceChildren(grid);
}


/**
 * @sps renderer.createWorktreeClicked
 * @params none
 * @what Create a worktree with the name typed in the worktree panel.
 * @sideEffects Runs git over the bridge; mutates the DOM; shows a toast.
 * @returns {void}
 */
function createWorktreeClicked(): void {
  const input = $('worktree-name') as HTMLInputElement;
  const name = input.value.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 64);
  if (!state.workspace) { needFolder('worktrees live in a git repository'); return; }
  if (!name) { toast('Give the worktree a name, for example the task it is for.', 'info'); input.focus(); return; }
  void window.nexus.worktreeCreate(state.workspace, name).then((r) => {
    if (r.ok) { input.value = ''; toast(`Worktree ${name} created on branch ${r.branch ?? ''}.`, 'ok'); } else tell('worktree create failed: ' + (r.error ?? 'unknown'), 'err');
    refreshWorktrees();
  }).catch((e: Error) => tell('worktree create failed: ' + e.message, 'err'));
}


/**
 * @sps renderer.wireGit
 * @params none
 * @what Build the GIT tab and connect it, the repository check, and the worktree panel.
 * @sideEffects Mutates the DOM; registers listeners.
 * @returns {void}
 */
function wireGit(): void {
  buildGitPanel();
  renderGit(null);
  $('git-recovery-check').addEventListener('click', refreshGitRecovery);
  $('worktree-create').addEventListener('click', createWorktreeClicked);
  $('worktree-name').addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') createWorktreeClicked(); });
}
