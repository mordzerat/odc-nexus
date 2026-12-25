'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { LIMIT_PRESET_CONTEXT, allLimitPresets } = require('../dist/core/limits-presets.js');
const { RELAY_LIMITS, clampRelayLimit } = require('../dist/core/relay.js');
const { mergePipelineCaps } = require('../dist/core/pipeline.js');

/**
 * @sps test.limitsPresetsSuite
 * @what Verify that the lowest preset is the built-in default, and that every preset can be saved unchanged and fits the context size it is made for.
 * @sideEffects none
 * @returns {void}
 */
test('limits presets: low is the default, every preset can be saved and fits its context', () => {
  const all = allLimitPresets();
  assert.deepStrictEqual(all.low.relay, RELAY_LIMITS);
  assert.deepStrictEqual(all.low.pipeline, mergePipelineCaps());
  for (const [name, p] of Object.entries(all)) {
    for (const [key, value] of Object.entries(p.relay)) assert.strictEqual(clampRelayLimit(key, value), value, name + '.' + key);
    assert.deepStrictEqual(mergePipelineCaps(p.pipeline), p.pipeline, name);
    assert.ok((p.relay.PARENT + p.relay.DOCUMENT + p.relay.PRIOR_TOTAL) / 4 < LIMIT_PRESET_CONTEXT[name], name + ' fits its context');
  }
});
