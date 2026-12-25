'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { SettingsStore } = require('../dist/core/settings.js');

const TEST_FILE = path.join(scratchDir('settings'), 'settings.json');

/**
 * @sps test.settingsSuite
 * @what Verify override merge, persistence, removal, and cleanup.
 * @sideEffects Writes and deletes data/settings-test.json inside the app directory.
 * @returns {void}
 */
test('settings: store lifecycle', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const store = new SettingsStore(TEST_FILE);
  assert.deepStrictEqual(store.all(), {});

  store.setRuntime('claude', { launchArgs: ['-p', '{prompt}'] });
  store.setRuntime('myapi', { api: true, provider: 'anthropic', model: 'm1' });
  assert.deepStrictEqual(store.all().claude.launchArgs, ['-p', '{prompt}']);

  const reloaded = new SettingsStore(TEST_FILE);
  assert.strictEqual(reloaded.all().myapi.provider, 'anthropic');
  assert.strictEqual(reloaded.removeRuntime('myapi'), true);
  assert.strictEqual(reloaded.removeRuntime('myapi'), false);
  assert.strictEqual(new SettingsStore(TEST_FILE).removeRuntime('myapi'), false);

  // Per-project concurrency ceilings: defaults, persistence, clamping.
  assert.deepStrictEqual(store.getProjectConcurrency('proj'), { maxOperations: 2, maxSubagents: 1, sessionTimeoutMinutes: 30 });
  store.setProjectConcurrency('proj', { maxOperations: 4, maxSubagents: 0 });
  const reloaded2 = new SettingsStore(TEST_FILE);
  assert.deepStrictEqual(reloaded2.getProjectConcurrency('proj'), { maxOperations: 4, maxSubagents: 0, sessionTimeoutMinutes: 30 });
  reloaded2.setProjectConcurrency('proj', { maxOperations: 99, maxSubagents: -3 });
  assert.deepStrictEqual(new SettingsStore(TEST_FILE).getProjectConcurrency('proj'), { maxOperations: 4, maxSubagents: 0, sessionTimeoutMinutes: 30 });

  // Per-session timeout (owner Q2): default 30 minutes, per-project config,
  // out-of-range falls back to the stored value, persistence, ms conversion.
  assert.strictEqual(store.getSessionTimeoutMs('proj'), 30 * 60000);
  store.setProjectConcurrency('proj', { sessionTimeoutMinutes: 5 });
  assert.strictEqual(store.getSessionTimeoutMs('proj'), 5 * 60000);
  // A ceilings-only patch must not wipe the stored timeout.
  store.setProjectConcurrency('proj', { maxOperations: 3 });
  assert.strictEqual(store.getSessionTimeoutMs('proj'), 5 * 60000);
  assert.strictEqual(new SettingsStore(TEST_FILE).getSessionTimeoutMs('proj'), 5 * 60000);
  // Invalid values fall back to the previous stored value, then to the default.
  store.setProjectConcurrency('fresh', { sessionTimeoutMinutes: -10 });
  assert.strictEqual(store.getSessionTimeoutMs('fresh'), 30 * 60000);
  store.setProjectConcurrency('proj', { sessionTimeoutMinutes: 99999 });
  assert.strictEqual(store.getSessionTimeoutMs('proj'), 5 * 60000);

  // G9 (owner Q3): per-project runtime disable list — permissive default,
  // sanitisation, persistence, and survival of ceiling patches.
  assert.deepStrictEqual(store.getDisabledRuntimes('proj'), []);
  store.setDisabledRuntimes('proj', ['codex', 'codex', '', '  ollama  ', 42, null]);
  assert.deepStrictEqual(store.getDisabledRuntimes('proj'), ['codex', 'ollama']);
  assert.deepStrictEqual(new SettingsStore(TEST_FILE).getDisabledRuntimes('proj'), ['codex', 'ollama']);
  // A ceilings-only patch must not wipe the disable list.
  store.setProjectConcurrency('proj', { maxOperations: 5 });
  assert.deepStrictEqual(store.getDisabledRuntimes('proj'), ['codex', 'ollama']);
  // Non-list input sanitises to empty (= all allowed).
  assert.deepStrictEqual(store.setDisabledRuntimes('proj', 'nope'), []);
  assert.deepStrictEqual(store.getDisabledRuntimes('proj'), []);

  // Tree-wide session ceiling (owner Q4): default 16, persists, clamps.
  assert.strictEqual(store.getTreeMaxSessions(), 16);
  store.setTreeMaxSessions(24);
  assert.strictEqual(new SettingsStore(TEST_FILE).getTreeMaxSessions(), 24);
  store.setTreeMaxSessions(999);
  assert.strictEqual(store.getTreeMaxSessions(), 16);
  store.setTreeMaxSessions(0);
  assert.strictEqual(store.getTreeMaxSessions(), 16);
  store.setTreeMaxSessions(24);

  // Machine-level default runtime (owner 2026-12-09): persists, trims, clears.
  assert.strictEqual(store.getDefaultRuntime(), '');
  store.setDefaultRuntime('  strata-api  ');
  assert.strictEqual(new SettingsStore(TEST_FILE).getDefaultRuntime(), 'strata-api');
  store.setDefaultRuntime('');
  // Owner Q9: the .nexus 'default' token is never stored as the machine default.
  assert.throws(() => store.setDefaultRuntime('default'), /token/);
  assert.strictEqual(store.getDefaultRuntime(), '');

  // Loop pass ceiling: unset falls back, set persists, out-of-range clamps.
  assert.strictEqual(store.getLoopMaxPasses(20), 20);
  store.setLoopMaxPasses(7);
  assert.strictEqual(new SettingsStore(TEST_FILE).getLoopMaxPasses(20), 7);
  store.setLoopMaxPasses(500);
  assert.strictEqual(new SettingsStore(TEST_FILE).getLoopMaxPasses(20), 500);
  store.setLoopMaxPasses(5e12);
  assert.strictEqual(new SettingsStore(TEST_FILE).getLoopMaxPasses(20), 2000000000);
  store.setLoopMaxPasses(-3);
  assert.strictEqual(new SettingsStore(TEST_FILE).getLoopMaxPasses(20), 1);

  // The owner's limits survive a restart and stay in range.
  store.setRelayLimits({ DOCUMENT: 50000, MAX_DEPTH: 0, PARENT: 'nope' });
  store.setPipelineCaps({ sections: { SUMMARY: 6000 }, relay: { PACKAGE: 40000 } });
  store.setNegotiationMaxRounds(500);
  const limits = new SettingsStore(TEST_FILE);
  assert.deepStrictEqual([limits.getRelayLimits().DOCUMENT, limits.getRelayLimits().MAX_DEPTH, limits.getNegotiationMaxRounds()], [50000, 1, 20]);
  assert.deepStrictEqual([limits.getPipelineCaps().sections.SUMMARY, limits.getPipelineCaps().relay.PACKAGE], [6000, 40000]);
  fs.unlinkSync(TEST_FILE);
});

/**
 * @sps test.loopSetupSuite
 * @what Verify that loops start as text only, the owner's choice persists next to the pass ceiling, and unknown values never grant tools.
 * @sideEffects Writes and deletes data/settings-test.json inside the app directory.
 * @returns {void}
 */
test('settings: loop tools and own runtimes', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const store = new SettingsStore(TEST_FILE);
  assert.deepStrictEqual(store.getLoopSetup(), { tools: 'off', ownRuntimes: false, pause: false });
  store.setLoopMaxPasses(7);
  assert.deepStrictEqual(store.setLoopSetup({ tools: 'write' }), { tools: 'write', ownRuntimes: false, pause: false });
  assert.deepStrictEqual(store.setLoopSetup({ ownRuntimes: true }), { tools: 'write', ownRuntimes: true, pause: false });
  const again = new SettingsStore(TEST_FILE);
  assert.deepStrictEqual(again.getLoopSetup(), { tools: 'write', ownRuntimes: true, pause: false });
  assert.strictEqual(again.getLoopMaxPasses(20), 7);
  assert.deepStrictEqual(again.setLoopSetup({ tools: 'everything', ownRuntimes: 'yes', pause: 'yes' }), { tools: 'off', ownRuntimes: false, pause: false });
  assert.strictEqual(again.setLoopSetup({ pause: true }).pause, true);
  again.setLoopMaxPasses(9);
  assert.strictEqual(again.setLoopSetup({ tools: 'read' }).tools, 'read');
  assert.strictEqual(again.getLoopMaxPasses(20), 9);
  fs.unlinkSync(TEST_FILE);
});
