'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { detectRuntimes, RUNTIMES, resolveNodeRuntime, effectiveRuntimes, isLocalAddress, localRuntimeIds, resolveSpawnTarget } = require('../dist/core/runtime-registry.js');

/**
 * @sps test.runtimeRegistrySuite
 * @what Verify allow-list behaviour and injected CLI/API probes (never spawns or connects for real).
 * @sideEffects none
 * @returns {void}
 */
test('runtime-registry: allow-list and detection', async () => {
  const ids = RUNTIMES.map((r) => r.id);
  assert.ok(ids.includes('strata') && ids.includes('claude') && ids.includes('codex'));
  assert.ok(ids.includes('strata-api') && ids.includes('opencode') && ids.includes('ollama'));
  assert.ok(ids.includes('maya-api'));

  const result = await detectRuntimes(
    {},
    (exe) => ({ available: exe === 'claude', version: 'x.y.z' }),
    async (baseUrl) => baseUrl.includes('47831'),
    (id) => id === 'anthropic',
  );
  assert.strictEqual(result.claude.available, true);
  assert.strictEqual(result.strata.available, false);
  assert.strictEqual(result['strata-api'].available, true);
  // Maya is configured by default (port 8080) but not running here: unavailable, not "not configured".
  assert.strictEqual(result['maya-api'].available, false);
  assert.notStrictEqual(result['maya-api'].version, 'not configured');
});

/**
 * @sps test.effectiveRuntimesSuite
 * @what Verify defaults, user overrides, hidden flags, and custom anthropic runtimes.
 * @sideEffects none
 * @returns {void}
 */
test('runtime-registry: effective merge', () => {
  const { effectiveRuntimes } = require('../dist/core/runtime-registry.js');

  const base = effectiveRuntimes({});
  const claude = base.find((r) => r.id === 'claude');
  assert.deepStrictEqual(claude.launchArgs, ['-p']); // prompt goes on stdin
  assert.strictEqual(claude.builtin, true);

  const merged = effectiveRuntimes({
    claude: { launchArgs: ['-p', '{prompt}', '--model', 'x'] },
    codex: { hidden: true },
    myclaude: { api: true, provider: 'anthropic' },
  });
  assert.deepStrictEqual(merged.find((r) => r.id === 'claude').launchArgs, ['-p', '{prompt}', '--model', 'x']);
  assert.strictEqual(merged.find((r) => r.id === 'codex').hidden, true);
  const custom = merged.find((r) => r.id === 'myclaude');
  assert.strictEqual(custom.api, true);
  assert.strictEqual(custom.provider, 'anthropic');
  assert.strictEqual(custom.builtin, false);

  // Owner-configurable custom CLI runtime (D11).
  const withCli = effectiveRuntimes({ mytool: { exe: 'mytool', launchArgs: ['--flag', '{prompt}'] } });
  const cli = withCli.find((r) => r.id === 'mytool');
  assert.strictEqual(cli.api, false);
  assert.strictEqual(cli.exe, 'mytool');
  assert.deepStrictEqual(cli.launchArgs, ['--flag', '{prompt}']);
  assert.strictEqual(cli.builtin, false);

  // Windows shim resolution (npm-installed CLIs are .cmd shims).
  const { resolveExe } = require('../dist/core/runtime-registry.js');
  assert.strictEqual(typeof resolveExe('nonexistent-binary-xyz'), 'string');
  if (process.platform === 'win32') {
    const resolved = resolveExe('opencode');
    // If opencode is installed here, it must resolve to a spawnable shim name.
    if (resolved !== 'opencode') assert.ok(resolved.endsWith('.cmd') || resolved.endsWith('.exe'));
  }
});

/**
 * @sps test.runtimeRegistryLocalDefaultSuite
 * @what Verify the owner's rule that the default runtime is always a local one: which runtimes count as local, that the machine default comes first, and that no agent is moved to a cloud runtime when it does not answer.
 * @sideEffects none
 * @returns {void}
 */
test('runtime-registry: the default is a local runtime, never a cloud one', () => {
  for (const url of ['http://127.0.0.1:59196/v1', 'http://localhost:11434/v1', 'http://[::1]:8080/v1', 'http://10.0.0.5/v1', 'http://172.20.1.1/v1', 'http://192.168.1.20:8080/v1', 'http://server.local/v1', 'http://workstation:8080/v1']) assert.ok(isLocalAddress(url), url);
  for (const url of ['https://api.openai.com/v1', 'https://127.0.0.1.example.com/v1', 'http://172.32.0.1/v1', 'http://8.8.8.8/v1', 'http://[2001:db8::1]/v1', 'not an address', '', undefined]) assert.ok(!isLocalAddress(url), String(url));
  const list = effectiveRuntimes({ hosted: { api: true, baseUrl: 'https://api.example.com/v1' }, box: { api: true, baseUrl: 'http://192.168.1.20:8080/v1' }, tool: { exe: 'tool' }, 'maya-api': { hidden: true }, default: { exe: 'evil' } });
  assert.ok(!list.some((r) => r.id === 'default'), "no runtime can take the name of the 'default' token");
  const locals = localRuntimeIds(list);
  assert.deepStrictEqual(locals, ['strata-api', 'box', 'strata', 'ollama'], 'servers before commands; no cloud, unknown, or hidden runtime');
  // @sps test.runtimeRegistryUp
  // @what Fixture: only these runtimes answer.
  // @params {string[]} ids - Runtime ids.
  // @sideEffects none
  // @returns {(id: string) => boolean} The usable check.
  const up = (...ids) => (id) => ids.includes(id);
  assert.strictEqual(resolveNodeRuntime('claude', 'strata-api', up('claude', 'strata-api'), locals), 'strata-api', 'the machine default outranks the saved runtime');
  assert.strictEqual(resolveNodeRuntime('claude', 'strata-api', up('claude', 'ollama'), locals), 'ollama', 'another local runtime stands in');
  assert.strictEqual(resolveNodeRuntime('claude', 'strata-api', up('claude', 'codex'), locals), 'strata-api', 'nothing local answers: the agent waits, it does not move to the cloud');
  assert.strictEqual(resolveNodeRuntime('default', '', up('claude', 'codex'), locals), 'default', 'also without a machine default');
  assert.strictEqual(resolveNodeRuntime('claude', '', up('claude', 'strata-api'), locals), 'claude', "without a machine default the owner's own choice in the tree holds");
  assert.strictEqual(resolveNodeRuntime('codex', '', up('claude', 'box'), locals), 'box', 'a saved runtime that is not there is replaced by a local one');
});

/**
 * @sps test.runtimeRegistryNpmShimSuite
 * @what Verify that the npm.cmd shipped with Node itself resolves to its script, so npm gates and commands run without a shell on a plain Node install (Windows only).
 * @sideEffects Writes and deletes a throwaway folder under data/ inside the app directory; changes PATH during the test.
 * @returns {void}
 */
test('runtime-registry: npm.cmd as shipped with Node', { skip: process.platform !== 'win32' }, () => {
  const dir = scratchDir('npm-shim');
  const realPath = process.env.PATH;
  try {
    for (const n of ['npm', 'npx']) {
      const script = path.join(dir, 'node_modules', 'npm', 'bin', n + '-cli.js');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, '');
      const v = n.toUpperCase();
      fs.writeFileSync(path.join(dir, n + '.cmd'), [
        ':: Created by npm, please don\'t edit manually.', '@ECHO OFF', 'SETLOCAL', 'SET "NODE_EXE=%~dp0\\node.exe"',
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        `SET "${v}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${n}-cli.js"`, `"%NODE_EXE%" "%${v}_CLI_JS%" %*`, ''].join('\r\n'));
    }
    process.env.PATH = dir;
    assert.deepStrictEqual(resolveSpawnTarget('npm').argsPrefix, [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]);
    assert.deepStrictEqual(resolveSpawnTarget('npx').argsPrefix, [path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js')]);
  } finally {
    process.env.PATH = realPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
