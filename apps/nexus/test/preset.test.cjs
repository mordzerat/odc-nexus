'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseNexus, serializeNexus } = require('../dist/core/nexus-tree.js');
const { listTrees } = require('../dist/core/tree-library.js');
const { gateAllowed, relayKind } = require('../dist/core/relay.js');

const DIR = path.join(__dirname, '..', 'presets');

/**
 * @sps test.presetLibrarySuite
 * @what Verify every shipped tree: it parses, saving it changes nothing, its header says what it does, where results go and how to set up the loop, its gates may run, and every agent can do its part with the access it gets (a reviewer only reads; an agent that needs the web, a command or a file to write is not a reviewer).
 * @sideEffects none
 * @returns {void}
 */
test('preset: every shipped tree says what it does and can do it', () => {
  // @sps test.presetLibrarySuite.fileOf
  // @what Full path of a shipped tree.
  // @params {string} name - File name.
  // @sideEffects none
  // @returns {string} The path.
  const fileOf = (name) => path.join(DIR, name);
  const list = listTrees(DIR, false, fileOf);
  assert.strictEqual(list.length, 20);
  assert.strictEqual(new Set(list.map((t) => t.title)).size, 20, 'titles are distinct');
  for (const tree of list) {
    const label = path.basename(tree.file);
    const text = fs.readFileSync(tree.file, 'utf8').replace(/\r\n/g, '\n');
    const { doc, errors } = parseNexus(text);
    assert.deepStrictEqual(errors, [], label);
    assert.strictEqual(serializeNexus(doc), text, label + ': saving it in the app changes nothing');
    for (const key of ['title', 'about', 'example', 'files']) assert.ok(tree[key].length > 5, label + ' says ' + key);
    assert.ok(tree.title.length <= 28 && tree.about.length <= 130 && tree.example.length <= 110, label + ' fits its card');
    assert.strictEqual(tree.loop.tools, 'write', label + ' suggests file tools: without them nothing is saved');
    assert.strictEqual(tree.loop.pause, true, label + ' stops early when it needs the owner or nothing is left to do');
    for (const g of tree.gates) assert.ok(gateAllowed(g), label + ' gate may run: ' + g);
    assert.ok(doc.nodes.every((n) => n.runtime === 'default'), label + ' uses the default runtime');
    assert.ok(tree.stages.length >= 5 && tree.stages.length === doc.nodes.length - 1, label);
    for (const name of tree.web) assert.ok(tree.stages.includes(name), label + ' web agent ' + name);
    for (const n of doc.nodes.slice(1)) {
      if (relayKind(n) !== 'review') { assert.doesNotMatch(n.prompt, /Do NOT modify/, label + ' ' + n.name); continue; }
      assert.match(n.prompt, /Do NOT modify anything\./, label + ' ' + n.name);
      assert.ok(!tree.web.includes(n.name) && !/\b(?:Run|Save|Update|Create) /.test(n.prompt), label + ' ' + n.name + ' only has to read');
    }
    // Every agent that names a file keeps it in the tree's own folder.
    const folder = /^([a-z]+)\//.exec(tree.files)?.[1];
    if (folder) assert.ok(doc.nodes.every((n) => [...n.prompt.matchAll(/\b([a-z]+)\/[a-z-]+(?:\.\w+|\/)/g)].every((m) => m[1] === folder)), label + ' stays in ' + folder);
  }
});
