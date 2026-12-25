'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { saveJsonAtomic, writeFileAtomic, loadJsonSafe, debounceSave } = require('../dist/core/store-io.js');
const { SettingsStore } = require('../dist/core/settings.js');

const DIR = scratchDir('store-io');
const FILE = path.join(DIR, 'doc.json');

/**
 * @sps test.cleanupStoreIo
 * @what Remove the store-io test directory and everything in it.
 * @params none
 * @sideEffects Deletes data/store-io-test inside the app directory.
 * @returns {void}
 */
function cleanup() {
  fs.rmSync(DIR, { recursive: true, force: true });
}

/**
 * @sps test.storeIoSuite
 * @what Verify G11/G12 store I/O: atomic writes leave no temp files, corrupt
 *       files are quarantined instead of silently reset, and debounced saves
 *       coalesce and flush.
 * @sideEffects Writes and deletes files under data/store-io-test inside the app directory.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('store-io: atomic writes, quarantine, debounce', async () => {
  cleanup();
  try {
    // Atomic JSON write: content correct, no .tmp left behind, directory made.
    saveJsonAtomic(FILE, { a: 1, nested: { b: [1, 2] } });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')), { a: 1, nested: { b: [1, 2] } });
    assert.strictEqual(fs.existsSync(FILE + '.tmp'), false);
    // Overwrite keeps the same guarantee.
    saveJsonAtomic(FILE, { a: 2 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')), { a: 2 });
    assert.strictEqual(fs.existsSync(FILE + '.tmp'), false);

    // Text-atomic write (tree files, reports).
    const txt = path.join(DIR, 'tree.nexus');
    writeFileAtomic(txt, 'root: X\n');
    assert.strictEqual(fs.readFileSync(txt, 'utf8'), 'root: X\n');
    assert.strictEqual(fs.existsSync(txt + '.tmp'), false);

    // Missing file loads as ok/null (not an error, nothing quarantined).
    let r = loadJsonSafe(path.join(DIR, 'absent.json'));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.doc, null);
    assert.strictEqual(r.quarantined, null);

    // Corrupt file is moved aside — the evidence survives, the live path frees.
    fs.writeFileSync(FILE, '{ truncated junk', 'utf8');
    r = loadJsonSafe(FILE);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.doc, null);
    assert.ok(r.quarantined && r.quarantined.startsWith(FILE), 'quarantine path expected');
    assert.strictEqual(fs.existsSync(FILE), false, 'live file must be moved, not overwritten');
    assert.ok(fs.readFileSync(r.quarantined, 'utf8').includes('truncated junk'), 'evidence preserved');

    // A store built on the quarantined path starts clean AND keeps the evidence
    // when it saves (SettingsStore is the representative store).
    const settingsFile = path.join(DIR, 'settings.json');
    fs.writeFileSync(settingsFile, 'not json', 'utf8');
    const store = new SettingsStore(settingsFile);
    assert.ok(store.getQuarantined(), 'store must report the quarantine');
    assert.deepStrictEqual(store.all(), {});
    store.setRuntime('claude', { launchArgs: ['-p', '{prompt}'] });
    // The corrupt evidence is still on disk next to the new settings file.
    const quarantinedFiles = fs.readdirSync(DIR).filter((f) => f.startsWith('settings.json.corrupt-'));
    assert.strictEqual(quarantinedFiles.length, 1);
    assert.ok(fs.readFileSync(path.join(DIR, quarantinedFiles[0]), 'utf8') === 'not json');

    // Debounced saves coalesce a burst into one write and flush immediately.
    let writes = 0;
    const saver = debounceSave(() => { writes += 1; }, 50);
    for (let i = 0; i < 20; i++) saver.schedule();
    assert.strictEqual(writes, 0, 'no write before the delay');
    assert.strictEqual(saver.pending(), true);
    await new Promise((res) => setTimeout(res, 120));
    assert.strictEqual(writes, 1, 'burst must coalesce into one write');
    assert.strictEqual(saver.pending(), false);
    saver.flush();
    assert.strictEqual(writes, 2, 'flush writes immediately');
    // Flush with nothing pending still writes (quit-time guarantee).
    saver.flush();
    assert.strictEqual(writes, 3);
  } finally {
    cleanup();
  }
});

/**
 * @sps test.storeIoRetrySuite
 * @what Verify that a save survives a file another program holds open for a moment, and that lasting and unrelated errors still surface.
 * @sideEffects Patches fs.renameSync during the test; writes and deletes one file under data/ inside the app directory.
 * @returns {void}
 */
test('store-io: a briefly locked file does not lose the save', () => {
  const file = path.join(scratchDir('store-io-retry'), 'store-io-retry.json');
  const real = fs.renameSync;
  let left = 0;
  let tries = 0;
  // @sps test.storeIoLockedRename
  // @what Fail with the given code while `left` is above zero, then rename for real.
  // @params {string} code - Error code.
  // @sideEffects Patches fs.renameSync.
  // @returns {void}
  const lock = (code) => { tries = 0; fs.renameSync = (a, b) => { tries += 1; if (left-- > 0) throw Object.assign(new Error(code), { code }); real(a, b); }; };
  try {
    left = 3;
    lock('EPERM');
    saveJsonAtomic(file, { v: 1 });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).v, 1);
    assert.strictEqual(tries, 4);
    left = 1000;
    lock('ENOSPC');
    assert.throws(() => writeFileAtomic(file, 'x'), /ENOSPC/);
    assert.strictEqual(tries, 1, 'other errors are not retried');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).v, 1, 'the old content is intact');
  } finally {
    fs.renameSync = real;
    for (const f of [file, file + '.tmp']) fs.rmSync(f, { force: true });
  }
});
