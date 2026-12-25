/**
 * @file renderer-chat.ts — Chat: the list and tabs of open chats, transcripts, sending and delegating,
 * session start/stop/resume, the relay timeline, and the files a session changed.
 */

/**
 * @sps renderer.chatState
 * @what Say what a chat is doing right now: the class of its status dot and a word for it.
 * @params {ChatEntry} c - The chat.
 * @sideEffects none
 * @returns {{dot: string, text: string}} Dot class and word.
 */
function chatState(c: ChatEntry): { dot: string; text: string } {
  if (c.id === state.loopChatId) {
    if (loopMode() === 'busy') return { dot: 'running', text: 'loop running' };
    return loopAsks() ? { dot: 'waiting', text: 'waiting for you' } : { dot: 'idle', text: 'loop ended' };
  }
  if (c.sessionId === null) return { dot: 'idle', text: 'ended' };
  if (openAsk(c.id)) return { dot: 'waiting', text: 'waiting for you' };
  return state.busy.has(c.sessionId) ? { dot: 'running', text: 'working' } : { dot: 'open', text: 'ready' };
}


/**
 * @sps renderer.chatName
 * @what Name a chat: its agent, or the loop it belongs to.
 * @params {ChatEntry} c - The chat.
 * @sideEffects none
 * @returns {string} The name.
 */
function chatName(c: ChatEntry): string {
  return c.id === state.loopChatId ? `Loop · ${c.node}` : c.node;
}


/**
 * @sps renderer.openChat
 * @what Show a chat and select the agent it belongs to, so that the tree, the side panel and the chat always talk about the same agent.
 * @params {number} id - Chat id.
 * @sideEffects Mutates state; re-renders.
 * @returns {void}
 */
function openChat(id: number): void {
  const chat = state.chats.find((c) => c.id === id);
  if (!chat) return;
  state.activeChat = id;
  if (state.doc?.nodes.some((n) => n.name === chat.node)) state.selected = chat.node;
  renderAll();
}


/**
 * @sps renderer.closeChat
 * @what Close a chat's tab. A session that is at work goes on; one that only waits for a message is closed with its tab, because nobody could reach it any more.
 * @params {ChatEntry} c - The chat.
 * @sideEffects Mutates state; may stop a waiting session over the bridge; re-renders.
 * @returns {void}
 */
function closeChat(c: ChatEntry): void {
  const at = state.chats.findIndex((x) => x.id === c.id);
  state.chats = state.chats.filter((x) => x.id !== c.id);
  state.transcripts.delete(c.id);
  if (c.sessionId !== null) {
    state.sessionChat.delete(c.sessionId);
    if (state.openSessions.has(c.sessionId) && !state.busy.has(c.sessionId)) window.nexus.stopAgent(c.sessionId);
  }
  if (state.activeChat !== c.id) { renderAll(); return; }
  state.activeChat = null;
  const next = state.chats[Math.min(at, state.chats.length - 1)];
  if (next) openChat(next.id);
  else renderAll();
}


/**
 * @sps renderer.newChat
 * @params none
 * @what Clear the way for a new conversation with the selected agent: no chat is open, so the next Send opens a new session. Starts and sends nothing.
 * @sideEffects Mutates state.activeChat; re-renders; focuses the message box.
 * @returns {void}
 */
function newChat(): void {
  state.activeChat = null;
  renderAll();
  $('chat-input').focus();
}


/**
 * @sps renderer.renderChats
 * @params none
 * @what Render the left-rail chat list; clicking a chat shows it and selects its agent.
 * @sideEffects Mutates the DOM (#chat-list).
 * @returns {void}
 */
function renderChats(): void {
  const list = $('chat-list');
  list.textContent = '';
  if (!state.chats.length) { list.appendChild(mkEl('div', 'muted', 'no chats yet')); return; }
  for (const c of state.chats) {
    const st = chatState(c);
    const row = mkEl('div', 'chat-row' + (c.id === state.activeChat ? ' selected' : ''));
    row.title = `${chatName(c)} on ${c.runtime}: ${st.text}`;
    row.append(mkEl('span', 'dot ' + st.dot), mkEl('span', 'chat-name', chatName(c)), mkEl('span', 'muted', st.text));
    row.addEventListener('click', () => openChat(c.id));
    list.appendChild(row);
  }
}


/**
 * @sps renderer.renderChatTabs
 * @params none
 * @what Render the tab strip under the chat: one tab per open chat with its status dot and a close button, and "+" for a new conversation with the selected agent (starts nothing by itself).
 * @sideEffects Mutates the DOM (#chat-tabs).
 * @returns {void}
 */
function renderChatTabs(): void {
  const bar = $('chat-tabs');
  bar.textContent = '';
  for (const c of state.chats) {
    const st = chatState(c);
    const tab = mkEl('div', 'ctab' + (c.id === state.activeChat ? ' active' : ''));
    tab.title = `${chatName(c)} on ${c.runtime}: ${st.text}`;
    const close = mkEl('button', 'ctab-close', '×') as HTMLButtonElement;
    close.type = 'button';
    close.title = st.dot === 'running' ? 'Close this tab. The agent goes on working; its card and "Stop all" can still stop it.' : 'Close this chat';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeChat(c); });
    tab.append(mkEl('span', 'dot ' + st.dot), mkEl('span', 'ctab-name', chatName(c)), close);
    tab.addEventListener('click', () => openChat(c.id));
    bar.appendChild(tab);
  }
  const add = mkEl('button', 'ctab-add', '+') as HTMLButtonElement;
  add.type = 'button';
  add.id = 'chat-tabs-add';
  add.title = `New chat with ${state.selected ?? 'the selected agent'}. Nothing starts until you send a message.`;
  add.addEventListener('click', newChat);
  bar.appendChild(add);
}


/**
 * @sps renderer.renderWorkspaceList
 * @params none
 * @what Render the left-rail list of the project folders opened since the start; a click switches to one.
 * @sideEffects Mutates the DOM (#workspace-list).
 * @returns {void}
 */
function renderWorkspaceList(): void {
  const list = $('workspace-list');
  list.textContent = '';
  for (const w of state.workspaces) {
    const row = mkEl('div', 'ws-row' + (w === state.workspace ? ' selected' : ''));
    row.title = w;
    row.append(icon('folder', 'small'), mkEl('span', 'ws-name', w.split(/[\\/]/).pop() || w));
    row.addEventListener('click', () => { if (w !== state.workspace) useWorkspace(w); });
    list.appendChild(row);
  }
}


/**
 * @sps renderer.appendMessage
 * @what Append a message to a chat's transcript and re-render if it is on screen.
 * @params {number} chatId - Target chat id.
 * @params {'user' | 'agent' | 'system'} role - Message role.
 * @params {string} text - Message text.
 * @params {DeliveredFile[]} [files] - Files the session changed (Strata-style file delivery).
 * @params {string} [who] - Agent that wrote it.
 * @sideEffects Mutates transcripts and the DOM (#chat-messages) when active.
 * @returns {void}
 */
function appendMessage(chatId: number, role: 'user' | 'agent' | 'system', text: string, files?: DeliveredFile[], who?: string): void {
  if (!state.transcripts.has(chatId)) state.transcripts.set(chatId, []);
  // Guard: a transcript entry with missing text must never render as the
  // literal word "undefined" in a chat (owner bug report, 2026-12-09).
  state.transcripts.get(chatId)!.push({ role, text: text ?? '', files, who });
  if (chatId === (state.activeChat ?? -1)) renderMessages();
}


/** Chat id shown by the previous renderMessages call (a chat switch always scrolls to the bottom). */
let lastRenderedChat: number | null = null;
/** Pending coalesced re-render (0 = none). */
let renderMessagesTimer = 0;

/**
 * @sps renderer.renderMessagesSoon
 * @what Re-render the message list at most about 16 times a second: streamed text and tool events arrive far faster than anyone reads, and each render rebuilds the whole list.
 * @params none
 * @sideEffects Schedules renderMessages.
 * @returns {void}
 */
function renderMessagesSoon(): void {
  if (renderMessagesTimer) return;
  renderMessagesTimer = window.setTimeout(() => { renderMessagesTimer = 0; renderMessages(); }, 60);
}


/**
 * @sps renderer.emptyChat
 * @params none
 * @what Build what an empty chat shows: the first step when no project is open, else what a message to the selected agent will do, with a shortcut to the loop.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLElement} The placeholder.
 */
function emptyChat(): HTMLElement {
  const trees = mkBtn('Choose a tree', { icon: 'tree', click: () => openOverlay('trees') });
  if (!state.workspace) {
    return emptyState('spark', 'Get started', 'Open the folder your agents should work in. Then write to one agent, or give the whole tree a goal and run it as a loop.',
      [openFolderBtn(), trees, findModelsBtn(), mkBtn('How it works', { icon: 'help', click: () => openOverlay('help') })]);
  }
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  if (!node) return emptyState('agent', 'No agent selected', 'Click an agent in the tree to talk to it.', [trees]);
  const rt = effectiveNodeRuntime(node);
  const kids = (state.doc?.nodes ?? []).filter((n) => n.parent === node.name).length;
  const relays = ($('relay-toggle') as HTMLInputElement).checked;
  const tools = optsFor(node.name).permission === 'chat' ? undefined : state.effective.find((e) => e.id === rt)?.agentTools;
  const words = runtimeUsable(rt)
    ? `Your message opens a session on ${rt}.` + (tools ? ` It can ${coreLoopTools.agentAbilities(tools)}.` : '') + (!kids ? '' : relays ? ` The answer then goes through its ${plural(kids, 'sub-agent')}, and their report comes back here.` : ' Its sub-agents are left out (relay is off).')
    : rt === coreRegistry.DEFAULT_RUNTIME_TOKEN ? 'No local runtime is ready. Start one, or choose a runtime above.' : `${rt} is ${runtimeState(rt).text}. Start it, or choose another runtime above.`;
  return emptyState('chat', 'Write to ' + node.name, words, [...(needsLocalModel() ? [findModelsBtn('primary')] : []), mkBtn('Run the tree as a loop', { icon: 'loop', click: () => { setTab('loop'); $('loop-objective').focus(); } })]);
}


/**
 * @sps renderer.fileCard
 * @what Build the card that lists the files a session changed, each with Open, Changes and Reveal.
 * @params {DeliveredFile[]} files - The files.
 * @sideEffects Creates detached DOM elements; the buttons open a file, its folder, or its changes in the Git tab.
 * @returns {HTMLElement} The card.
 */
function fileCard(files: DeliveredFile[]): HTMLElement {
  const box = mkEl('div', 'msg-files');
  for (const f of files) {
    const row = mkEl('div', 'msg-file');
    const label = mkEl('span', '', f.name);
    label.title = f.path;
    row.append(icon('text'), label,
      mkBtn('Open', { cls: 'quiet', click: () => {
        void window.nexus.filesOpen(f.path, state.workspace || undefined).then((r) => { if (!r.ok) tell(r.error ?? 'could not open the file'); })
          .catch((e: Error) => tell(e.message, 'err'));
      } }),
      mkBtn('Changes', { cls: 'quiet', title: 'Show what changed in it', click: () => showChange(f) }),
      mkBtn('', { icon: 'folder', title: 'Show it in its folder', click: () => { void window.nexus.filesReveal(f.path).catch((e: Error) => tell(e.message, 'err')); } }));
    box.appendChild(row);
  }
  return box;
}


/**
 * @sps renderer.renderMessages
 * @params none
 * @what Render the active chat's transcript. An agent's text is shown formatted (headings, lists, code, tables) and carries a "→ card" button; your own text and system lines stay as written. Scrolls to the bottom only when the reader was within 40px of it before the render (or the active chat changed).
 * @sideEffects Mutates the DOM (#chat-messages) and its scroll position; updates lastRenderedChat.
 * @returns {void}
 */
function renderMessages(): void {
  const box = $('chat-messages');
  const chatId = state.activeChat ?? -1;
  // Follow the stream only when the reader was already near the bottom (or switched chats);
  // otherwise keep their scroll position so they can read back while output streams.
  const stick = chatId !== lastRenderedChat || box.scrollHeight - box.scrollTop - box.clientHeight <= 40;
  const prevTop = box.scrollTop;
  lastRenderedChat = chatId;
  box.textContent = '';
  const msgs = state.transcripts.get(chatId) ?? [];
  for (const m of msgs) {
    if (m.relay) { box.appendChild(renderRelayEntry(m)); continue; }
    if (m.ask) { box.appendChild(askCard(m.ask, m.who ?? 'The agent')); continue; }
    const row = mkEl('div', 'msg msg-' + m.role);
    if (m.role !== 'system') row.appendChild(mkEl('span', 'msg-role', m.role === 'user' ? 'You' : m.who || 'agent'));
    const body = mkEl('div', 'msg-text');
    if (m.role === 'agent') { body.classList.add('rich'); renderNoteBlocks(coreNotes.parseNotes(m.text), body); } else body.textContent = m.text;
    if (m.files) body.appendChild(fileCard(m.files));
    row.appendChild(body);
    if (m.role === 'agent') row.appendChild(mkBtn('→ card', { cls: 'msg-convert quiet', title: 'Make a board card of this answer (its checklist lines become checklist items)', click: () => convertToCard(m.text) }));
    box.appendChild(row);
  }
  const chat = state.chats.find((c) => c.id === state.activeChat);
  if (!msgs.length || (!chat && !msgs.some((m) => m.role !== 'system'))) box.appendChild(emptyChat());
  else if (chat && chat.sessionId !== null && state.busy.has(chat.sessionId) && !openAsk(chat.id)) {
    const wait = mkEl('div', 'msg-wait');
    wait.append(mkEl('i', ''), mkEl('i', ''), mkEl('i', ''), mkEl('span', 'muted', `${chat.node} is working`));
    box.appendChild(wait);
  }
  box.scrollTop = stick ? box.scrollHeight : prevTop;
}


/**
 * @sps renderer.renderChatHead
 * @params none
 * @what Show which chat is open, on which runtime, and what it is doing.
 * @sideEffects Mutates the DOM (#chat-title).
 * @returns {void}
 */
function renderChatHead(): void {
  const head = $('chat-title');
  const chat = state.chats.find((c) => c.id === state.activeChat);
  head.textContent = '';
  if (!chat) { head.textContent = state.selected ? `${state.selected} — no chat yet` : 'Chat — no chat selected'; return; }
  const st = chatState(chat);
  head.append(mkEl('span', 'dot ' + st.dot), mkEl('span', 'chat-title-name', chatName(chat)), mkEl('span', 'muted', `${chat.runtime} · ${st.text}`));
}


/**
 * @sps renderer.renderChatOptions
 * @params none
 * @what Show the agent's reasoning, permission and token choices, the warning that belongs to "Auto", the relay switch only for an agent that has sub-agents, and in the message box what a message does here: speak to the agent, or answer the loop.
 * @sideEffects Mutates the DOM pickers and the message box's hint.
 * @returns {void}
 */
function renderChatOptions(): void {
  const o = activeOpts();
  ($('reasoning-select') as HTMLSelectElement).value = o.reasoning;
  ($('perm-select') as HTMLSelectElement).value = o.permission;
  const limit = $('token-limit') as HTMLInputElement;
  if (document.activeElement !== limit) limit.value = o.tokenLimit ? String(o.tokenLimit) : '';
  const chat = state.chats.find((c) => c.id === state.activeChat);
  const rt = chat && chat.sessionId !== null ? chat.runtime : ($('runtime-select') as HTMLSelectElement).value;
  const agent = o.permission !== 'chat' && !!state.effective.find((e) => e.id === rt)?.agentTools;
  limit.disabled = agent;
  limit.title = agent ? "Strata's own agent works without this limit" : '';
  $('perm-hint').textContent = o.permission !== 'auto' ? '' : agent ? '⚠ works without asking; asks you before risky steps' : '⚠ runs commands without asking you';
  const ask = chat && openAsk(chat.id);
  const inLoop = state.activeChat !== null && state.activeChat === state.loopChatId && loopMode() === 'again';
  $('relay-toggle-label').classList.toggle('hidden', inLoop || !state.doc?.nodes.some((n) => n.parent === state.selected));
  ($('chat-input') as HTMLTextAreaElement).placeholder = ask ? (ask.free ? `Your answer to ${chat.node}` : 'Choose an answer above first') : !inLoop ? 'Message the agent (Enter sends, Shift+Enter makes a new line)'
    : loopAsks() ? 'Your answer to the loop' : 'A note for the next pass of this loop';
}


/**
 * @sps renderer.stopTarget
 * @params none
 * @what Find what Stop would stop: the running loop when its chat is open, else the open chat's session, else a session of the selected agent (owner bug reports 2026-12-09: Stop must act on what is in view).
 * @sideEffects none
 * @returns {{id: number | null, busy: boolean, label: string, tip: string} | null} The session (null = the loop) with the button's words; null when there is nothing to stop.
 */
function stopTarget(): { id: number | null; busy: boolean; label: string; tip: string } | null {
  if (state.activeChat !== null && state.activeChat === state.loopChatId && state.loopRun?.status === 'running') {
    return { id: null, busy: true, label: 'Stop loop', tip: 'Stop the running agent now and start no further pass' };
  }
  const chat = state.chats.find((c) => c.id === state.activeChat);
  const id = chat?.sessionId ?? [...state.sessionNode].find(([, node]) => node === state.selected)?.[0] ?? null;
  if (id === null) return null;
  const who = state.sessionNode.get(id) ?? chat?.node ?? 'the agent';
  return state.busy.has(id)
    ? { id, busy: true, label: 'Stop', tip: `Stop what ${who} is doing and close its session` }
    : { id, busy: false, label: 'Close', tip: `Close ${who}'s open session. It is not working on anything.` };
}


/**
 * @sps renderer.syncControls
 * @params none
 * @what Show only the session buttons that make sense now: Start and Resume while the open chat has no session, Stop (or Close) while there is one.
 * @sideEffects Mutates the DOM buttons.
 * @returns {void}
 */
function syncControls(): void {
  const chat = state.chats.find((c) => c.id === state.activeChat);
  const live = !!chat && (chat.sessionId !== null || (chat.id === state.loopChatId && loopMode() === 'busy'));
  const target = stopTarget();
  const stop = $('stop-agent') as HTMLButtonElement;
  stop.disabled = !target;
  stop.classList.toggle('hidden', !target);
  stop.classList.toggle('danger', !!target?.busy);
  stop.title = target?.tip ?? 'Nothing is running for the selected agent';
  stop.querySelector('span')!.textContent = target?.label ?? 'Stop';
  const start = $('start-agent') as HTMLButtonElement;
  start.disabled = startingSession || !state.selected;
  start.classList.toggle('hidden', live);
  const rt = ($('runtime-select') as HTMLSelectElement).value;
  const resume = $('resume-agent') as HTMLButtonElement;
  resume.title = `Go on with the last ${rt || 'CLI'} session of this folder: its context is loaded, nothing is sent`;
  resume.classList.toggle('hidden', live || !coreCapabilities.capabilitiesFor(rt).resume.continueLast);
  ($('delegate-send') as HTMLButtonElement).title = 'Give the task to the chosen agent. Needs an open project; a paused agent takes no tasks.';
  ($('send-input') as HTMLButtonElement).title = 'Send your message (Enter). Agents hear from you only through Send, Delegate and Run loop.';
}


/**
 * @sps renderer.renderDelegateTarget
 * @params none
 * @what Populate the delegate-target selector with the other agents (FOUNDATION.MD §4.1 delegation).
 * @sideEffects Mutates the DOM (#delegate-target).
 * @returns {void}
 */
function renderDelegateTarget(): void {
  const sel = $('delegate-target') as HTMLSelectElement;
  const current = sel.value;
  sel.textContent = '';
  for (const n of state.doc?.nodes ?? []) {
    if (n.name === state.selected) continue;
    const opt = document.createElement('option');
    opt.value = n.name;
    opt.textContent = `${n.name} (${runtimeLabel(n)}${state.paused.has(n.name) ? ', paused' : ''})`;
    if (n.name === current) opt.selected = true;
    sel.appendChild(opt);
  }
}


/** Output of sessions whose chat does not exist yet: the first lines can arrive before the start call has returned. */
const earlyOutput = new Map<number, AgentOutput[]>();

/**
 * @sps renderer.keepEarly
 * @what Keep the output of a session that has no chat yet, for the last ten such sessions.
 * @params {AgentOutput} o - The output.
 * @sideEffects Mutates earlyOutput.
 * @returns {void}
 */
function keepEarly(o: AgentOutput): void {
  const list = earlyOutput.get(o.id) ?? [];
  list.push(o);
  earlyOutput.set(o.id, list.slice(-50));
  if (earlyOutput.size > 10) earlyOutput.delete(earlyOutput.keys().next().value!);
}


/**
 * @sps renderer.showOutput
 * @what Add output of an agent to its chat: text joins the agent's last message, notices of the app itself become system lines.
 * @params {number} chatId - The chat.
 * @params {AgentOutput} o - The output.
 * @sideEffects Mutates transcripts and the DOM when the chat is on screen.
 * @returns {void}
 */
function showOutput(chatId: number, o: AgentOutput): void {
  const chunk = o.text ?? '';
  const who = state.sessionNode.get(o.id);
  if (chunk.startsWith('[nexus] ')) { appendMessage(chatId, 'system', chunk.slice(8).trim()); return; }
  const msgs = state.transcripts.get(chatId) ?? [];
  const last = msgs[msgs.length - 1];
  // Render exactly once per chunk: appendMessage renders the active chat itself.
  if (last?.role === 'agent' && last.who === who) {
    last.text += chunk;
    if (chatId === state.activeChat) renderMessagesSoon();
  } else if (chunk.trim()) appendMessage(chatId, 'agent', chunk, undefined, who);
}


/**
 * @sps renderer.bindSession
 * @what Connect a session to a chat and show what it said before the chat existed.
 * @params {ChatEntry} chat - The chat.
 * @params {number} sessionId - The session.
 * @sideEffects Mutates state; snapshots the changed files; may append messages.
 * @returns {void}
 */
function bindSession(chat: ChatEntry, sessionId: number): void {
  chat.sessionId = sessionId;
  state.sessionChat.set(sessionId, chat.id);
  snapshotSessionBaseline(sessionId);
  for (const o of earlyOutput.get(sessionId) ?? []) showOutput(chat.id, o);
  earlyOutput.delete(sessionId);
}


/**
 * @sps renderer.addChat
 * @what Create a chat entry bound to a node and session, and make it active.
 * @params {string} node - Agent node name.
 * @params {string} runtime - Runtime id backing the chat.
 * @params {number} sessionId - Session id to bind.
 * @sideEffects Mutates chats/transcripts/sessionChat and activates the chat.
 * @returns {number} The new chat id.
 */
function addChat(node: string, runtime: string, sessionId: number): number {
  const chat: ChatEntry = { id: state.nextChatId++, node, runtime, sessionId };
  state.chats.push(chat);
  state.transcripts.set(chat.id, []);
  state.activeChat = chat.id;
  bindSession(chat, sessionId);
  return chat.id;
}


/**
 * @sps renderer.delegateSend
 * @params none
 * @what Delegate the current task/review to the selected agent and attach its session as a new chat.
 * @sideEffects Disables #delegate-send until the delegation promise settles (double-click guard); invokes the
 *       preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function delegateSend(): void {
  const sendBtn = $('delegate-send') as HTMLButtonElement;
  if (sendBtn.disabled || !state.selected) return;
  const target = ($('delegate-target') as HTMLSelectElement).value;
  if (!target) return;
  // Paused gate (owner Q2): no new tasks dispatch to a paused node. The gate
  // answer comes before the workspace hint — the gate is about the target.
  if (state.paused.has(target)) {
    tell(`${target} is paused — resume it before delegating (paused gates new dispatches; running tasks finish).`, 'warn', { label: 'Resume it', run: () => toggleNodePaused(target) });
    return;
  }
  if (!state.workspace) { needFolder('the agents work in it'); return; }
  const ws = state.workspace;
  const sel = state.selected;
  const kind = ($('delegate-kind') as HTMLSelectElement).value as 'task' | 'review';
  const node = state.doc?.nodes.find((n) => n.name === target);
  if (!node) return;
  // Owner bug report (2026-12-09): delegate launches the EFFECTIVE runtime —
  // the same value the card and dropdown show — so a node saved on a
  // hidden/uninstalled runtime never spawns it, and the chat is labelled with
  // what actually runs.
  const eff = effectiveNodeRuntime(node);
  if (state.runtimes[eff] && !state.runtimes[eff].available) {
    tell(`${target} would run on ${eff}, which is ${runtimeState(eff).text}. Choose another runtime for it first.`);
    return;
  }
  const box = $('chat-input') as HTMLTextAreaElement;
  const instruction = box.value.trim() || (kind === 'review' ? 'Review the current workspace state.' : 'Continue the current task.');
  sendBtn.disabled = true;
  void window.nexus.skillsContext([...state.enabledSkills]).then((context) =>
    window.nexus.delegateAgent(ws, sel, target, eff, kind, instruction, optsFor(target), context, trackerTags(), node.worktree))
    .then(({ taskId, sessionId }) => {
      state.sessionNode.set(sessionId, target);
      state.busy.set(sessionId, Date.now());
      addChat(target, eff, sessionId);
      appendMessage(state.activeChat!, 'system', `[delegated #${taskId}: ${sel} → ${target} (${kind})]`);
      appendMessage(state.activeChat!, 'user', instruction);
      if (state.statuses[target]) state.statuses[target].status = 'running';
      state.selected = target;
      box.value = '';
      growInput();
      showDelegate(false);
      renderAll();
      // A new outstanding delegation exists: reload the ledger so the delegator
      // shows the derived waiting status.
      void refreshDelegations();
    })
    .catch((e: Error) => tell(e.message, 'err'))
    .finally(() => { sendBtn.disabled = false; });
}


/**
 * @sps renderer.showDelegate
 * @what Open or close the row that hands a task to another agent (owner Q3: closed by default).
 * @params {boolean} open - The wanted state.
 * @sideEffects Mutates the DOM (#orchestrate, #orchestrate-toggle).
 * @returns {void}
 */
function showDelegate(open: boolean): void {
  $('orchestrate').classList.toggle('hidden', !open);
  const btn = $('orchestrate-toggle');
  btn.setAttribute('aria-expanded', String(open));
  btn.textContent = open ? 'Delegate ▾' : 'Delegate ▸';
}


/**
 * @sps renderer.stopAllSessions
 * @params none
 * @what Quick action "Stop all": after the owner confirms in a dialog, stop a running loop and every session of this tree. Agents' states update when the exit events arrive.
 * @sideEffects Shows a confirm dialog; invokes stopAgent and loopStop over the preload bridge; reports in the open chat.
 * @returns {void}
 */
function stopAllSessions(): void {
  const ids = [...state.sessionNode.keys()];
  const loop = state.loopRun?.status === 'running';
  if (!ids.length && !loop) { tell('no running agent sessions to stop.', 'info'); return; }
  const work = ids.filter((id) => state.busy.has(id)).length;
  if (!window.confirm(`Stop ${plural(ids.length, 'agent session')}${loop ? ' and the loop' : ''}?${work || loop ? ' Work in progress is lost; files that were already saved stay.' : ''}`)) return;
  if (loop) loopStopClicked();
  for (const id of ids) window.nexus.stopAgent(id);
  tell(`stop requested for ${plural(ids.length, 'session')}.`, 'info');
}


/**
 * @sps renderer.renderStatusSummary
 * @params none
 * @what Render the live status overview: left-rail counts per state and the agent roster (a click selects; the badge shows the runtime the agent would run on, with the saved one in a tooltip when they differ), the tree header's facts, and the running count in the status bar.
 * @sideEffects Mutates the DOM (#status-summary, #agent-roster, #tree-summary, #status-live).
 * @returns {void}
 */
function renderStatusSummary(): void {
  // R10 (2026-12-11): the counts and the status order are the single core
  // implementation (node-state.ts) — no hand-written mirror. An agent whose
  // session waits for a message counts as idle.
  const nodes = state.doc?.nodes ?? [];
  const shown: Record<string, { status: string; activity: number }> = {};
  for (const n of nodes) { const s = shownStatus(n.name); shown[n.name] = { status: s === 'open' ? 'idle' : s, activity: 0 }; }
  const counts = coreNodeState.summarizeStatuses(nodes.map((n) => n.name), shown);
  const summary = $('status-summary');
  summary.textContent = '';
  for (const k of coreNodeState.STATUS_ORDER) {
    const row = mkEl('div', 'status-row' + (counts[k] ? '' : ' zero'));
    row.append(mkEl('span', 'dot ' + k), mkEl('span', 'status-label', statusWord(k)[0].toUpperCase() + statusWord(k).slice(1)), mkEl('span', 'status-count', String(counts[k])));
    summary.appendChild(row);
  }
  const roster = $('agent-roster');
  roster.textContent = '';
  for (const n of nodes) {
    const st = shownStatus(n.name);
    let depth = 0;
    for (let p = n.parent; p && depth < 8; p = nodes.find((x) => x.name === p)?.parent) depth++;
    const row = mkEl('div', `agent depth-${Math.min(depth, 4)}` + (n.name === state.selected ? ' selected' : ''));
    const dot = mkEl('span', 'dot ' + st);
    dot.title = st;
    // Owner sync rule (2026-12-09): the roster shows the same effective launch
    // runtime as the cards, flow, CONV, and dropdown; the saved value is only
    // disclosed (tooltip here, "Saved runtime" row in the inspector).
    const eff = effectiveNodeRuntime(n);
    const badge = mkEl('span', 'badge', runtimeLabel(n));
    if (eff !== n.runtime) {
      badge.title = n.runtime === coreRegistry.DEFAULT_RUNTIME_TOKEN
        ? `saved runtime: ${defaultTokenText()}` : `saved runtime: ${n.runtime} (not used here)`;
    }
    row.append(dot, mkEl('span', 'agent-name', n.name), badge);
    row.addEventListener('click', () => selectNode(n.name, true));
    roster.appendChild(row);
  }
  const parts = [plural(nodes.length, 'agent')];
  for (const k of ['running', 'blocked', 'completed']) if (counts[k]) parts.push(`${counts[k]} ${statusWord(k)}`);
  if (state.branch) parts.push('⎇ ' + state.branch);
  $('tree-summary').textContent = parts.join(' · ');
  $('tree-summary').title = parts.join(' · ');
  const live = $('status-live');
  live.textContent = counts.running ? `${plural(counts.running, 'agent')} running` : 'no agents running';
  live.classList.toggle('active', counts.running > 0);
}


/**
 * @sps renderer.createNodeWorktree
 * @what Create an isolated worktree for the selected node via the worktree IPC
 *       and record its branch on the node (the tree becomes dirty until saved).
 * @params none
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {Promise<void>} Resolves when the create attempt finishes.
 */
async function createNodeWorktree(): Promise<void> {
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  if (!node) return;
  if (!state.workspace) { needFolder('a worktree is a second copy of its git repository'); return; }
  try {
    const res = await window.nexus.worktreeCreate(state.workspace, node.name);
    if (!res.ok || !res.branch) { tell('worktree create failed: ' + (res.error ?? 'unknown'), 'err'); return; }
    node.worktree = res.branch;
    state.treeDirty = true;
    tell(`${node.name} now works in its own copy of the project (branch ${res.branch}). Save the tree to keep that.`, 'ok', { label: 'Save tree', run: () => { void saveTreeNow(); } });
    renderAll();
    refreshWorktrees();
    void refreshNodeWorktreeCounts(node.name);
  } catch (e) { tell((e as Error).message, 'err'); }
}


/**
 * @sps renderer.refreshNodeWorktreeCounts
 * @what Resolve a node's worktree branch and count its working-tree changes
 *       and untracked files for the inspector (read-only, best-effort).
 * @params {string} name - Node whose worktree counts are refreshed.
 * @sideEffects Invokes the preload bridge; fills state.worktreeCounts; re-renders the inspector.
 * @returns {Promise<void>} Resolves when the counts are cached.
 */
async function refreshNodeWorktreeCounts(name: string): Promise<void> {
  const node = state.doc?.nodes.find((n) => n.name === name);
  if (!node?.worktree || !state.workspace) return;
  try {
    const dir = await window.nexus.worktreeResolve(state.workspace, node.worktree);
    if (!dir) { state.worktreeCounts.set(name, { changes: 0, untracked: 0 }); return; }
    const gs = await window.nexus.gitStatus(dir);
    const untracked = gs.changes.filter((c) => c.startsWith('?? ')).length;
    state.worktreeCounts.set(name, { changes: gs.changes.length - untracked, untracked });
    if (state.selected === name) renderInspector();
  } catch { /* counts are best-effort; the branch stays visible without them */ }
}


/** True while a session is being opened, so that a double-click cannot open two. */
let startingSession = false;

/**
 * @sps renderer.startSession
 * @what Open a session for the selected agent on the runtime the list above the chat shows, in a new chat or in the open one when its session has ended. Sends nothing.
 * @params {string} [why] - What needed the session, when it was not the Start button.
 * @sideEffects Invokes the preload bridge; mutates state, chats and the DOM; explains why it could not start.
 * @returns {Promise<ChatEntry | null>} The chat with the live session, or null when none was opened.
 */
async function startSession(why = ''): Promise<ChatEntry | null> {
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  if (startingSession) return null;
  if (!state.workspace) { needFolder((why ? why + ', and ' : '') + 'agents work in a project folder'); return null; }
  if (!node) { tell('select an agent in the tree first.'); return null; }
  // Owner rule (2026-12-08): Start launches the runtime the dropdown is
  // actually set to. Its default is never an uninstalled runtime, so a node
  // saved on an uninstalled runtime still gets a usable default; a manual
  // choice of an uninstalled runtime is refused honestly.
  const target = ($('runtime-select') as HTMLSelectElement).value || effectiveNodeRuntime(node);
  if (!state.runtimes[target]?.available) {
    tell(target === coreRegistry.DEFAULT_RUNTIME_TOKEN ? 'no local runtime is ready. Start one, or choose a runtime in the list above the chat.'
      : `runtime '${target}' is not available (${runtimeState(target).text}). Start it, or choose one that is ready in the list above the chat.`, 'warn', { label: 'Check again', run: () => { void checkRuntimes(); } });
    return null;
  }
  const open = state.chats.find((c) => c.id === state.activeChat);
  const ended = open && open.node === node.name && open.sessionId === null && open.id !== state.loopChatId ? open : null;
  startingSession = true;
  syncControls();
  try {
    const context = await window.nexus.skillsContext([...state.enabledSkills]);
    // Starting a session never sends traffic: the initial prompt is always
    // empty; only the chat Send button (or Delegate) talks to the provider.
    const id = await window.nexus.startAgent(state.workspace, target, '', optsFor(node.name), context, trackerTags(), node.worktree, node.name);
    state.openSessions.add(id);
    state.sessionNode.set(id, node.name);
    if (state.statuses[node.name]) state.statuses[node.name].status = 'running';
    if (ended) { ended.runtime = target; bindSession(ended, id); state.activeChat = ended.id; } else addChat(node.name, target, id);
    const chat = state.chats.find((c) => c.id === state.activeChat)!;
    if (node.runtime !== target && node.runtime !== coreRegistry.DEFAULT_RUNTIME_TOKEN && target !== effectiveNodeRuntime(node)) {
      appendMessage(chat.id, 'system', `Started on ${target}; the tree has ${node.runtime} for ${node.name}.`);
    }
    return chat;
  } catch (e) {
    tell((e as Error).message, 'err');
    return null;
  } finally {
    startingSession = false;
    renderAll();
  }
}


/**
 * @sps renderer.growInput
 * @params none
 * @what Fit the height of the message box to its text, up to the limit in the stylesheet.
 * @sideEffects Mutates the DOM (#chat-input).
 * @returns {void}
 */
function growInput(): void {
  const box = $('chat-input') as HTMLTextAreaElement;
  box.style.height = 'auto';
  box.style.height = Math.min(box.scrollHeight, 168) + 'px';
}


/**
 * @sps renderer.sendChat
 * @params none
 * @what Send the message box — plus any pending attachments (owner Q10e),
 *       joined in main under the count/size caps — to the open chat's agent.
 *       Without a live session one is opened first. In a loop's chat the text
 *       becomes the owner's note for the next pass, and while the agent waits
 *       for an answer it is that answer. The text stays in the box when it
 *       could not be sent.
 * @sideEffects Reads the input element; invokes the preload bridge; clears the box and the attachments once sent.
 * @returns {Promise<void>} Resolves when the message is on its way or was refused with a reason.
 */
async function sendChat(): Promise<void> {
  const input = $('chat-input') as HTMLTextAreaElement;
  const line = input.value.trim();
  const atts = state.pendingAttachments.slice();
  if (!line && !atts.length) { input.focus(); return; }
  // @sps renderer.sendChat.clear
  // @what Empty the message box after its text was taken.
  // @params none
  // @sideEffects Mutates the DOM (#chat-input).
  // @returns {void}
  const clear = (): void => { input.value = ''; growInput(); };
  // Slash commands are dispatched even without an active session.
  if (line.startsWith('/') && !atts.length) { clear(); await handleSlashInput(line); return; }
  let chat = state.chats.find((c) => c.id === state.activeChat) ?? null;
  if (chat && chat.id === state.loopChatId && loopMode() !== 'new') {
    setTab('loop');
    if (loopMode() === 'busy') { toast('The loop is at work. Give it your note when it stops or pauses.', 'info'); return; }
    const note = $('loop-note') as HTMLTextAreaElement | null;
    if (!note) return;
    note.value = [note.value.trim(), line].filter(Boolean).join('\n');
    note.dispatchEvent(new Event('input'));
    note.focus();
    clear();
    // The loop asked and waits: sending the answer is what lets it go on.
    if (loopAsks()) { loopStartClicked(); return; }
    toast('Your message is now the note for the next pass. Press Continue to run it.', 'info');
    return;
  }
  const ask = chat && openAsk(chat.id);
  if (ask) {
    if (ask.free && !atts.length) { clear(); answerAsk(ask, line); } else toast(ask.free ? 'Answer the question first, then send the files.' : 'Choose an answer in the chat first.', 'info');
    return;
  }
  if (chat && chat.sessionId !== null && state.busy.has(chat.sessionId) && state.effective.find((e) => e.id === chat?.runtime)?.api) {
    toast(`${chat.node} is still answering. Send again when it is done, or stop it.`, 'info');
    return;
  }
  if (!chat || chat.sessionId === null) chat = await startSession('no active session in this chat');
  const sid = chat?.sessionId;
  if (!chat || sid === null || sid === undefined) return;
  if (!atts.length) { clear(); deliverChat(chat.id, sid, line, line); return; }
  const res = await window.nexus.attachCompose(line, atts.map((a) => a.block));
  if (!res.ok || !res.text) { tell(res.error ?? 'could not attach'); return; }
  state.pendingAttachments = [];
  renderAttachmentChips();
  clear();
  deliverChat(chat.id, sid, res.text, (line ? line + '\n' : '') + atts.map((a) => `[file] ${a.label} (${a.chars} characters)`).join('\n'));
}


/**
 * @sps renderer.deliverChat
 * @what Post the owner's message in the transcript and deliver the text: a
 *       plain turn when relaying is off or no tree is loaded, else the
 *       deterministic tree relay (the app — never the agent — routes the reply
 *       to the node's children in tree order; main decides from the snapshot).
 *       The agent's current reasoning, permission and token choices go along.
 * @params {number} chatId - Chat the message belongs to.
 * @params {number} sid - The chat's session id.
 * @params {string} text - Text delivered to the session (may include attachment blocks).
 * @params {string} shown - Text shown in the transcript.
 * @sideEffects Mutates the transcript; invokes the preload bridge (provider traffic via main).
 * @returns {void}
 */
function deliverChat(chatId: number, sid: number, text: string, shown: string): void {
  appendMessage(chatId, 'user', shown);
  const node = state.chats.find((c) => c.id === chatId)?.node ?? '';
  if (!($('relay-toggle') as HTMLInputElement).checked || !state.doc) {
    window.nexus.sendAgentInput(sid, text, optsFor(node));
    return;
  }
  const nodes = state.doc.nodes;
  const optsByNode: Record<string, ChatOpts> = { [node]: optsFor(node) };
  for (const n of nodes) optsByNode[n.name] = optsFor(n.name);
  void window.nexus.skillsContext([...state.enabledSkills])
    .then((context) => window.nexus.relaySend(sid, text, {
      nodes, treeFile: state.treeFile ?? undefined, paused: [...state.paused], optsByNode, context, tags: trackerTags(),
    }))
    .then((res) => { if (!res.ok || res.error) appendMessage(chatId, 'system', '[relay] ' + (res.error ?? 'send failed')); })
    .catch((e: Error) => appendMessage(chatId, 'system', '[relay] ' + e.message));
}


/**
 * @sps renderer.pickAttachment
 * @what Owner Q10e: open the native picker; main validates the file (text,
 *       size, no secrets or local paths) and returns a labelled block that
 *       waits for the next Send. Refusals are explained in the chat.
 * @params none
 * @sideEffects Opens a dialog via IPC; mutates state.pendingAttachments and the chips; may post a system message.
 * @returns {Promise<void>} Resolves when a file was added, refused, or the dialog was cancelled.
 */
async function pickAttachment(): Promise<void> {
  if (state.pendingAttachments.length >= 3) { tell('at most 3 attachments per message — send or remove one first.'); return; }
  const res = await window.nexus.attachPick(state.workspace ?? null);
  if (res.canceled) return;
  if (!res.ok || !res.block || !res.label) { tell((res.label ? res.label + ': ' : '') + (res.error ?? 'could not attach')); return; }
  state.pendingAttachments.push({ label: res.label, block: res.block, chars: res.chars ?? res.block.length });
  renderAttachmentChips();
}


/**
 * @sps renderer.renderAttachmentChips
 * @what Show the pending attachments above the input as removable chips (hidden when none).
 * @params none
 * @sideEffects Mutates the DOM (#chat-attachments) and, on remove, state.pendingAttachments.
 * @returns {void}
 */
function renderAttachmentChips(): void {
  const box = $('chat-attachments');
  box.textContent = '';
  box.classList.toggle('hidden', state.pendingAttachments.length === 0);
  state.pendingAttachments.forEach((a, i) => {
    const chip = mkEl('span', 'attach-chip', a.label + ' ');
    const x = mkEl('button', 'attach-remove', '×') as HTMLButtonElement;
    x.type = 'button';
    x.title = 'Remove this attachment';
    x.addEventListener('click', () => { state.pendingAttachments.splice(i, 1); renderAttachmentChips(); });
    chip.appendChild(x);
    box.appendChild(chip);
  });
}


/**
 * @sps renderer.pushRelayEntry
 * @what Add a relay-shaped transcript entry (rendered as a timeline row, a
 *       divider, or a collapsible report) and re-render when its chat is open.
 * @params {number} chatId - Target chat.
 * @params {string} text - Plain text of the entry (kept for copy/convert).
 * @params {RelayViewLite} view - How it renders.
 * @sideEffects Mutates state.transcripts; may re-render the message list.
 * @returns {void}
 */
function pushRelayEntry(chatId: number, text: string, view: RelayViewLite): void {
  if (!state.transcripts.has(chatId)) state.transcripts.set(chatId, []);
  state.transcripts.get(chatId)!.push({ role: 'system', text, relay: view });
  if (chatId === (state.activeChat ?? -1)) renderMessages();
}

/** Most tool calls kept per session entry; older ones drop off the list (the counts stay right). */
const WORK_CALLS_CAP = 200;

/**
 * @sps renderer.appendWorkNote
 * @what Show a tool-using loop session as one entry: its start creates it, its
 *       tool calls update it in place, and its end sets the outcome. In a chat
 *       with an agent the calls stand between the agent's words where they
 *       happened, so a call after new text starts a new entry.
 * @params {number} chatId - The chat.
 * @params {string} text - The plain status line (kept in the entry's text).
 * @params {RelayNoteLite} note - A 'work' or 'tool' note.
 * @sideEffects Mutates state.transcripts; may re-render the message list.
 * @returns {void}
 */
function appendWorkNote(chatId: number, text: string, note: RelayNoteLite): void {
  const list = state.transcripts.get(chatId) ?? [];
  const own = list.filter((m) => m.relay?.work?.session === note.session);
  const last = own[own.length - 1];
  let entry = !last || last.relay!.work!.node ? last
    : own.find((m) => m.relay!.work!.calls.some((c) => c.id === note.callId)) ?? (last === list[list.length - 1] ? last : undefined);
  if (!entry) {
    pushRelayEntry(chatId, text, { work: { session: note.session ?? -1, node: note.node ?? '', runtime: note.runtime ?? '', access: note.access ?? 'read', outcome: note.kind === 'work' ? note.outcome : undefined, total: 0, calls: [] } });
    if (note.kind === 'work') return;
    entry = state.transcripts.get(chatId)!.slice(-1)[0];
  }
  const work = entry.relay!.work!;
  if (note.kind === 'work') work.outcome = note.outcome;
  else {
    const known = work.calls.find((c) => c.id === note.callId);
    if (known) { known.outcome = note.outcome; known.detail = note.detail || known.detail; } else {
      work.total++;
      work.calls.push({ id: note.callId ?? '', tool: note.tool ?? 'tool', detail: note.detail ?? '', outcome: note.outcome });
      if (work.calls.length > WORK_CALLS_CAP) work.calls.shift();
    }
  }
  if (note.outcome) entry.text += '\n' + text;
  if (chatId === (state.activeChat ?? -1)) renderMessagesSoon();
}

/**
 * @sps renderer.settleWork
 * @what Close what a chat's agent left open when its turn or session ended: tool calls without a result count as stopped, and its question needs no answer any more.
 * @params {number} chatId - The chat.
 * @params {number} sessionId - The agent's session.
 * @sideEffects Mutates state.transcripts; takes the question's message off the screen.
 * @returns {void}
 */
function settleWork(chatId: number, sessionId: number): void {
  for (const m of state.transcripts.get(chatId) ?? []) {
    const w = m.relay?.work;
    if (w && !w.node && w.session === sessionId) for (const c of w.calls) c.outcome ??= 'stopped';
    if (m.ask?.id === sessionId && m.ask.answer === undefined) { m.ask.answer = 'no longer needed'; clearToast('ask-' + m.ask.ask); }
  }
  if (chatId === (state.activeChat ?? -1)) renderMessagesSoon();
}

/**
 * @sps renderer.openAsk
 * @what Find the question a chat's agent waits on.
 * @params {number} chatId - The chat.
 * @sideEffects none
 * @returns {AgentAskLite | undefined} The oldest question without an answer.
 */
function openAsk(chatId: number): AgentAskLite | undefined {
  return state.transcripts.get(chatId)?.find((m) => m.ask && m.ask.answer === undefined)?.ask;
}

/**
 * @sps renderer.showAsk
 * @what Put an agent's question into its chat, and say so when another chat is open.
 * @params {AgentAskLite} o - The question.
 * @sideEffects Mutates state.transcripts and the DOM; a question without a chat is closed right away.
 * @returns {void}
 */
function showAsk(o: AgentAskLite): void {
  const chatId = state.sessionChat.get(o.id);
  if (chatId === undefined) { window.nexus.answerAgent(o.ask, ''); return; }
  const who = state.sessionNode.get(o.id) ?? 'The agent';
  state.transcripts.get(chatId)!.push({ role: 'system', text: `${who} asks: ${[o.title, o.detail].filter(Boolean).join('\n')}`, ask: o, who });
  if (chatId !== state.activeChat) toast(`${who} waits for your answer.`, 'warn', { label: 'Show', run: () => openChat(chatId) }, 'ask-' + o.ask);
  renderAll();
}

/**
 * @sps renderer.answerAsk
 * @what Send the owner's answer to the waiting agent and keep it in the chat.
 * @params {AgentAskLite} a - The question.
 * @params {string} text - The answer; '' skips the question.
 * @sideEffects Invokes the preload bridge; mutates the question; re-renders.
 * @returns {void}
 */
function answerAsk(a: AgentAskLite, text: string): void {
  if (a.answer !== undefined) return;
  a.answer = text || 'skipped';
  window.nexus.answerAgent(a.ask, text);
  clearToast('ask-' + a.ask);
  renderAll();
}

/**
 * @sps renderer.askCard
 * @what Draw an agent's question: what it wants, the whole command or file change, why Nexus did not decide it, and the answers as buttons. An answered one shows the answer.
 * @params {AgentAskLite} a - The question.
 * @params {string} who - The agent.
 * @sideEffects Creates detached DOM elements; the buttons answer.
 * @returns {HTMLElement} The card.
 */
function askCard(a: AgentAskLite, who: string): HTMLElement {
  const open = a.answer === undefined;
  const box = mkEl('div', 'ask' + (open ? ' ask-open' : ''));
  const head = mkEl('div', 'ask-head');
  head.append(icon(a.free ? 'help' : 'warn'), mkEl('strong', '', a.free ? `${who} asks you` : `${who} wants to do this`));
  box.append(head, mkEl('div', '', a.title));
  if (a.detail && a.detail !== a.title) box.appendChild(mkEl('pre', 'ask-detail', a.detail));
  if (a.reason) box.appendChild(mkEl('div', 'muted', `Nexus asks you because ${a.reason}.`));
  if (!open) { box.appendChild(mkEl('div', 'muted', 'Answer: ' + a.answer)); return box; }
  const row = mkEl('div', 'ask-actions');
  a.options.forEach((o, i) => row.appendChild(mkBtn(o, { cls: i || a.reason ? '' : 'primary', click: () => answerAsk(a, o) })));
  if (a.free) row.append(mkBtn('Skip', { cls: 'quiet', title: 'Let it decide by itself', click: () => answerAsk(a, '') }), mkEl('span', 'muted', a.options.length ? 'or write your answer below' : 'Write your answer below.'));
  box.appendChild(row);
  return box;
}

/**
 * @sps renderer.appendRelayNote
 * @what Owner 2026-12-11 (relay/negotiation hard to read): show one engine
 *       status line as a timeline row. A hop's result and a gate's result
 *       update the row that announced them (running → outcome) instead of
 *       adding a second line; a line without a structured note stays plain.
 * @params {number} chatId - Target chat (relay root chat or loop chat).
 * @params {string} text - The plain status line.
 * @params {RelayNoteLite} [note] - Its structured form.
 * @sideEffects Mutates state.transcripts; may re-render the message list.
 * @returns {void}
 */
function appendRelayNote(chatId: number, text: string, note?: RelayNoteLite): void {
  if (!note) { appendMessage(chatId, 'system', text); return; }
  if (note.kind === 'work' || note.kind === 'tool') { appendWorkNote(chatId, text, note); return; }
  const list = state.transcripts.get(chatId) ?? [];
  if (note.kind === 'result' || (note.kind === 'gate' && note.outcome)) {
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i].relay?.note;
      if (!n || n.outcome) continue;
      const same = note.kind === 'result' ? n.kind === 'hop' && n.node === note.node : n.kind === 'gate' && n.detail === note.detail;
      if (same) {
        list[i].relay = { note: { ...n, outcome: note.outcome, detail: note.kind === 'result' ? note.detail : n.detail } };
        list[i].text += '\n' + text;
        if (chatId === (state.activeChat ?? -1)) renderMessages();
        return;
      }
    }
  }
  pushRelayEntry(chatId, text, { note });
}

/**
 * @sps renderer.relayPill
 * @what A small coloured status badge for a relay outcome or verdict.
 * @params {string} label - Badge text.
 * @params {'ok' | 'bad' | 'warn' | 'run' | 'mute'} tone - Colour class.
 * @sideEffects Creates a detached DOM element.
 * @returns {HTMLElement} The badge.
 */
function relayPill(label: string, tone: 'ok' | 'bad' | 'warn' | 'run' | 'mute'): HTMLElement {
  const s = document.createElement('span');
  s.className = 'relay-pill relay-' + tone;
  s.textContent = label;
  return s;
}

/**
 * @sps renderer.relayTone
 * @what Map an outcome/verdict word to a badge tone.
 * @params {string | undefined} outcome - Outcome (ok, failed, timeout, stopped, skipped, agreed, pass, fail, …); undefined = running.
 * @sideEffects none
 * @returns {'ok' | 'bad' | 'warn' | 'run' | 'mute'} The tone.
 */
function relayTone(outcome: string | undefined): 'ok' | 'bad' | 'warn' | 'run' | 'mute' {
  if (!outcome) return 'run';
  if (['ok', 'agreed', 'agree', 'pass'].includes(outcome)) return 'ok';
  if (['revise'].includes(outcome)) return 'warn';
  if (['skipped', 'stopped', 'killed'].includes(outcome)) return 'mute';
  return 'bad';
}

/**
 * @sps renderer.renderRelayEntry
 * @what Render one relay transcript entry: a timeline row (indented by tree
 *       depth; hop, negotiation header/turn/end, halt, gate, info), a
 *       session divider in a child's chat, a tool-using session (or a chat's
 *       steps) with its tool calls, or a collapsible report. Open states
 *       survive re-renders.
 * @params {ChatMsg} m - Entry with m.relay set.
 * @sideEffects Creates DOM; the details toggle mutates m.relay.open.
 * @returns {HTMLElement} The rendered entry.
 */
function renderRelayEntry(m: ChatMsg): HTMLElement {
  const v = m.relay as RelayViewLite & { open?: boolean };
  // @sps renderer.renderRelayEntry.details
  // @what Collapsible block whose open state is kept on the entry.
  // @params {string} summary - Summary line.
  // @params {string} body - Body text.
  // @sideEffects Creates DOM; mutates v.open on toggle.
  // @returns {HTMLElement} The details element.
  const details = (summary: string, body: string): HTMLElement => {
    const d = document.createElement('details');
    d.className = 'relay-details';
    d.open = !!v.open;
    const s = document.createElement('summary');
    s.textContent = summary;
    const pre = document.createElement('div');
    pre.className = 'relay-body';
    pre.textContent = body;
    d.append(s, pre);
    d.addEventListener('toggle', () => { v.open = d.open; });
    return d;
  };
  if (v.step) {
    const div = document.createElement('div');
    div.className = 'relay-divider';
    div.textContent = `${v.step.label ? v.step.label + ' — ' : ''}${v.step.task} from ${v.step.from}`;
    return div;
  }
  if (v.done) {
    const div = document.createElement('div');
    div.className = 'relay-divider';
    div.textContent = 'relay finished';
    return div;
  }
  if (v.report) {
    const box = document.createElement('div');
    box.className = 'relay-row relay-report';
    const first = (m.text.split('\n').find((l) => l.trim()) ?? '').slice(0, 120);
    box.appendChild(details(`${v.report.delivered ? 'Report sent back' : 'Report not delivered (session ended)'} — ${first}`, m.text));
    return box;
  }
  const w = v.work;
  const n: RelayNoteLite = v.note ?? { kind: 'work' };
  const row = document.createElement('div');
  row.className = 'relay-row relay-' + n.kind;
  const indent = Math.max(0, (n.depth ?? 1) - 1) + (n.kind === 'neg-turn' ? 1 : 0);
  row.style.paddingLeft = (indent * 16) + 'px';
  // @sps renderer.renderRelayEntry.mark
  // @what Append the row's leading icon.
  // @params {string} name - Icon name.
  // @sideEffects Mutates the row.
  // @returns {void}
  const mark = (name: string): void => { const s = mkEl('span', 'relay-arrow'); s.appendChild(icon(name, 'small')); row.appendChild(s); };
  // @sps renderer.renderRelayEntry.add
  // @what Append a text span with a class to the row.
  // @params {string} cls - Class.
  // @params {string} text - Text.
  // @sideEffects Mutates the row.
  // @returns {void}
  const add = (cls: string, text: string): void => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    row.appendChild(s);
  };
  if (w) {
    const marks: Record<string, string> = { ok: '✓', failed: '✗', denied: '⊘', stopped: '■' };
    const last = w.calls[w.calls.length - 1];
    mark('tool');
    const works = w.calls.some((c) => !c.outcome);
    if (w.node) {
      add('relay-node', w.node);
      add('relay-tag', w.runtime);
      add('relay-tag', w.access === 'write' ? 'may edit' : 'reads only');
      row.appendChild(relayPill(w.outcome === 'killed' ? 'stopped' : (w.outcome ?? 'working…'), relayTone(w.outcome)));
    } else if (works) row.appendChild(relayPill('working…', 'run'));
    add('relay-detail', toolCountText({ calls: w.total, failed: w.calls.filter((c) => c.outcome === 'failed').length, denied: w.calls.filter((c) => c.outcome === 'denied').length }));
    if (last) {
      row.appendChild(details(`${w.outcome || (!w.node && !works) ? 'last' : 'now'}: ${last.tool} ${last.detail}`.slice(0, 160),
        (w.total > w.calls.length ? `(${w.total - w.calls.length} earlier calls not shown)\n` : '') +
        w.calls.map((c) => `${c.outcome ? (marks[c.outcome] ?? c.outcome) : '…'} ${c.tool}  ${c.detail}`).join('\n')));
    }
  } else if (n.kind === 'hop' || n.kind === 'skip') {
    add('relay-arrow', '↳');
    add('relay-from', n.from ?? '');
    add('relay-sep', '→');
    add('relay-node', n.node ?? '');
    add('relay-tag', n.task ?? 'task');
    row.appendChild(relayPill(n.kind === 'skip' ? 'paused · skipped' : (n.outcome ?? 'running…'), relayTone(n.kind === 'skip' ? 'skipped' : n.outcome)));
    if (n.detail) add('relay-detail', n.detail);
  } else if (n.kind === 'neg-start') {
    add('relay-arrow', '⇄');
    add('relay-node', 'Negotiation ' + (n.pair ?? ''));
    add('relay-detail', `up to ${n.maxRounds ?? '?'} round(s) · ends when ${n.node ?? 'the critic'} replies AGREE`);
  } else if (n.kind === 'neg-turn') {
    add('relay-round', `Round ${n.round ?? '?'}/${n.maxRounds ?? '?'}`);
    add('relay-node', n.node ?? '');
    add('relay-tag', n.side ?? '');
    if (n.outcome !== 'ok') row.appendChild(relayPill(n.outcome ?? 'failed', 'bad'));
    else if (n.side === 'critique') row.appendChild(relayPill(n.verdict ? n.verdict.toUpperCase() : 'no verdict', relayTone(n.verdict ?? 'none')));
    else row.appendChild(relayPill('drafted', 'mute'));
    if (n.detail) add('relay-detail', n.detail);
    if (n.side === 'draft' && (n.round ?? 1) > 1) row.classList.add('relay-round-gap');
    // The turn's text toggles inline at the row's end; opened, it spans the row.
    if (n.excerpt) { row.classList.add('relay-turn'); row.appendChild(details('▸ text', n.excerpt)); }
  } else if (n.kind === 'neg-end') {
    add('relay-arrow', '⇄');
    add('relay-node', n.pair ?? '');
    row.appendChild(relayPill(n.outcome === 'agreed' ? 'AGREED' : (n.outcome ?? '').toUpperCase(), relayTone(n.outcome)));
    add('relay-detail', `after ${n.round ?? '?'} round(s)${n.outcome === 'agreed' ? ' — the final draft goes to the next sibling' : ''}`);
  } else if (n.kind === 'gate') {
    mark('check');
    add('relay-node', 'gate');
    add('relay-cmd', n.detail ?? '');
    row.appendChild(relayPill(n.outcome ? n.outcome.toUpperCase() : 'running…', relayTone(n.outcome)));
  } else {
    if (n.kind === 'halt') mark('warn');
    add('relay-detail', n.detail ?? m.text);
  }
  return row;
}

/** Chat tab per (relay root session, node) so a node's negotiation turns share one tab. */
const relayChatIds = new Map<string, number>();

/**
 * @sps renderer.handleRelayEvent
 * @params {RelayEventLite} o - One relay event from main.
 * @what Show the deterministic relay: a started child session gets its own
 *       chat tab (focus stays on the owner's chat; a node's later turns in the
 *       same relay — negotiation rounds — reuse that tab) and a running badge;
 *       status lines, the report back, and the relay's end are posted into
 *       the root node's chat.
 * @sideEffects Mutates state (chats, session maps, statuses) and the DOM.
 * @returns {void}
 */
function handleRelayEvent(o: RelayEventLite): void {
  if (o.type === 'step') {
    const node = o.node ?? '?';
    // One chat per node per relay: negotiation rounds reuse the node's tab.
    const key = `${o.root ?? -1}:${node}`;
    const reuse = relayChatIds.get(key);
    const existing = reuse !== undefined ? state.chats.find((c) => c.id === reuse) : undefined;
    let chatId: number;
    state.sessionNode.set(o.sessionId, node);
    state.busy.set(o.sessionId, Date.now());
    if (existing) {
      chatId = existing.id;
      bindSession(existing, o.sessionId);
    } else {
      const keepChat = state.activeChat;
      chatId = addChat(node, o.runtime ?? '', o.sessionId);
      if (keepChat !== null) state.activeChat = keepChat;
      relayChatIds.set(key, chatId);
    }
    if (state.statuses[node]) state.statuses[node].status = 'running';
    pushRelayEntry(chatId, `[relay] from ${o.from ?? '?'} (${o.kind ?? 'task'})${o.label ? ' · ' + o.label : ''}`,
      { step: { from: o.from ?? '?', task: o.kind ?? 'task', label: o.label } });
    renderAll();
    void refreshDelegations();
    return;
  }
  const chatId = state.sessionChat.get(o.sessionId);
  if (chatId === undefined) return;
  if (o.type === 'note') {
    appendRelayNote(chatId, o.text ?? '', o.meta);
  } else if (o.type === 'report') {
    pushRelayEntry(chatId, o.text ?? '', { report: { delivered: !!o.delivered } });
  } else {
    for (const k of [...relayChatIds.keys()]) if (k.startsWith(`${o.sessionId}:`)) relayChatIds.delete(k);
    pushRelayEntry(chatId, '[relay] done', { done: true });
    void refreshDelegations();
    renderAll();
  }
}


/**
 * @sps renderer.handleSlashInput
 * @params {string} line - The raw slash input line.
 * @what Classify a slash line with the shared parser, dispatch app commands, or
 *       forward native/plain input to the active session as a message.
 * @sideEffects Invokes the preload bridge; mutates state and DOM.
 * @returns {Promise<void>} Resolves when dispatched.
 */
async function handleSlashInput(line: string): Promise<void> {
  let parsed: ParsedInputLite;
  try {
    parsed = await window.nexus.parseCommand(line);
  } catch {
    parsed = { kind: 'plain', name: '', args: line.trim(), raw: line };
  }
  if (parsed.kind === 'app') { await handleAppCommand(parsed); return; }
  const open = state.chats.find((c) => c.id === state.activeChat);
  const chat = open && open.sessionId !== null ? open : await startSession('no active session in this chat');
  if (!chat || chat.sessionId === null) return;
  appendMessage(chat.id, 'user', line.trim());
  window.nexus.sendAgentInput(chat.sessionId, line.trim(), optsFor(chat.node));
}


/**
 * @sps renderer.handleAppCommand
 * @params {ParsedInputLite} cmd - The parsed app-level command.
 * @what Execute an app slash command: help, clear, new, resume, continue, stop, status.
 * @sideEffects Mutates state/DOM; resume and stop invoke the preload bridge.
 * @returns {Promise<void>} Resolves when the command is handled.
 */
async function handleAppCommand(cmd: ParsedInputLite): Promise<void> {
  const chatId = state.activeChat ?? -1;
  if (cmd.name === 'help') {
    const node = state.doc?.nodes.find((n) => n.name === state.selected);
    const rt = node ? effectiveNodeRuntime(node) : '';
    const own: string[] = coreCapabilities.capabilitiesFor(rt).nativeCommands;
    appendMessage(chatId, 'system', [
      '/new  close this session and start over with the next message', '/clear  empty this view', '/resume [id]  go on with an earlier CLI session',
      '/continue  go on with the last one', '/stop  stop the session', '/status  what is running', '/help  this list',
      ...(own.length ? ['', `${rt} also knows (sent to it as a message): ${own.join('  ')}`] : []),
    ].join('\n'));
  } else if (cmd.name === 'clear') {
    state.transcripts.set(chatId, []);
    renderMessages();
  } else if (cmd.name === 'new') {
    if (stopTarget()?.id) stopActiveSession();
    newChat();
  } else if (cmd.name === 'resume') {
    await resumeActiveSession(cmd.args);
  } else if (cmd.name === 'continue') {
    await resumeActiveSession('');
  } else if (cmd.name === 'stop') {
    stopActiveSession();
  } else if (cmd.name === 'status') {
    showSessionStatus(chatId);
  }
}


/**
 * @sps renderer.resumeActiveSession
 * @params {string} sessionId - Session id to resume ('' continues the most recent).
 * @what Resume a prior CLI session on the selected agent's current runtime via agent:resume.
 *       Resuming loads prior context and never sends a new message (zero-traffic).
 * @sideEffects Invokes the preload bridge; mutates state and DOM.
 * @returns {Promise<void>} Resolves when the resume completes.
 */
async function resumeActiveSession(sessionId: string): Promise<void> {
  if (!state.workspace) { needFolder('a CLI session belongs to a project folder'); return; }
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  if (!node) { tell('select an agent in the tree first.'); return; }
  const rt = ($('runtime-select') as HTMLSelectElement).value || effectiveNodeRuntime(node);
  try {
    const context = await window.nexus.skillsContext([...state.enabledSkills]);
    const res = await window.nexus.resumeSession(state.workspace, rt, sessionId, optsFor(node.name), context, trackerTags(), node.worktree, node.name);
    if (!res.ok || res.id === undefined) { tell(res.error ?? 'resume failed'); return; }
    state.openSessions.add(res.id);
    state.sessionNode.set(res.id, node.name);
    if (state.statuses[node.name]) state.statuses[node.name].status = 'running';
    addChat(node.name, rt, res.id);
    renderAll();
  } catch (e) { tell((e as Error).message, 'err'); }
}


/**
 * @sps renderer.stopActiveSession
 * @params none
 * @what Stop what is in view (stopTarget): the running loop, the open chat's session, or a session of the selected agent.
 * @sideEffects Invokes the preload bridge.
 * @returns {void}
 */
function stopActiveSession(): void {
  const t = stopTarget();
  if (!t) { tell('no active session in this chat to stop.', 'info'); return; }
  if (t.id === null) loopStopClicked();
  else window.nexus.stopAgent(t.id);
}


/**
 * @sps renderer.showSessionStatus
 * @params {number} chatId - Chat to post the status message into.
 * @what Post a short status: project, selected agent and its runtime, and which sessions are open.
 * @sideEffects Appends a system message.
 * @returns {void}
 */
function showSessionStatus(chatId: number): void {
  const parts = ['project: ' + (state.workspace ?? 'none open')];
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  if (node) {
    const rt = effectiveNodeRuntime(node);
    parts.push(`selected: ${node.name} (${shownStatus(node.name)}) on ${rt}, which is ${runtimeUsable(rt) ? 'ready' : runtimeState(rt).text}`);
  }
  const open = [...state.sessionNode].map(([id, name]) => `${name} (${state.busy.has(id) ? 'working' : 'waits for a message'})`);
  parts.push('sessions: ' + (open.length ? open.join(', ') : 'none'));
  appendMessage(chatId, 'system', parts.join('\n'));
}


/**
 * Changed files per session id, taken when it starts to work. File delivery
 * lists only paths that became dirty DURING that time, so pre-existing
 * working-tree changes (the owner's own uncommitted work, for instance) are
 * never misattributed to an agent session.
 */
const sessionDirtyBaseline = new Map<number, { cwd: string; paths: Promise<string[]>; node?: string }>();

/**
 * @sps renderer.dirtyPaths
 * @what List a folder's changed files that still exist, relative to it (owner report 2026-12-09: a deleted file cannot be opened, so it is not delivered).
 * @params {string} cwd - The folder.
 * @sideEffects Invokes the preload bridge (git status).
 * @returns {Promise<string[]>} The paths; empty when it is not a git repository or git fails.
 */
async function dirtyPaths(cwd: string): Promise<string[]> {
  try {
    const s = await window.nexus.gitStatus(cwd);
    return s.isRepo ? coreGitStatus.changedPaths(s.changes.filter((c) => c[0] !== 'D' && c[1] !== 'D')) : [];
  } catch { return []; }
}


/**
 * @sps renderer.snapshotSessionBaseline
 * @what Record which files of a session's folder (its worktree or the project)
 *       are changed before it works, so that the delivery afterwards can tell
 *       its changes from earlier ones.
 * @params {number} sessionId - The session.
 * @sideEffects Invokes the preload bridge; mutates sessionDirtyBaseline.
 * @returns {void}
 */
function snapshotSessionBaseline(sessionId: number): void {
  const node = state.doc?.nodes.find((n) => n.name === state.sessionNode.get(sessionId));
  const ws = state.workspace;
  if (!ws) { sessionDirtyBaseline.delete(sessionId); return; }
  if (!node?.worktree) { sessionDirtyBaseline.set(sessionId, { cwd: ws, paths: dirtyPaths(ws) }); return; }
  void nodeCwd(node).then((dir) => { if (dir) sessionDirtyBaseline.set(sessionId, { cwd: dir, paths: dirtyPaths(dir), node: dir === ws ? undefined : node.name }); });
}


/**
 * @sps renderer.deliverSessionFiles
 * @what Strata-style file delivery: when a session has finished working in a
 * git repo, post the files that became dirty DURING that time (up to 12) as
 * one card in its chat, so the user can open them or see what changed. Files
 * already dirty before are excluded — they were changed outside this session
 * (owner bug report 2026-12-11: an unrelated dirty tree carded eight untouched
 * files into an agent chat).
 * @params {number} chatId - Target chat id.
 * @params {number} sessionId - The session that just finished (baseline key).
 * @sideEffects Invokes the preload bridge; mutates transcripts and the DOM.
 * @returns {void}
 */
function deliverSessionFiles(chatId: number, sessionId: number): void {
  const base = sessionDirtyBaseline.get(sessionId);
  sessionDirtyBaseline.delete(sessionId);
  if (!base) return;
  void Promise.all([base.paths, dirtyPaths(base.cwd)]).then(([before, now]) => {
    const paths = now.filter((p) => !before.includes(p));
    if (!paths.length || !state.transcripts.has(chatId)) return;
    const sep = /[\\/]$/.test(base.cwd) ? '' : (base.cwd.includes('\\') ? '\\' : '/');
    appendMessage(chatId, 'system', `Changed ${plural(paths.length, 'file')}${paths.length > 12 ? ' (the first 12 are listed)' : ''}:`,
      paths.slice(0, 12).map((p) => ({ path: base.cwd + sep + p, name: p, node: base.node })));
  });
}


/**
 * @sps renderer.swapRuntime
 * @what Put the selected agent on another runtime: at once when it is free, at its next task boundary when it is running (D9 hot swap §4.1.1). Never sends anything.
 * @params {string} target - Runtime id; '' is ignored.
 * @sideEffects Mutates the tree or state.pendingSwaps; may close the agent's waiting session; re-renders.
 * @returns {void}
 */
function swapRuntime(target: string): void {
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  // Guard: an empty/unknown target (e.g. the node's current runtime dropped
  // out of the option list) must never reach the node.
  if (!node || !target || node.runtime === target) { renderRuntimeSelect(); return; }
  const own = [...state.sessionNode].filter(([, n]) => n === node.name).map(([id]) => id);
  const atWork = own.some((id) => state.busy.has(id));
  if (coreAgentTree.planSingleSwap(atWork, false) === 'defer') {
    state.pendingSwaps[node.name] = { runtime: target };
    tell(`runtime swap to '${target}' deferred — '${node.name}' is running; it applies at the next task boundary, or use Force swap in the AGENT tab. Chat context does not carry over to a different provider (workspace state and the saved tree do).`, 'info');
    renderAll();
    return;
  }
  node.runtime = target;
  state.treeDirty = true;
  // A session that only waits would go on with the old runtime: close it, the next Send opens one on the new runtime.
  for (const id of own) window.nexus.stopAgent(id);
  if (target !== coreRegistry.DEFAULT_RUNTIME_TOKEN && effectiveNodeRuntime(node) !== target && runtimeUsable(target)) {
    toast(`Saved. While ${state.defaultRuntime} is this computer's default runtime, chats and delegations ${runtimeUsable(state.defaultRuntime) ? 'still use it' : 'wait for it'}; loops can keep each agent's own runtime.`, 'info', { label: 'Default runtime', run: () => { setTab('settings'); $('default-runtime').focus(); } });
  }
  renderAll();
}


/**
 * @sps renderer.wireChat
 * @params none
 * @what Connect the chat's controls: session buttons, runtime list, message box, attachments, options, the delegate row and the prompt line.
 * @sideEffects Registers DOM listeners.
 * @returns {void}
 */
function wireChat(): void {
  $('start-agent').addEventListener('click', () => { void startSession().then((c) => { if (c) $('chat-input').focus(); }); });
  $('stop-agent').addEventListener('click', stopActiveSession);
  $('resume-agent').addEventListener('click', () => { void resumeActiveSession(''); });
  $('runtime-select').addEventListener('change', () => swapRuntime(($('runtime-select') as HTMLSelectElement).value));
  $('orchestrate-toggle').addEventListener('click', () => showDelegate($('orchestrate').classList.contains('hidden')));
  $('orchestrate-loop').addEventListener('click', () => { showDelegate(false); setTab('loop'); });
  $('delegate-send').addEventListener('click', delegateSend);
  $('send-input').addEventListener('click', () => { void sendChat(); });
  $('chat-attach').addEventListener('click', () => { void pickAttachment(); });
  const box = $('chat-input') as HTMLTextAreaElement;
  box.addEventListener('input', growInput);
  box.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void sendChat();
  });
  $('reasoning-select').addEventListener('change', () => { activeOpts().reasoning = ($('reasoning-select') as HTMLSelectElement).value; });
  $('perm-select').addEventListener('change', () => {
    activeOpts().permission = ($('perm-select') as HTMLSelectElement).value;
    renderChatOptions();
    renderLoop();
  });
  $('token-limit').addEventListener('change', () => { activeOpts().tokenLimit = Math.max(0, Number(($('token-limit') as HTMLInputElement).value) || 0); });
  $('relay-toggle').addEventListener('change', renderMessages);
  const more = $('chat-more') as HTMLDetailsElement;
  document.addEventListener('mousedown', (e: MouseEvent) => { if (more.open && !more.contains(e.target as Node)) more.open = false; });
}
