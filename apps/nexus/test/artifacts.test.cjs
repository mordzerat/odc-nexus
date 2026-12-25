'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { ArtifactStore, safeName } = require('../dist/core/artifacts.js');

const TEST_ROOT = scratchDir('artifacts');

/** 1x1 transparent PNG as a data URL (valid payload for round-trip tests). */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * @sps test.rmTree
 * @what Recursively delete a test directory tree (best effort).
 * @params {string} dir - Directory to remove.
 * @sideEffects Deletes files and directories.
 * @returns {void}
 */
function rmTree(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* absent is fine */ }
}

/**
 * @sps test.artifactsSuite
 * @what Verify name sanitization, document save/load/list/remove, PNG
 * drawing round-trip, validation errors, and traversal resistance.
 * @sideEffects Writes and deletes data/artifacts-test inside the app directory.
 * @returns {void}
 */
test('artifacts: documents and drawings per card', () => {
  rmTree(TEST_ROOT);
  const store = new ArtifactStore(TEST_ROOT);

  // Name sanitization: traversal and junk collapse to a safe segment.
  const trav = safeName('../../etc/passwd');
  assert.ok(!trav.includes('/') && !trav.includes('\\') && trav.length > 0);
  assert.strictEqual(safeName('..'), 'untitled');
  assert.strictEqual(safeName('my note v2!'), 'my_note_v2_');
  assert.strictEqual(safeName(''), 'untitled');

  // Documents: save, load, list, overwrite, remove.
  store.saveDoc('projA', 'card1', 'plan', '# Plan\n\nstep one');
  store.saveDoc('projA', 'card1', 'notes', 'plain notes');
  let list = store.list('projA', 'card1');
  assert.deepStrictEqual(list.map((m) => m.name).sort(), ['notes', 'plan']);
  assert.strictEqual(store.loadDoc('projA', 'card1', 'plan'), '# Plan\n\nstep one');
  store.saveDoc('projA', 'card1', 'plan', 'v2');
  assert.strictEqual(store.loadDoc('projA', 'card1', 'plan'), 'v2');
  assert.throws(() => store.loadDoc('projA', 'card1', 'ghost'), /not found/);

  // Drawings: PNG round-trip; invalid payloads rejected.
  const meta = store.saveDrawing('projA', 'card1', 'sketch', PNG);
  assert.strictEqual(meta.kind, 'drawing');
  assert.ok(meta.sizeBytes > 0);
  assert.strictEqual(store.loadDrawing('projA', 'card1', 'sketch'), PNG);
  assert.throws(() => store.saveDrawing('projA', 'card1', 'x', 'data:image/jpeg;base64,AAAA'), /PNG/);
  assert.throws(() => store.saveDrawing('projA', 'card1', 'x', ''), /PNG/);
  assert.throws(() => store.saveDrawing('projA', 'card1', 'x', 'data:image/png;base64,' + 'A'.repeat(8 * 1024 * 1024 + 1)), /size limit/);
  assert.throws(() => store.loadDrawing('projA', 'card1', 'ghost'), /not found/);

  // List includes both kinds; per-card isolation.
  list = store.list('projA', 'card1');
  assert.deepStrictEqual(list.map((m) => m.name).sort(), ['notes', 'plan', 'sketch']);
  assert.deepStrictEqual(store.list('projA', 'card2'), []);

  // Remove.
  assert.strictEqual(store.remove('projA', 'card1', { name: 'sketch', kind: 'drawing', sizeBytes: 0, updatedAt: '' }), true);
  assert.strictEqual(store.remove('projA', 'card1', { name: 'sketch', kind: 'drawing', sizeBytes: 0, updatedAt: '' }), false);
  assert.deepStrictEqual(store.list('projA', 'card1').map((m) => m.name).sort(), ['notes', 'plan']);

  rmTree(TEST_ROOT);
});