'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { scopedChildEnv, CHILD_ENV_ALLOWLIST } = require('../dist/core/child-env.js');

/**
 * @sps test.childEnvSuite
 * @what Verify the scoped child environment keeps only allow-listed variables
 *       and the caller's explicit extras (G4/G7: no secret inheritance).
 * @sideEffects none
 * @returns {void}
 */
test('child-env: allow-list scoping', () => {
  // Simulate a hostile ambient environment: provider keys as env vars.
  const saved = { ...process.env };
  process.env.OPENAI_API_KEY = 'sk-secret-test';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret-test';
  process.env.GITHUB_TOKEN = 'ghp_secret_test';
  try {
    const env = scopedChildEnv();
    assert.strictEqual(env.OPENAI_API_KEY, undefined);
    assert.strictEqual(env.ANTHROPIC_API_KEY, undefined);
    assert.strictEqual(env.GITHUB_TOKEN, undefined);
    // The allow-listed basics survive when the host has them.
    for (const name of ['PATH', 'SystemRoot', 'USERPROFILE']) {
      const key = Object.keys(process.env).find((k) => k.toUpperCase() === name.toUpperCase());
      if (key !== undefined) assert.strictEqual(env[key], process.env[key], name + ' must pass through');
    }
    // Explicit extras are added (e.g. ELECTRON_RUN_AS_NODE for test runs).
    const env2 = scopedChildEnv({ ELECTRON_RUN_AS_NODE: '1' });
    assert.strictEqual(env2.ELECTRON_RUN_AS_NODE, '1');
    assert.strictEqual(env2.OPENAI_API_KEY, undefined);
    // Extras cannot smuggle a name onto the allow-list check: they are added
    // verbatim, so callers must never pass secrets (single chokepoint review).
    assert.ok(CHILD_ENV_ALLOWLIST.includes('PATH'));
    assert.ok(!CHILD_ENV_ALLOWLIST.some((n) => /key|token|secret/i.test(n)));
  } finally {
    // Restore the ambient environment exactly.
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});