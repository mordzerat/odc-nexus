/**
 * @file renderer-skills.ts — SKILLS and HELP panels.
 */

/**
 * @sps renderer.skillsMsg
 * @what Show a message inside the Skills panel.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#skills-msg).
 * @returns {void}
 */
function skillsMsg(text: string): void {
  $('skills-msg').textContent = text;
}


/**
 * @sps renderer.refreshSkills
 * @params none
 * @what Fetch and render the skills and plugins lists.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshSkills(): void {
  Promise.all([window.nexus.skillsList(), window.nexus.pluginsList()]).then(([sk, pl]) => {
    state.skills = sk;
    state.plugins = pl;
    for (const id of [...state.enabledSkills]) if (!sk.some((s) => s.id === id)) state.enabledSkills.delete(id);
    renderSkills();
  }).catch((e: Error) => skillsMsg(e.message));
}


/**
 * @sps renderer.setSkill
 * @what Switch a skill on or off for the sessions started from now on. The choice is kept for the next start of the app.
 * @params {SkillLite} s - The skill.
 * @params {boolean} on - True to switch it on.
 * @sideEffects Mutates state; writes the choice to the window's local storage; shows a toast.
 * @returns {void}
 */
function setSkill(s: SkillLite, on: boolean): void {
  if (on) state.enabledSkills.add(s.id);
  else state.enabledSkills.delete(s.id);
  remember('skills', state.enabledSkills.size ? [...state.enabledSkills].join('\n') : null);
  toast(on ? `Agents that start from now on get “${s.name}”.` : `“${s.name}” is off.`, 'ok');
}


/**
 * @sps renderer.wireSkills
 * @params none
 * @what Wire the Skills panel: skill create, plugin install; bring back the skills that were on last time.
 * @sideEffects Registers DOM listeners; mutates state; invokes the preload bridge.
 * @returns {void}
 */
function wireSkills(): void {
  for (const id of remembered('skills', '').split('\n')) if (id) state.enabledSkills.add(id);
  $('skill-create').addEventListener('click', () => {
    const name = $('skill-name') as HTMLInputElement;
    const desc = $('skill-desc') as HTMLInputElement;
    const body = $('skill-body') as HTMLTextAreaElement;
    if (!name.value.trim() || !body.value.trim()) { skillsMsg('A skill needs a name and instructions.'); (name.value.trim() ? body : name).focus(); return; }
    void window.nexus.skillsCreate(name.value.trim(), desc.value, body.value)
      .then((s) => {
        for (const f of [name, desc, body]) f.value = '';
        skillsMsg('');
        setSkill(s, true);
        refreshSkills();
      })
      .catch((e: Error) => skillsMsg(e.message));
  });
  $('plugin-install').addEventListener('click', () => {
    const json = $('plugin-json') as HTMLTextAreaElement;
    if (!json.value.trim()) { json.focus(); return; }
    void window.nexus.pluginsInstall(json.value.trim()).then((p) => {
      json.value = '';
      skillsMsg('');
      toast(`Plugin ${p.manifest.name} installed.`, 'ok');
      refreshSkills();
    }).catch((e: Error) => skillsMsg('The plugin was not installed: ' + e.message));
  });
}


/**
 * @sps renderer.renderSkills
 * @params none
 * @what Render skill rows (switch, what it is for, remove) and
 *       plugin rows (version, shipped skills, remove).
 * @sideEffects Mutates the DOM (#skill-list, #plugin-list).
 * @returns {void}
 */
function renderSkills(): void {
  // @sps renderer.renderSkills.row
  // @what Build one row: an optional switch, a name with a line below it, and a remove button.
  // @params {HTMLElement | null} lead - The switch.
  // @params {string} name - The name.
  // @params {string} text - The line below.
  // @params {(() => Promise<unknown>) | null} remove - Removes it; null when it cannot be removed.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement} The row.
  const row = (lead: HTMLElement | null, name: string, text: string, remove: (() => Promise<unknown>) | null): HTMLElement => {
    const el = mkEl('div', 'auto-row');
    const label = mkEl('span', 'auto-text');
    label.append(mkEl('b', '', name), mkEl('div', 'muted', text));
    if (lead) el.appendChild(lead);
    el.appendChild(label);
    if (remove) el.appendChild(mkBtn('', { icon: 'trash', title: 'Remove', click: () => {
      if (window.confirm(`Remove '${name}'?`)) void remove().then(() => { skillsMsg(''); refreshSkills(); }).catch((e: Error) => skillsMsg(e.message));
    } }));
    return el;
  };
  $('skill-list').replaceChildren(...state.skills.map((s) => {
    const el = row(mkSwitch('', state.enabledSkills.has(s.id), `Give agents “${s.name}” when they start`, (on) => setSkill(s, on)), s.name, s.description || s.body.slice(0, 90),
      s.builtin ? null : () => { state.enabledSkills.delete(s.id); return window.nexus.skillsRemove(s.id); });
    el.title = s.body;
    return el;
  }));
  $('plugin-list').replaceChildren(...state.plugins.map((p) => row(null, `${p.manifest.name} ${p.manifest.version}`,
    [p.manifest.description, p.manifest.skills?.length ? 'Skills: ' + p.manifest.skills.map((s) => s.name).join(', ') : ''].filter(Boolean).join(' '),
    () => window.nexus.pluginsRemove(p.manifest.id))));
  if (!state.plugins.length) $('plugin-list').textContent = 'None installed.';
}


/**
 * @sps renderer.renderHelp
 * @params none
 * @what Build the help: four first steps with the buttons to do them, how chats, loops and trees work, what each kind of
 *       agent may do, the keyboard shortcuts, what is sent where, and the copyright and license.
 * @sideEffects Mutates the DOM (#help-content).
 * @returns {void}
 */
function renderHelp(): void {
  // @sps renderer.renderHelp.step
  // @what Build one of the first steps.
  // @params {number} no - Its number.
  // @params {string} title - What to do.
  // @params {string} text - Why, in one or two sentences.
  // @params {HTMLButtonElement} button - The button that does it.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement} The step.
  const step = (no: number, title: string, text: string, button: HTMLButtonElement): HTMLElement => {
    const box = mkEl('div', 'card help-step');
    const head = mkEl('h4', '');
    head.append(mkEl('i', '', String(no)), title);
    box.append(head, mkEl('p', '', text), button);
    return box;
  };
  // @sps renderer.renderHelp.go
  // @what Build a button that leaves the window for a tab of the right side.
  // @params {string} label - Its text.
  // @params {RailTab} tab - The tab.
  // @sideEffects Creates a detached DOM element.
  // @returns {HTMLButtonElement} The button.
  const go = (label: string, tab: RailTab): HTMLButtonElement => mkBtn(label, { click: () => { closeOverlay(); setTab(tab); } });
  // @sps renderer.renderHelp.card
  // @what Build one topic. In its lines, **bold** and lists work as in notes.
  // @params {string} name - Icon.
  // @params {string} title - Heading.
  // @params {string} text - The text.
  // @params {HTMLElement[]} more - Elements below the text.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement} The card.
  const card = (name: string, title: string, text: string, ...more: HTMLElement[]): HTMLElement => {
    const box = mkEl('div', 'card');
    const head = mkEl('h3', '');
    head.append(icon(name), title);
    const body = mkEl('div', 'rich');
    renderNoteBlocks(coreNotes.parseNotes(text), body);
    box.append(head, body, ...more);
    return box;
  };
  const steps = mkEl('div', 'help-steps');
  steps.append(
    step(1, 'Open your project', 'The folder your agents work in. An empty one is fine.', openFolderBtn()),
    step(2, 'Check a runtime', 'Agents run on a model of this computer: Strata, Ollama, LM Studio or another. Claude Code, Codex and others run only where you choose them.', go('Open Settings', 'settings')),
    step(3, 'Choose a tree', 'A tree is a team: who does what, in which order. 20 are ready.', mkBtn('Choose a tree', { click: () => openOverlay('trees') })),
    step(4, 'Put it to work', 'Give the team a goal and run it in a loop, or chat with one agent.', go('Open the Loop tab', 'loop')),
  );
  const keys = mkEl('div', 'help-keys');
  // Two pairs per row; the panels' own shortcuts are in the list at the left.
  for (const [key, what] of [['Alt+A', 'Agent'], ['Ctrl+F', 'Find an agent'], ['Alt+O', 'Loop'], ['Ctrl+wheel', 'Zoom'], ['Alt+G', 'Git'], ['Enter', 'Send'], ['Alt+S', 'Settings'], ['Shift+Enter', 'New line'], ['Esc', 'Close']]) keys.append(mkEl('kbd', '', key), mkEl('span', '', what));
  const cards = mkEl('div', 'help-cols');
  cards.append(
    card('loop', 'Loops', `One **pass**: the top agent plans, its sub-agents work in order, the tree's checks run, and the top agent sums up and says what comes next. The next pass goes on from there.
- **Agents may** decides what they can touch: text only, read files, or edit files and run commands. A reviewer never edits.
- It ends after its passes or when you press Stop, or waits for you if it may pause. **Continue** goes on, with your note.
- Only you can mark a goal as met.`),
    card('chat', 'Chat', `Click an agent, write, press Send. The first message opens its session.
- **On Strata** the agent has its own tools: it looks things up on the web, changes files and runs commands. Risky steps ask you first; **Permissions** decides about the rest.
- Claude Code, Codex and opencode start a **new conversation with every message** and know only that message. **Resume** goes on with an earlier one. Servers remember the chat while their session is open.
- **Relay to sub-agents** passes the answer on through the tree and brings back one report.
- **Delegate** hands one task to one other agent.`),
    card('tool', 'What agents can do in a loop', `- **Strata**: its own tools, also the web. Nexus refuses what reaches outside the project, publishes something or needs administrator rights.
- **Claude Code**: its own tools, also the web, with its own permission rules.
- **Codex**: its own tools in its own sandbox.
- **Other model servers**: list, read, search and write files in the project, run the project's tests and scripts, look at git.
- **Others** only write text.

Nexus itself never commits, pushes, publishes or buys anything.`),
    card('tree', 'Your own trees', `Change a ready-made tree or start a new one: add agents, write their instructions, and move them into the order they should work in. Save keeps it as a \`.nexus\` file.
- **Must convince** makes one agent draft and another object until they agree.
- Lines like \`# gate: npm test\` at the top of the file are checks that run after every pass.
- Changes to a saved tree count from the next pass.`),
    card('globe', 'What is sent where', `Nothing goes out until you press **Send**, **Delegate** or **Run loop**, or switch on a trigger.
- Command-line agents send project data to their own providers. That traffic is **NOT filtered by Nexus**, and neither is git's when you push.
- What Nexus sends itself, to servers and connections, is checked for secrets and local paths first.
- What Strata's agent looks up on the web goes out from Strata, not through that check.
- For sensitive work use a model on this computer.

Nexus keeps everything in its own folder: copy it, and your boards and settings move along.`),
    card('grid', 'Keyboard', '', keys),
    card('info', 'About ODC Nexus', `Copyright (C) 2026 mordzerat. Free software under the **GNU Affero General Public License, version 3**, without any warranty.
- You may use it for anything, change it and pass it on.
- Who gives a changed version to others, or runs one for them over a network, must offer them its source under the same license.
- The full text is in the files \`LICENSE\` and \`NOTICE.md\` that come with the program.`),
  );
  $('help-content').replaceChildren(steps, cards);
}
