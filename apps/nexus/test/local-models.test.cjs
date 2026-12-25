'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scratchDir } = require('./scratch.cjs');
const { strataPort, findStrata, findLocalServers } = require('../dist/core/local-models.js');
const { effectiveRuntimes } = require('../dist/core/runtime-registry.js');

/**
 * @sps test.localModelsUp
 * @what Fixture: a computer on which only these addresses answer.
 * @params {Record<string, string[]>} servers - Address to model ids.
 * @sideEffects none
 * @returns {(url: string) => Promise<string[]>} The query, with the asked addresses in its `asked` list.
 */
function computer(servers) {
  const asked = [];
  return Object.assign(async (url) => { asked.push(url); if (!servers[url]) throw new Error('refused'); return servers[url]; }, { asked });
}

/**
 * @sps test.localModelsStrataSuite
 * @what Verify that Strata is found on the port it moved to, that an entered address comes first, and that a broken note does no harm.
 * @sideEffects Writes a throwaway folder.
 * @returns {Promise<void>}
 */
test('local-models: Strata is found on the port it moved to', async () => {
  const dir = scratchDir('strata-note');
  fs.mkdirSync(path.join(dir, 'Strata'));
  const note = path.join(dir, 'Strata', 'shell-fallback-port.json');
  assert.strictEqual(strataPort(dir), 0, 'no note');
  for (const [text, port] of [['{"wanted":47831,"port":59196}', 59196], ['{"port":"59196"}', 0], ['{"port":99999}', 0], ['null', 0], ['{ broken', 0]]) {
    fs.writeFileSync(note, text);
    assert.strictEqual(strataPort(dir), port, text);
  }
  const [usual, moved, own] = ['http://127.0.0.1:47831/v1', 'http://127.0.0.1:59196/v1', 'http://127.0.0.1:9000/v1'];
  assert.strictEqual(await findStrata(undefined, computer({ [moved]: ['qwen'] }), 59196), moved);
  assert.strictEqual(await findStrata(undefined, computer({ [usual]: ['qwen'], [moved]: ['old'] }), 59196), usual, 'its usual port comes first');
  assert.strictEqual(await findStrata(own, computer({ [own]: ['qwen'], [usual]: ['qwen'] }), 0), own, 'an entered address comes before both');
  assert.strictEqual(await findStrata(own, computer({ [moved]: ['qwen'] }), 59196), moved, 'also when the entered one is out of date');
  assert.strictEqual(await findStrata(undefined, computer({ [usual]: [] }), 59196), '', 'no model loaded: not found');
});

/**
 * @sps test.localModelsSearchSuite
 * @what Verify the search: known runtimes keep their id, other programs get one, embedding models are left out, and no other computer is asked.
 * @sideEffects none
 * @returns {Promise<void>}
 */
test('local-models: the search lists what an agent can run on, on this computer only', async () => {
  const runtimes = effectiveRuntimes({ 'strata-api': { baseUrl: 'http://127.0.0.1:59196/v1' }, 'lm-studio': { api: true, baseUrl: 'http://192.168.1.20:1234/v1' }, hosted: { api: true, baseUrl: 'https://api.example.com/v1' }, mine: { api: true, baseUrl: 'http://localhost:9100/v1' } });
  const ask = computer({
    'http://127.0.0.1:59196/v1': ['qwen'], 'http://127.0.0.1:11434/v1': ['llama3', 'nomic-embed-text'], 'http://127.0.0.1:1234/v1': ['gemma'],
    'http://localhost:9100/v1': ['own'], 'http://127.0.0.1:8000/v1': ['bge-reranker'],
  });
  const found = await findLocalServers(runtimes, ask);
  assert.deepStrictEqual(found.map((s) => [s.id, s.name, s.models]), [
    ['strata-api', 'Strata', ['qwen']], ['mine', 'mine', ['own']], ['ollama-api', 'Ollama', ['llama3']], ['lm-studio-local', 'LM Studio', ['gemma']],
  ]);
  assert.ok(ask.asked.every((url) => /^http:\/\/(?:127\.0\.0\.1|localhost):/.test(url)), 'only this computer is asked');
  assert.strictEqual(new Set(ask.asked).size, ask.asked.length, 'every address once');
});
