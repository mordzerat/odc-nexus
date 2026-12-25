/**
 * @file renderer-boards.ts — BOARDS panel: kanban boards with cards to drag, checklists, notes,
 * milestones and attachments, and the way from an agent's message to a card. Work-item and notes
 * parsing are the single core implementation (workitems.ts / notes.ts) loaded through coreBundle.
 */

/** What the owner is entering on the board; the field comes back with the cursor after a refresh. */
let boardEdit: { id: string; what: 'card' | 'notes' | 'check' } | null = null;

/** True while the board is being redrawn: a field that disappears then was not left by the owner. */
let boardDrawing = false;


/**
 * @sps renderer.boardMsg
 * @what Show a board-panel status/error message.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#board-msg).
 * @returns {void}
 */
function boardMsg(text: string): void {
  $('board-msg').textContent = text;
}


/**
 * @sps renderer.activeBoard
 * @params none
 * @what Read the currently selected board (or null).
 * @sideEffects none
 * @returns {BoardLite | null} The active board.
 */
function activeBoard(): BoardLite | null {
  return state.boards.find((b) => b.id === state.activeBoardId) ?? null;
}


/**
 * @sps renderer.runBoard
 * @what Run a board mutation, refreshing the panel and surfacing errors.
 * @params {Promise<unknown>} p - The IPC promise to run.
 * @sideEffects Refreshes boards; mutates the DOM on error.
 * @returns {void}
 */
function runBoard(p: Promise<unknown>): void {
  p.then(() => { boardMsg(''); refreshBoards(); })
    .catch((e: Error) => boardMsg(e.message));
}


/**
 * @sps renderer.attachMsg
 * @what Show a message inside the attachments modal.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#attach-msg).
 * @returns {void}
 */
function attachMsg(text: string): void {
  $('attach-msg').textContent = text;
}


/**
 * @sps renderer.initDrawCanvas
 * @params none
 * @what Reset the drawing canvas to a blank white surface.
 * @sideEffects Mutates the canvas pixels.
 * @returns {void}
 */
function initDrawCanvas(): void {
  const canvas = $('attach-canvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
}


/**
 * @sps renderer.openAttachments
 * @what Open the attachments modal for a card and load its artifact lists.
 * @params {BoardLite} board - Owning board.
 * @params {CardLite} card - Target card.
 * @sideEffects Mutates state and the DOM; resets the canvas.
 * @returns {void}
 */
function openAttachments(board: BoardLite, card: CardLite): void {
  state.attach = { board, card };
  $('attach-title').textContent = `Attachments — ${card.title}`;
  $('attach-modal').classList.remove('hidden');
  for (const id of ['attach-doc-name', 'attach-doc-body', 'attach-draw-name']) ($(id) as HTMLInputElement).value = '';
  attachMsg('');
  initDrawCanvas();
  refreshAttachments();
}


/**
 * @sps renderer.closeAttachments
 * @params none
 * @what Close the attachments modal.
 * @sideEffects Mutates state and the DOM.
 * @returns {void}
 */
function closeAttachments(): void {
  state.attach = null;
  $('attach-modal').classList.add('hidden');
}


/**
 * @sps renderer.refreshAttachments
 * @params none
 * @what Reload and render the attached card's document and drawing lists.
 * @sideEffects Invokes the preload bridge; mutates the DOM.
 * @returns {void}
 */
function refreshAttachments(): void {
  const t = state.attach;
  const project = projectKey();
  if (!t || !project) return;
  window.nexus.artifactsList(project, t.card.id).then((list) => {
    // @sps renderer.refreshAttachments.show
    // @what Show one kind of attachment as rows with open and remove.
    // @params {string} id - Element id of the list.
    // @params {ArtifactMetaLite[]} items - The attachments.
    // @params {string} none - Text for an empty list.
    // @params {(m: ArtifactMetaLite) => Promise<void>} open - Loads one into the editor.
    // @sideEffects Mutates the DOM; wires buttons to IPC.
    // @returns {void}
    const show = (id: string, items: ArtifactMetaLite[], none: string, open: (m: ArtifactMetaLite) => Promise<void>): void => {
      $(id).textContent = items.length ? '' : none;
      for (const m of items) {
        const row = mkEl('div', '');
        row.append(mkEl('span', '', `${m.name} (${Math.max(1, Math.round(m.sizeBytes / 1024))} KB)`),
          mkBtn('Open', { click: () => { void open(m).catch((e: Error) => attachMsg(e.message)); } }),
          mkBtn('', { icon: 'trash', title: 'Remove', click: () => {
            if (window.confirm(`Remove '${m.name}'?`)) void window.nexus.artifactsRemove(project, t.card.id, m).then(refreshAttachments);
          } }));
        $(id).appendChild(row);
      }
    };
    show('attach-docs', list.filter((m) => m.kind === 'doc'), 'no documents yet', async (m) => {
      ($('attach-doc-body') as HTMLTextAreaElement).value = await window.nexus.artifactsLoadDoc(project, t.card.id, m.name);
      ($('attach-doc-name') as HTMLInputElement).value = m.name;
    });
    show('attach-drawings', list.filter((m) => m.kind === 'drawing'), 'no drawings yet', async (m) => {
      const url = await window.nexus.artifactsLoadDrawing(project, t.card.id, m.name);
      ($('attach-draw-name') as HTMLInputElement).value = m.name;
      const img = new Image();
      img.addEventListener('load', () => {
        const canvas = $('attach-canvas') as HTMLCanvasElement;
        initDrawCanvas();
        canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      });
      img.src = url;
    });
  }).catch((e: Error) => attachMsg(e.message));
}


/**
 * @sps renderer.wireAttachments
 * @params none
 * @what Wire the attachments modal: close, document save, drawing save,
 *       canvas clear, and freehand drawing on the canvas.
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireAttachments(): void {
  $('attach-close').addEventListener('click', closeAttachments);
  $('attach-doc-save').addEventListener('click', () => {
    const t = state.attach;
    const project = projectKey();
    const name = ($('attach-doc-name') as HTMLInputElement).value.trim();
    if (!t || !project || !name) { attachMsg('Give the document a name.'); return; }
    void window.nexus.artifactsSaveDoc(project, t.card.id, name, ($('attach-doc-body') as HTMLTextAreaElement).value)
      .then(() => { attachMsg(`Saved '${name}'.`); refreshAttachments(); })
      .catch((e: Error) => attachMsg(e.message));
  });
  const canvas = $('attach-canvas') as HTMLCanvasElement;
  $('attach-draw-save').addEventListener('click', () => {
    const t = state.attach;
    const project = projectKey();
    const name = ($('attach-draw-name') as HTMLInputElement).value.trim() || 'sketch';
    if (!t || !project) return;
    void window.nexus.artifactsSaveDrawing(project, t.card.id, name, canvas.toDataURL('image/png'))
      .then(() => { attachMsg(`Saved drawing '${name}'.`); refreshAttachments(); })
      .catch((e: Error) => attachMsg(e.message));
  });
  $('attach-clear').addEventListener('click', initDrawCanvas);
  let last: { x: number; y: number } | null = null;
  // @sps renderer.wireAttachments.canvasPos
  // @what Map a pointer event to canvas coordinates.
  // @params {PointerEvent} e - Pointer event.
  // @sideEffects none
  // @returns {{x: number, y: number}} Canvas-space coordinates.
  const canvasPos = (e: PointerEvent): { x: number; y: number } => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
  };
  canvas.addEventListener('pointerdown', (e) => { last = canvasPos(e); canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', (e) => {
    if (!last) return;
    const p = canvasPos(e);
    const ctx = canvas.getContext('2d')!;
    ctx.strokeStyle = ($('attach-color') as HTMLInputElement).value;
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last = p;
  });
  for (const end of ['pointerup', 'pointercancel']) canvas.addEventListener(end, () => { last = null; });
}


/**
 * @sps renderer.convertToCard
 * @what Convert agent output into a kanban card on the active board (a first board is created when the project has none):
 *       title + full-text notes, and follow-up checklist lines become checklist
 *       items (done markers preserved via toggle).
 * @params {string} text - Agent output text.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM; shows a toast.
 * @returns {Promise<void>} Resolves when the card is on the board or the failure is shown.
 */
async function convertToCard(text: string): Promise<void> {
  const project = projectKey();
  if (!project) { needFolder('boards belong to a project'); return; }
  try {
    const board = activeBoard() ?? await window.nexus.boardsCreate(project, 'Board');
    if (!board.columns.length) { tell(`board '${board.name}' has no columns — add one in the Boards panel first.`); return; }
    const item = coreWorkitems.parseWorkItem(text) as { title: string; notes: string; tasks: Array<{ text: string; done: boolean }> };
    const card = await window.nexus.boardsAddCard(project, board.id, board.columns[0].id, item.title, item.notes);
    for (const t of item.tasks) {
      const added = await window.nexus.boardsAddChecklistItem(project, board.id, card.id, t.text);
      if (t.done) await window.nexus.boardsToggleChecklistItem(project, board.id, card.id, added.id);
    }
    state.activeBoardId = board.id;
    refreshBoards();
    toast(`Card '${item.title}' is on the board '${board.name}'${item.tasks.length ? ` with ${plural(item.tasks.length, 'task')}` : ''}.`, 'ok', { label: 'Show it', run: () => openOverlay('board') });
  } catch (e) { tell((e as Error).message, 'err'); }
}


/**
 * @sps renderer.refreshBoards
 * @params none
 * @what Fetch and render the project's kanban boards.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshBoards(): void {
  const project = projectKey();
  if (!project) { state.boards = []; state.activeBoardId = null; renderBoards(); return; }
  window.nexus.boardsList(project).then((list) => {
    state.boards = list;
    if (!list.some((b) => b.id === state.activeBoardId)) state.activeBoardId = list.length ? list[0].id : null;
    renderBoards();
  }).catch((e: Error) => boardMsg(e.message));
}


/**
 * @sps renderer.createBoard
 * @what Create a board with the usual three columns and show it.
 * @params {string} name - Its name.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function createBoard(name: string): void {
  const project = projectKey();
  if (!project) { needFolder('boards belong to a project'); return; }
  if (!name) { boardMsg('Give the board a name.'); $('board-name').focus(); return; }
  ($('board-name') as HTMLInputElement).value = '';
  runBoard(window.nexus.boardsCreate(project, name).then((b) => { state.activeBoardId = b.id; }));
}


/**
 * @sps renderer.wireBoards
 * @params none
 * @what Wire the board toolbar controls (select, create/remove board,
 *       milestones, add column).
 * @sideEffects Registers DOM listeners.
 * @returns {void}
 */
function wireBoards(): void {
  $('board-select').addEventListener('change', () => {
    state.activeBoardId = ($('board-select') as HTMLSelectElement).value || null;
    renderBoards();
  });
  $('board-create').addEventListener('click', () => createBoard(($('board-name') as HTMLInputElement).value.trim()));
  $('board-remove').addEventListener('click', () => {
    const project = projectKey();
    const board = activeBoard();
    if (!project || !board) return;
    if (!window.confirm(`Remove board '${board.name}' with all its columns and cards? This cannot be undone.`)) return;
    runBoard(window.nexus.boardsRemove(project, board.id));
  });
  $('milestone-add').addEventListener('click', () => {
    const project = projectKey();
    const board = activeBoard();
    const input = $('milestone-input') as HTMLInputElement;
    const due = $('milestone-due') as HTMLInputElement;
    const title = input.value.trim();
    if (!project || !board || !title) { input.focus(); return; }
    runBoard(window.nexus.boardsAddMilestone(project, board.id, title, due.value || undefined));
    input.value = '';
    due.value = '';
  });
  $('column-add').addEventListener('click', () => {
    const project = projectKey();
    const board = activeBoard();
    const input = $('column-name') as HTMLInputElement;
    const title = input.value.trim();
    if (!project || !board || !title) { input.focus(); return; }
    runBoard(window.nexus.boardsAddColumn(project, board.id, title));
    input.value = '';
  });
  onEnter('board-name', 'board-create');
  onEnter('milestone-input', 'milestone-add');
  onEnter('column-name', 'column-add');
}


/**
 * @sps renderer.colCards
 * @what List a column's cards in board order.
 * @params {BoardLite} board - Board to read.
 * @params {string} columnId - Column identifier.
 * @sideEffects none
 * @returns {CardLite[]} The column's cards, in order.
 */
function colCards(board: BoardLite, columnId: string): CardLite[] {
  return board.cards.filter((c) => c.columnId === columnId);
}


/**
 * @sps renderer.boardInput
 * @what Build a field that adds something on Enter and keeps the cursor for the next entry.
 * @params {string} hint - Placeholder.
 * @params {'card' | 'check'} what - What it adds.
 * @params {string} id - The column or card it belongs to.
 * @params {(text: string) => void} add - Adds the text.
 * @sideEffects Creates a detached DOM element; typing mutates boardEdit.
 * @returns {HTMLInputElement} The field.
 */
function boardInput(hint: string, what: 'card' | 'check', id: string, add: (text: string) => void): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = hint;
  input.dataset.edit = what + id;
  input.addEventListener('focus', () => { boardEdit = { id, what }; });
  input.addEventListener('blur', () => { if (!boardDrawing) boardEdit = null; });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !input.value.trim()) return;
    add(input.value.trim());
    input.value = '';
  });
  return input;
}


/**
 * @sps renderer.makeCard
 * @what Build one kanban card: title (click to rename), formatted notes (click to edit), checklist, milestone, and its
 *       actions. A card can be dragged to another place; the arrows do the same for the keyboard.
 * @params {BoardLite} board - Owning board.
 * @params {CardLite} card - Card to render.
 * @sideEffects Creates detached DOM elements; wires controls to IPC.
 * @returns {HTMLElement} The card element.
 */
function makeCard(board: BoardLite, card: CardLite): HTMLElement {
  const project = projectKey()!;
  const el = mkEl('div', 'kanban-card');
  el.dataset.card = card.id;
  el.draggable = true;
  el.addEventListener('dragstart', (e: DragEvent) => { e.dataTransfer?.setData('text/plain', card.id); el.classList.add('dragged'); });
  el.addEventListener('dragend', () => el.classList.remove('dragged'));

  const head = mkEl('div', 'kanban-card-head');
  const title = mkEl('span', 'kanban-card-title', card.title);
  title.title = 'Click to rename';
  title.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = card.title;
    input.className = 'kanban-rename';
    el.draggable = false;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
    input.addEventListener('blur', () => {
      if (boardDrawing) return;
      const t = input.value.trim();
      if (t && t !== card.title) runBoard(window.nexus.boardsUpdateCard(project, board.id, card.id, { title: t }));
      else renderBoards();
    });
    title.replaceWith(input);
    input.focus();
  });
  head.appendChild(title);
  const stone = board.milestones.find((m) => m.id === card.milestoneId);
  if (stone) head.appendChild(mkPill(stone.title, stone.done ? 'mute' : 'info'));
  el.appendChild(head);

  // Rich notes (markdown-lite; built from tokens, never from HTML).
  const editing = boardEdit?.id === card.id ? boardEdit.what : null;
  if (editing === 'notes') {
    const notes = document.createElement('textarea');
    notes.className = 'kanban-notes';
    notes.rows = 5;
    notes.placeholder = 'Notes. **bold**, lists and headings work.';
    notes.value = card.notes;
    notes.dataset.edit = 'notes' + card.id;
    el.draggable = false;
    notes.addEventListener('blur', () => {
      if (boardDrawing) return;
      boardEdit = null;
      if (notes.value !== card.notes) runBoard(window.nexus.boardsUpdateCard(project, board.id, card.id, { notes: notes.value }));
      else renderBoards();
    });
    el.appendChild(notes);
  } else if (card.notes.trim()) {
    const preview = mkEl('div', 'kanban-notes-preview rich');
    preview.title = 'Click to edit';
    renderNoteBlocks(coreNotes.parseNotes(card.notes), preview);
    preview.addEventListener('click', () => { boardEdit = { id: card.id, what: 'notes' }; renderBoards(); });
    el.appendChild(preview);
  }

  if (card.checklist.length || editing === 'check') {
    const list = mkEl('div', 'kanban-checklist');
    for (const item of card.checklist) {
      const row = mkEl('div', 'kanban-check-row');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = item.done;
      box.addEventListener('change', () => runBoard(window.nexus.boardsToggleChecklistItem(project, board.id, card.id, item.id)));
      row.append(box, mkEl('span', item.done ? 'done' : '', item.text),
        mkBtn('', { icon: 'x', title: 'Remove this task', click: () => runBoard(window.nexus.boardsRemoveChecklistItem(project, board.id, card.id, item.id)) }));
      list.appendChild(row);
    }
    list.appendChild(boardInput('add a task, Enter', 'check', card.id, (t) => runBoard(window.nexus.boardsAddChecklistItem(project, board.id, card.id, t))));
    el.appendChild(list);
  }

  const at = board.columns.findIndex((c) => c.id === card.columnId);
  const tools = mkEl('div', 'kanban-card-tools');
  // @sps renderer.makeCard.tool
  // @what Add one icon button to the card.
  // @params {string} name - Icon.
  // @params {string} tip - What it does.
  // @params {() => void} click - The action.
  // @params {boolean} [off] - True to show it disabled.
  // @sideEffects Mutates the detached card.
  // @returns {void}
  const tool = (name: string, tip: string, click: () => void, off = false): void => { tools.appendChild(mkBtn('', { icon: name, title: tip, disabled: off, click })); };
  tool('left', at > 0 ? `Move to ${board.columns[at - 1].title}` : 'It is in the first column', () => runBoard(window.nexus.boardsMoveCard(project, board.id, card.id, board.columns[at - 1].id)), at <= 0);
  tool('right', at < board.columns.length - 1 ? `Move to ${board.columns[at + 1].title}` : 'It is in the last column', () => runBoard(window.nexus.boardsMoveCard(project, board.id, card.id, board.columns[at + 1].id)), at >= board.columns.length - 1);
  tool('edit', card.notes ? 'Edit the notes' : 'Add notes', () => { boardEdit = { id: card.id, what: 'notes' }; renderBoards(); });
  tool('list', 'Add a task to the checklist', () => { boardEdit = { id: card.id, what: 'check' }; renderBoards(); });
  if (board.milestones.length) tool('flag', stone ? 'Milestone: ' + stone.title : 'Put it under a milestone', () => {
    void choose('Milestone', `Which milestone does “${card.title}” belong to?`, [...board.milestones.map((m) => ({ label: m.title, value: m.id, primary: m.id === card.milestoneId })), { label: 'None', value: '' }])
      .then((id) => { if (id !== null) runBoard(window.nexus.boardsUpdateCard(project, board.id, card.id, { milestoneId: id || null })); });
  });
  tool('clip', 'Documents and drawings', () => openAttachments(board, card));
  tool('download', 'Export as a document (RTF)', () => {
    window.nexus.boardsExportRtf(project, board.id, card.id).then((res) => {
      if (res.ok && res.path) {
        const file = { path: res.path, name: res.path.split(/[\\/]/).pop() ?? res.path };
        toast(`Exported as ${file.name}.`, 'ok', { label: 'Open', run: () => { void window.nexus.filesOpen(file.path); } });
        // Strata-style delivery: the exported file arrives as a chat file card.
        if (state.activeChat !== null) appendMessage(state.activeChat, 'system', '[delivered]', [file]);
      } else if (res.error !== 'cancelled') boardMsg(`The export failed: ${res.error}`);
    }).catch((e: Error) => boardMsg(e.message));
  });
  tool('trash', 'Remove the card', () => { if (window.confirm(`Remove card '${card.title}'?`)) runBoard(window.nexus.boardsRemoveCard(project, board.id, card.id)); });
  el.appendChild(tools);
  return el;
}


/**
 * @sps renderer.makeColumn
 * @what Build one column with its cards. A card dropped on it is placed where it was let go.
 * @params {BoardLite} board - Owning board.
 * @params {ColumnLite} col - The column.
 * @sideEffects Creates detached DOM elements; wires controls to IPC.
 * @returns {HTMLElement} The column.
 */
function makeColumn(board: BoardLite, col: ColumnLite): HTMLElement {
  const project = projectKey()!;
  const cards = colCards(board, col.id);
  const el = mkEl('div', 'kanban-col');
  const head = mkEl('div', 'kanban-col-head');
  head.append(mkEl('span', '', col.title), mkEl('span', 'badge', String(cards.length)),
    mkBtn('', { icon: 'trash', title: 'Remove this column with its cards', click: () => {
      if (window.confirm(`Remove column '${col.title}' and all ${cards.length} card(s) in it?`)) runBoard(window.nexus.boardsRemoveColumn(project, board.id, col.id));
    } }));
  const list = mkEl('div', 'kanban-cards');
  for (const card of cards) list.appendChild(makeCard(board, card));
  // @sps renderer.makeColumn.under
  // @what Find the card a dragged card would be placed before.
  // @params {number} y - Pointer position.
  // @sideEffects none
  // @returns {HTMLElement | undefined} That card, or undefined for the end of the column.
  const under = (y: number): HTMLElement | undefined => (Array.from(list.querySelectorAll('.kanban-card:not(.dragged)')) as HTMLElement[])
    .find((c) => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
  // @sps renderer.makeColumn.mark
  // @what Show where the card would go.
  // @params {HTMLElement | undefined} before - The card below that place.
  // @params {boolean} on - False to remove the mark.
  // @sideEffects Mutates DOM classes.
  // @returns {void}
  const mark = (before: HTMLElement | undefined, on: boolean): void => {
    el.classList.toggle('drop', on);
    for (const c of Array.from(list.children)) c.classList.toggle('drop-before', on && c === before);
  };
  el.addEventListener('dragover', (e: DragEvent) => { e.preventDefault(); mark(under(e.clientY), true); });
  el.addEventListener('dragleave', (e: DragEvent) => { if (!el.contains(e.relatedTarget as Node | null)) mark(undefined, false); });
  el.addEventListener('drop', (e: DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer?.getData('text/plain');
    const before = under(e.clientY)?.dataset.card ?? null;
    mark(undefined, false);
    if (id && id !== before && board.cards.some((c) => c.id === id)) runBoard(window.nexus.boardsMoveCard(project, board.id, id, col.id, before));
  });
  el.append(head, list, boardInput('add a card, Enter', 'card', col.id, (t) => runBoard(window.nexus.boardsAddCard(project, board.id, col.id, t))));
  return el;
}


/**
 * @sps renderer.renderBoards
 * @params none
 * @what Render the kanban panel: board selector, milestones, and the columns with their cards. A field the owner was entering something in gets the cursor back.
 * @sideEffects Mutates the DOM (#board-select, #milestone-list, #board-columns); moves the focus.
 * @returns {void}
 */
function renderBoards(): void {
  const board = activeBoard();
  fillSelect('board-select', state.boards.map((b) => [b.id, b.name]), state.activeBoardId ?? '').classList.toggle('hidden', !state.boards.length);
  for (const id of ['milestone-bar', 'board-addcol-row', 'board-remove']) $(id).classList.toggle('hidden', !board);
  const cols = $('board-columns');
  if (!board) {
    cols.replaceChildren(projectKey()
      ? emptyState('board', 'No board yet', 'A board has columns such as To Do, Doing and Done. Use “→ card” on an agent\'s message to put its result on the board.', [mkBtn('Create the first board', { icon: 'plus', cls: 'primary', click: () => createBoard('Board') })])
      : emptyState('folder', 'No project open', 'Boards belong to a project.', [openFolderBtn()]));
    return;
  }
  const project = projectKey()!;
  $('milestone-list').replaceChildren(...board.milestones.map((m) => {
    const row = mkEl('div', 'kanban-ms-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = m.done;
    box.addEventListener('change', () => runBoard(window.nexus.boardsToggleMilestone(project, board.id, m.id)));
    row.append(box, mkEl('span', m.done ? 'done' : '', m.title));
    if (m.due) row.appendChild(mkEl('span', !m.done && m.due < new Date().toISOString().slice(0, 10) ? 'warn-text' : 'muted', 'due ' + m.due));
    row.appendChild(mkBtn('', { icon: 'x', title: 'Remove this milestone', click: () => runBoard(window.nexus.boardsRemoveMilestone(project, board.id, m.id)) }));
    return row;
  }));
  const left = cols.scrollLeft;
  boardDrawing = true;
  cols.replaceChildren(...board.columns.map((c) => makeColumn(board, c)));
  boardDrawing = false;
  cols.scrollLeft = left;
  if (boardEdit && state.overlayOpen && state.overlayTab === 'board') (cols.querySelector(`[data-edit="${CSS.escape(boardEdit.what + boardEdit.id)}"]`) as HTMLElement | null)?.focus();
}
