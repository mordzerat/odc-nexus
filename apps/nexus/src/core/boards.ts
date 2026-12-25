/**
 * boards.ts — Kanban work boards with milestones and per-card checklists
 * (FOUNDATION.MD §5 Phase 2, first item). State persists as JSON per project
 * inside the app's own data directory (apps/nexus/SECURITY.md §4), following
 * the usage.ts pattern. Boards are local productivity state only — nothing
 * here performs network egress.
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { randomUUID } from 'crypto';

/** One checklist item on a card. */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/** One card on a board; `columnId` places it, array order gives ordering. */
export interface Card {
  id: string;
  columnId: string;
  title: string;
  notes: string;
  milestoneId: string | null;
  checklist: ChecklistItem[];
  createdAt: string;
  updatedAt: string;
}

/** A board-level milestone that cards may attach to. */
export interface Milestone {
  id: string;
  title: string;
  due: string | null;
  done: boolean;
}

/** One column (lane) of a board. */
export interface Column {
  id: string;
  title: string;
}

/** A kanban board: columns, cards (flat, ordered), and milestones. */
export interface Board {
  id: string;
  name: string;
  columns: Column[];
  cards: Card[];
  milestones: Milestone[];
  createdAt: string;
  updatedAt: string;
}

/** Per-project map of boards. */
export type BoardMap = Record<string, Board[]>;

/** Default columns every new board starts with. */
export const DEFAULT_COLUMNS = ['To Do', 'Doing', 'Done'];

/** Fields that updateCard may change on a card. */
export interface CardPatch {
  title?: string;
  notes?: string;
  milestoneId?: string | null;
}

/**
 * @sps boards.newId
 * @params none
 * @what Generate a short unique identifier.
 * @sideEffects none
 * @returns {string} A random UUID.
 */
function newId(): string {
  return randomUUID();
}

/**
 * @sps boards.nowIso
 * @params none
 * @what Produce the current timestamp in ISO form.
 * @sideEffects none
 * @returns {string} ISO-8601 timestamp.
 */
function nowIso(): string {
  return new Date().toISOString();
}

/**
 * @sps boards.BoardStore
 * @what Manage per-project kanban boards (columns, cards, checklists,
 * milestones) with JSON persistence.
 */
export class BoardStore {
  private doc: BoardMap = {};
  private quarantinedPath: string | null = null;

  /**
   * @sps boards.BoardStore.constructor
   * @what Load persisted boards from the given file if present. G11: a corrupt
   *       file is quarantined (moved aside) instead of being silently reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/boards.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'boards.json')) {
    const loaded = loadJsonSafe<BoardMap>(this.filePath);
    this.doc = loaded.doc ?? {};
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`boards: corrupt state file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps boards.BoardStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps boards.BoardStore.save
   * @params none
   * @what Write the board map to the state file atomically (G11: tmp + rename).
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: board loss must never break the app */ }
  }

  /**
   * @sps boards.BoardStore.projectBoards
   * @what Get or create the board list for a project.
   * @params {string} project - Project key.
   * @sideEffects Creates an empty list when missing.
   * @returns {Board[]} The project's boards (live references).
   */
  private projectBoards(project: string): Board[] {
    if (!this.doc[project]) this.doc[project] = [];
    return this.doc[project];
  }

  /**
   * @sps boards.BoardStore.findBoard
   * @what Locate a board inside a project.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @sideEffects none
   * @returns {Board} The board (live reference).
   * @throws {Error} When the board does not exist in the project.
   */
  private findBoard(project: string, boardId: string): Board {
    const b = this.projectBoards(project).find((x) => x.id === boardId);
    if (!b) throw new Error(`board '${boardId}' not found in project '${project}'`);
    return b;
  }

  /**
   * @sps boards.BoardStore.findCard
   * @what Locate a card inside a board.
   * @params {Board} board - Board containing the card.
   * @params {string} cardId - Card identifier.
   * @sideEffects none
   * @returns {Card} The card (live reference).
   * @throws {Error} When the card does not exist on the board.
   */
  private findCard(board: Board, cardId: string): Card {
    const c = board.cards.find((x) => x.id === cardId);
    if (!c) throw new Error(`card '${cardId}' not found on board '${board.name}'`);
    return c;
  }

  /**
   * @sps boards.BoardStore.listBoards
   * @what Read a snapshot of all boards for a project.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {Board[]} Deep copy of the project's boards.
   */
  listBoards(project: string): Board[] {
    return JSON.parse(JSON.stringify(this.projectBoards(project))) as Board[];
  }

  /**
   * @sps boards.BoardStore.createBoard
   * @what Create a board with the default columns (To Do / Doing / Done).
   * @params {string} project - Project key.
   * @params {string} name - Board name.
   * @sideEffects Persists the new board.
   * @returns {Board} The created board.
   * @throws {Error} When the name is empty.
   */
  createBoard(project: string, name: string): Board {
    const title = name.trim();
    if (!title) throw new Error('board name must not be empty');
    const board: Board = {
      id: newId(),
      name: title,
      columns: DEFAULT_COLUMNS.map((t) => ({ id: newId(), title: t })),
      cards: [],
      milestones: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.projectBoards(project).push(board);
    this.save();
    return JSON.parse(JSON.stringify(board)) as Board;
  }

  /**
   * @sps boards.BoardStore.removeBoard
   * @what Delete a board from a project.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a board was removed.
   */
  removeBoard(project: string, boardId: string): boolean {
    const list = this.projectBoards(project);
    const i = list.findIndex((x) => x.id === boardId);
    if (i === -1) return false;
    list.splice(i, 1);
    this.save();
    return true;
  }

  /**
   * @sps boards.BoardStore.addColumn
   * @what Append a column to a board.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} title - Column title.
   * @sideEffects Persists the change.
   * @returns {Column} The created column.
   * @throws {Error} When the title is empty.
   */
  addColumn(project: string, boardId: string, title: string): Column {
    const t = title.trim();
    if (!t) throw new Error('column title must not be empty');
    const board = this.findBoard(project, boardId);
    const col: Column = { id: newId(), title: t };
    board.columns.push(col);
    board.updatedAt = nowIso();
    this.save();
    return { ...col };
  }

  /**
   * @sps boards.BoardStore.removeColumn
   * @what Delete a column and its cards; refuses to remove the last column.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} columnId - Column identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a column was removed.
   * @throws {Error} When removing would leave the board without columns.
   */
  removeColumn(project: string, boardId: string, columnId: string): boolean {
    const board = this.findBoard(project, boardId);
    if (board.columns.length <= 1) throw new Error('a board needs at least one column');
    const i = board.columns.findIndex((c) => c.id === columnId);
    if (i === -1) return false;
    board.columns.splice(i, 1);
    board.cards = board.cards.filter((c) => c.columnId !== columnId);
    board.updatedAt = nowIso();
    this.save();
    return true;
  }

  /**
   * @sps boards.BoardStore.addCard
   * @what Add a card to a column (appended after the column's last card).
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} columnId - Target column.
   * @params {string} title - Card title.
   * @params {string} [notes] - Optional initial notes.
   * @sideEffects Persists the new card.
   * @returns {Card} The created card.
   * @throws {Error} When the title is empty or the column does not exist.
   */
  addCard(project: string, boardId: string, columnId: string, title: string, notes = ''): Card {
    const t = title.trim();
    if (!t) throw new Error('card title must not be empty');
    const board = this.findBoard(project, boardId);
    if (!board.columns.some((c) => c.id === columnId)) throw new Error(`column '${columnId}' not found`);
    const card: Card = {
      id: newId(),
      columnId,
      title: t,
      notes,
      milestoneId: null,
      checklist: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const lastInCol = board.cards.map((c) => c.columnId).lastIndexOf(columnId);
    if (lastInCol === -1) board.cards.push(card);
    else board.cards.splice(lastInCol + 1, 0, card);
    board.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(card)) as Card;
  }

  /**
   * @sps boards.BoardStore.updateCard
   * @what Patch a card's title, notes, or attached milestone.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card identifier.
   * @params {CardPatch} patch - Fields to change.
   * @sideEffects Persists the change.
   * @returns {Card} The updated card.
   * @throws {Error} When the card does not exist or the patch is empty.
   */
  updateCard(project: string, boardId: string, cardId: string, patch: CardPatch): Card {
    const board = this.findBoard(project, boardId);
    const card = this.findCard(board, cardId);
    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new Error('card title must not be empty');
      card.title = t;
    }
    if (patch.notes !== undefined) card.notes = patch.notes;
    if (patch.milestoneId !== undefined) {
      if (patch.milestoneId !== null && !board.milestones.some((m) => m.id === patch.milestoneId)) {
        throw new Error(`milestone '${patch.milestoneId}' not found`);
      }
      card.milestoneId = patch.milestoneId;
    }
    card.updatedAt = nowIso();
    board.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(card)) as Card;
  }

  /**
   * @sps boards.BoardStore.moveCard
   * @what Move a card to a column and position (before another card, or at
   * the end of the column when `beforeCardId` is null).
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card to move.
   * @params {string} toColumnId - Destination column.
   * @params {string | null} [beforeCardId] - Insert before this card in the
   * destination column (null appends to the column end).
   * @sideEffects Persists the move.
   * @returns {Card} The moved card.
   * @throws {Error} When the card or destination column does not exist.
   */
  moveCard(project: string, boardId: string, cardId: string, toColumnId: string, beforeCardId: string | null = null): Card {
    const board = this.findBoard(project, boardId);
    const card = this.findCard(board, cardId);
    if (!board.columns.some((c) => c.id === toColumnId)) throw new Error(`column '${toColumnId}' not found`);
    if (beforeCardId !== null && beforeCardId === cardId) throw new Error('a card cannot be placed before itself');
    board.cards = board.cards.filter((c) => c.id !== cardId);
    card.columnId = toColumnId;
    card.updatedAt = nowIso();
    let insertAt: number;
    if (beforeCardId !== null) {
      const idx = board.cards.findIndex((c) => c.id === beforeCardId);
      if (idx === -1) throw new Error(`card '${beforeCardId}' not found`);
      insertAt = idx;
    } else {
      const lastInCol = board.cards.map((c) => c.columnId).lastIndexOf(toColumnId);
      if (lastInCol === -1) {
        board.cards.push(card);
        board.updatedAt = nowIso();
        this.save();
        return JSON.parse(JSON.stringify(card)) as Card;
      }
      insertAt = lastInCol + 1;
    }
    board.cards.splice(insertAt, 0, card);
    board.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(card)) as Card;
  }

  /**
   * @sps boards.BoardStore.removeCard
   * @what Delete a card from its board.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a card was removed.
   */
  removeCard(project: string, boardId: string, cardId: string): boolean {
    const board = this.findBoard(project, boardId);
    const i = board.cards.findIndex((c) => c.id === cardId);
    if (i === -1) return false;
    board.cards.splice(i, 1);
    board.updatedAt = nowIso();
    this.save();
    return true;
  }

  /**
   * @sps boards.BoardStore.addChecklistItem
   * @what Append a checklist item to a card.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card identifier.
   * @params {string} text - Item text.
   * @sideEffects Persists the new item.
   * @returns {ChecklistItem} The created item.
   * @throws {Error} When the text is empty.
   */
  addChecklistItem(project: string, boardId: string, cardId: string, text: string): ChecklistItem {
    const t = text.trim();
    if (!t) throw new Error('checklist item text must not be empty');
    const board = this.findBoard(project, boardId);
    const card = this.findCard(board, cardId);
    const item: ChecklistItem = { id: newId(), text: t, done: false };
    card.checklist.push(item);
    card.updatedAt = nowIso();
    board.updatedAt = nowIso();
    this.save();
    return { ...item };
  }

  /**
   * @sps boards.BoardStore.toggleChecklistItem
   * @what Flip a checklist item's done state.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card identifier.
   * @params {string} itemId - Checklist item identifier.
   * @sideEffects Persists the toggle.
   * @returns {ChecklistItem} The toggled item.
   * @throws {Error} When the item does not exist.
   */
  toggleChecklistItem(project: string, boardId: string, cardId: string, itemId: string): ChecklistItem {
    const board = this.findBoard(project, boardId);
    const card = this.findCard(board, cardId);
    const item = card.checklist.find((x) => x.id === itemId);
    if (!item) throw new Error(`checklist item '${itemId}' not found`);
    item.done = !item.done;
    card.updatedAt = nowIso();
    board.updatedAt = nowIso();
    this.save();
    return { ...item };
  }

  /**
   * @sps boards.BoardStore.removeChecklistItem
   * @what Delete a checklist item from a card.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} cardId - Card identifier.
   * @params {string} itemId - Checklist item identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when an item was removed.
   */
  removeChecklistItem(project: string, boardId: string, cardId: string, itemId: string): boolean {
    const board = this.findBoard(project, boardId);
    const card = this.findCard(board, cardId);
    const i = card.checklist.findIndex((x) => x.id === itemId);
    if (i === -1) return false;
    card.checklist.splice(i, 1);
    card.updatedAt = nowIso();
    board.updatedAt = nowIso();
    this.save();
    return true;
  }

  /**
   * @sps boards.BoardStore.addMilestone
   * @what Add a milestone to a board.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} title - Milestone title.
   * @params {string} [due] - Optional due date (any human-readable string).
   * @sideEffects Persists the new milestone.
   * @returns {Milestone} The created milestone.
   * @throws {Error} When the title is empty.
   */
  addMilestone(project: string, boardId: string, title: string, due?: string): Milestone {
    const t = title.trim();
    if (!t) throw new Error('milestone title must not be empty');
    const board = this.findBoard(project, boardId);
    const ms: Milestone = { id: newId(), title: t, due: due && due.trim() ? due.trim() : null, done: false };
    board.milestones.push(ms);
    board.updatedAt = nowIso();
    this.save();
    return { ...ms };
  }

  /**
   * @sps boards.BoardStore.toggleMilestone
   * @what Flip a milestone's done state.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} milestoneId - Milestone identifier.
   * @sideEffects Persists the toggle.
   * @returns {Milestone} The toggled milestone.
   * @throws {Error} When the milestone does not exist.
   */
  toggleMilestone(project: string, boardId: string, milestoneId: string): Milestone {
    const board = this.findBoard(project, boardId);
    const ms = board.milestones.find((x) => x.id === milestoneId);
    if (!ms) throw new Error(`milestone '${milestoneId}' not found`);
    ms.done = !ms.done;
    board.updatedAt = nowIso();
    this.save();
    return { ...ms };
  }

  /**
   * @sps boards.BoardStore.removeMilestone
   * @what Delete a milestone and detach it from any cards.
   * @params {string} project - Project key.
   * @params {string} boardId - Board identifier.
   * @params {string} milestoneId - Milestone identifier.
   * @sideEffects Persists the removal and card detachment.
   * @returns {boolean} True when a milestone was removed.
   */
  removeMilestone(project: string, boardId: string, milestoneId: string): boolean {
    const board = this.findBoard(project, boardId);
    const i = board.milestones.findIndex((x) => x.id === milestoneId);
    if (i === -1) return false;
    board.milestones.splice(i, 1);
    for (const c of board.cards) if (c.milestoneId === milestoneId) c.milestoneId = null;
    board.updatedAt = nowIso();
    this.save();
    return true;
  }

  /**
   * @sps boards.BoardStore.snapshot
   * @params none
   * @what Read a deep-copy snapshot of the whole board map.
   * @sideEffects none
   * @returns {BoardMap} Deep copy of all projects' boards.
   */
  snapshot(): BoardMap {
    return JSON.parse(JSON.stringify(this.doc)) as BoardMap;
  }
}