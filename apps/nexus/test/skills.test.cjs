'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { SkillStore, PluginStore, composeSkillContext, validateManifest, builtinSkills } = require('../dist/core/skills.js');

const TEST_FILE = path.join(scratchDir('skills'), 'skills.json');
const TEST_PLUGINS = scratchDir('plugins');

/**
 * @sps test.skillsSuite
 * @what Verify built-in skills, custom skill lifecycle, context
 * composition, manifest validation, and plugin install/list/remove.
 * @sideEffects Writes and deletes data/skills-test.json and data/plugins-test.
 * @returns {void}
 */
test('skills: skills and plugins system', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  try { fs.rmSync(TEST_PLUGINS, { recursive: true, force: true }); } catch { /* absent is fine */ }

  // Built-ins always present, read-only.
  const store = new SkillStore(TEST_FILE);
  const builtins = store.list().filter((s) => s.builtin);
  assert.strictEqual(builtins.length, builtinSkills().length);
  assert.throws(() => store.remove(builtins[0].id), /read-only/);
  assert.throws(() => store.update(builtins[0].id, { body: 'x' }), /read-only/);

  // Custom skill lifecycle.
  const s = store.create('Deploy Checklist', 'Pre-release steps', '1. tag\n2. build');
  assert.throws(() => store.create('deploy checklist', 'dup', ''), /already exists/);
  store.update(s.id, { description: 'updated' });
  assert.strictEqual(store.list().find((x) => x.id === s.id).description, 'updated');
  assert.strictEqual(store.remove(s.id), true);
  assert.strictEqual(store.remove(s.id), false);

  // Persistence: only customs are stored; reload keeps built-ins + customs.
  store.create('Persisted', '', 'body');
  const reloaded = new SkillStore(TEST_FILE);
  const names = reloaded.list().map((x) => x.name);
  assert.ok(names.includes('Persisted'));
  assert.ok(names.includes('Code Review'));
  const raw = JSON.parse(fs.readFileSync(TEST_FILE, 'utf8'));
  assert.ok(raw.every((x) => !x.builtin));
  fs.unlinkSync(TEST_FILE);

  // Context composition.
  assert.strictEqual(composeSkillContext([]), '');
  const ctx = composeSkillContext([
    { id: 'a', name: 'A', description: 'desc a', body: 'body a', builtin: false, createdAt: '', updatedAt: '' },
    { id: 'b', name: 'B', description: '', body: 'body b', builtin: false, createdAt: '', updatedAt: '' },
  ]);
  assert.ok(ctx.includes('### Skill: A'));
  assert.ok(ctx.includes('desc a'));
  assert.ok(ctx.includes('### Skill: B'));
  assert.ok(ctx.includes('body b'));

  // Manifest validation.
  assert.throws(() => validateManifest(null), /object/);
  assert.throws(() => validateManifest({ name: 'x', version: '1' }), /id, name, and version/);
  assert.throws(() => validateManifest({ id: 'bad id!', name: 'x', version: '1' }), /\[A-Za-z0-9._-\]/);
  assert.throws(() => validateManifest({ id: 'p', name: 'x', version: '1', skills: [{ description: 'no name' }] }), /needs a name/);
  const m = validateManifest({ id: 'p1', name: 'Plugin One', version: '0.1', skills: [{ name: 'S', body: 'B' }] });
  assert.strictEqual(m.skills.length, 1);

  // Plugin install/list/remove.
  const plugins = new PluginStore(TEST_PLUGINS);
  assert.deepStrictEqual(plugins.list(), []);
  const inst = plugins.install(JSON.stringify({ id: 'demo', name: 'Demo Plugin', version: '0.1.0', description: 'd', skills: [{ name: 'Demo Skill', body: 'do demo things' }] }));
  assert.strictEqual(inst.manifest.id, 'demo');
  assert.ok(inst.location.includes('plugin.json'));
  assert.strictEqual(plugins.list().length, 1);
  // Invalid JSON is rejected; bad ids never escape the root.
  assert.throws(() => plugins.install('{not json'), SyntaxError);
  assert.throws(() => plugins.install(JSON.stringify({ id: '../escape', name: 'x', version: '1' })), /\[A-Za-z0-9._-\]/);
  assert.strictEqual(plugins.remove('demo'), true);
  assert.strictEqual(plugins.remove('demo'), false);
  assert.deepStrictEqual(plugins.list(), []);

  try { fs.rmSync(TEST_PLUGINS, { recursive: true, force: true }); } catch { /* cleanup */ }
});