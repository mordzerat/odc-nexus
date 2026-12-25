'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// The panels load the compiled src/core modules through dist/renderer/core-bundle.js (made by build-core-bundle.cjs).
// It must load without a page and behave like the modules it is made from.

/**
 * @sps test.bundleSuite
 * @what The bundle loads without a DOM, exposes every module the panels
 *       require, and its pure functions agree with the core originals they
 *       are generated from.
 * @params none
 * @sideEffects none
 * @returns {void}
 */
test('core-bundle: loads, exposes every panel module, matches core originals', () => {
  const bundlePath = path.join(__dirname, '..', 'dist', 'renderer', 'core-bundle.js');
  assert.ok(fs.existsSync(bundlePath), 'core-bundle.js missing — run npm run build');
  const code = fs.readFileSync(bundlePath, 'utf8');
  // Load in a bare context: no window, no DOM, no document.
  const ctx = vm.createContext({});
  vm.runInContext(code, ctx, { filename: 'core-bundle.js' });
  const cb = ctx.coreBundle;
  assert.ok(cb && typeof cb.require === 'function', 'coreBundle.require missing');
  for (const name of ['notes', 'workitems', 'node-state', 'agent-tree', 'git-status', 'runtime-registry', 'concurrency', 'child-env']) {
    assert.ok(cb.require(name), `bundle module '${name}' failed to load`);
  }
  // Spot-check behaviour against the core originals the bundle wraps.
  const coreAgentTree = require('../dist/core/agent-tree.js');
  const coreNotes = require('../dist/core/notes.js');
  const coreGitStatus = require('../dist/core/git-status.js');
  const coreRegistry = require('../dist/core/runtime-registry.js');
  const entries = [
    { name: 'A', runtime: 'claude', running: false },
    { name: 'B', runtime: 'codex', running: true },
  ];
  // Cross-realm objects (the bundle runs in its own VM context) have different
  // prototypes, so compare JSON round-trips, not deepStrictEqual.
  /**
   * @sps test.bundleSuite.json
   * @what JSON round-trip a value so cross-realm prototypes do not affect comparison.
   * @params {any} v - The value to normalise.
   * @sideEffects none
   * @returns {any} The plain-JSON copy of v.
   */
  const json = (v) => JSON.parse(JSON.stringify(v));
  assert.deepStrictEqual(json(cb.require('agent-tree').planBulkSwap(entries, { field: 'all' })), json(coreAgentTree.planBulkSwap(entries, { field: 'all' })));
  assert.strictEqual(cb.require('agent-tree').planSingleSwap(true, false), coreAgentTree.planSingleSwap(true, false));
  assert.deepStrictEqual(json(cb.require('notes').parseInline('**b** `c`')), json(coreNotes.parseInline('**b** `c`')));
  assert.deepStrictEqual(
    json(cb.require('git-status').changedPaths(['M  a.ts', 'R  old.ts -> new.ts', 'M  a.ts'])),
    json(coreGitStatus.changedPaths(['M  a.ts', 'R  old.ts -> new.ts', 'M  a.ts'])));
  /**
   * @sps test.bundleSuite.usable
   * @what Fixture predicate: whether a runtime id counts as usable here.
   * @params {string} id - Runtime id.
   * @sideEffects none
   * @returns {boolean} True when usable.
   */
  const usable = (id) => id === 'claude' || id === 'strata-api';
  assert.strictEqual(
    cb.require('runtime-registry').resolveNodeRuntime('claude', 'strata-api', usable, ['claude']),
    coreRegistry.resolveNodeRuntime('claude', 'strata-api', usable, ['claude']));
  // Node built-ins are inert stubs, and an unknown module fails loudly.
  assert.throws(() => cb.require('no-such-module'), /no module/);
});
