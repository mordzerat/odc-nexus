'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { BoardStore, DEFAULT_COLUMNS } = require('../dist/core/boards.js');

const TEST_FILE = path.join(scratchDir('boards'), 'boards.json');

/**
 * @sps test.boardsSuite
 * @what Verify board/card/column/checklist/milestone lifecycle, ordering,
 * validation errors, and persistence across reload (test file cleaned up).
 * @sideEffects Writes and deletes data/boards-test.json inside the app directory.
 * @returns {void}
 */
test('boards: kanban lifecycle and persistence', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const store = new BoardStore(TEST_FILE);

  // Board creation with default columns.
  const board = store.createBoard('projA', 'Sprint 1');
  assert.strictEqual(board.name, 'Sprint 1');
  assert.deepStrictEqual(board.columns.map((c) => c.title), DEFAULT_COLUMNS);
  assert.strictEqual(store.listBoards('projA').length, 1);

  // Validation: empty names rejected.
  assert.throws(() => store.createBoard('projA', '   '), /empty/);
  assert.throws(() => store.addColumn('projA', board.id, ''), /empty/);
  assert.throws(() => store.addCard('projA', board.id, board.columns[0].id, ''), /empty/);

  // Cards land at the end of their column, not the board end.
  const [todo, doing, done] = board.columns;
  const c1 = store.addCard('projA', board.id, todo.id, 'first');
  const c2 = store.addCard('projA', board.id, doing.id, 'second');
  const c3 = store.addCard('projA', board.id, todo.id, 'third');
  let snap = store.listBoards('projA')[0];
  assert.deepStrictEqual(snap.cards.map((c) => c.title), ['first', 'third', 'second']);

  // Move within a column (before another card) and across columns.
  store.moveCard('projA', board.id, c3.id, todo.id, c1.id);
  snap = store.listBoards('projA')[0];
  assert.deepStrictEqual(snap.cards.map((c) => c.title), ['third', 'first', 'second']);
  store.moveCard('projA', board.id, c3.id, done.id);
  snap = store.listBoards('projA')[0];
  assert.deepStrictEqual(snap.cards.map((c) => c.title), ['first', 'second', 'third']);
  assert.strictEqual(snap.cards[2].columnId, done.id);
  assert.throws(() => store.moveCard('projA', board.id, c3.id, 'nope'), /not found/);
  assert.throws(() => store.moveCard('projA', board.id, c1.id, done.id, c1.id), /itself/);

  // Checklists.
  const item1 = store.addChecklistItem('projA', board.id, c1.id, 'draft');
  store.addChecklistItem('projA', board.id, c1.id, 'review');
  assert.throws(() => store.addChecklistItem('projA', board.id, c1.id, ''), /empty/);
  const toggled = store.toggleChecklistItem('projA', board.id, c1.id, item1.id);
  assert.strictEqual(toggled.done, true);
  snap = store.listBoards('projA')[0];
  assert.strictEqual(snap.cards[0].checklist.length, 2);
  assert.strictEqual(store.removeChecklistItem('projA', board.id, c1.id, item1.id), true);
  assert.strictEqual(store.removeChecklistItem('projA', board.id, c1.id, item1.id), false);

  // Milestones: attach, detach on removal.
  const ms = store.addMilestone('projA', board.id, 'MVP', '2026-12-31');
  store.updateCard('projA', board.id, c1.id, { milestoneId: ms.id, notes: 'ship it' });
  snap = store.listBoards('projA')[0];
  assert.strictEqual(snap.cards[0].milestoneId, ms.id);
  assert.strictEqual(snap.cards[0].notes, 'ship it');
  assert.throws(() => store.updateCard('projA', board.id, c1.id, { milestoneId: 'ghost' }), /not found/);
  const doneMs = store.toggleMilestone('projA', board.id, ms.id);
  assert.strictEqual(doneMs.done, true);
  store.removeMilestone('projA', board.id, ms.id);
  snap = store.listBoards('projA')[0];
  assert.strictEqual(snap.cards[0].milestoneId, null);
  assert.strictEqual(snap.milestones.length, 0);

  // Columns: add + guarded removal (cards go with the column).
  const extra = store.addColumn('projA', board.id, 'Blocked');
  store.addCard('projA', board.id, extra.id, 'stuck');
  assert.strictEqual(store.removeColumn('projA', board.id, extra.id), true);
  snap = store.listBoards('projA')[0];
  assert.ok(!snap.cards.some((c) => c.columnId === extra.id));
  // Guard: the last column cannot be removed.
  const remaining = store.listBoards('projA')[0].columns.map((c) => c.id);
  for (const id of remaining.slice(0, -1)) assert.strictEqual(store.removeColumn('projA', board.id, id), true);
  assert.throws(() => store.removeColumn('projA', board.id, remaining[remaining.length - 1]), /at least one column/);

  // Card removal and board removal (c3 survived in the last column).
  assert.strictEqual(store.removeCard('projA', board.id, c3.id), true);
  assert.strictEqual(store.removeCard('projA', board.id, c3.id), false);
  assert.strictEqual(store.removeBoard('projA', board.id), true);
  assert.strictEqual(store.listBoards('projA').length, 0);

  // Persistence: reload from disk reflects a fresh store.
  const b2 = store.createBoard('projB', 'Later');
  store.addCard('projB', b2.id, b2.columns[0].id, 'remember me');
  const reloaded = new BoardStore(TEST_FILE);
  const snapB = reloaded.listBoards('projB')[0];
  assert.strictEqual(snapB.cards[0].title, 'remember me');
  assert.deepStrictEqual(Object.keys(reloaded.snapshot()).sort(), ['projA', 'projB']);

  // Missing board surfaces a clear error through a mutating call.
  assert.throws(() => reloaded.addCard('projB', 'ghost', snapB.columns[0].id, 'x'), /not found/);
  fs.unlinkSync(TEST_FILE);
});