'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { safeForModel, resolveInside, commandProblem, workspaceToolDefs, runWorkspaceTool, HIDDEN_PATH } = require('../dist/core/workspace-tools.js');
const { scanPayload } = require('../dist/core/egress.js');

const DIR = scratchDir('workspace-tools');
const WS = path.join(DIR, 'ws');
const OUTSIDE = path.join(DIR, 'outside');

/**
 * @sps test.workspaceToolsSetup
 * @what Create a small workspace next to a folder it must not reach, with a directory link leading there.
 * @params none
 * @sideEffects Writes a throwaway folder under the app's data directory.
 * @returns {void}
 */
function setup() {
  fs.mkdirSync(path.join(WS, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WS, '.git'));
  fs.mkdirSync(OUTSIDE);
  fs.writeFileSync(path.join(OUTSIDE, 'private.txt'), 'outside');
  fs.writeFileSync(path.join(WS, 'src', 'a.js'), 'one\r\ntwo\r\nthree\r\n');
  fs.writeFileSync(path.join(WS, '.git', 'config'), 'x');
  fs.writeFileSync(path.join(WS, '.env'), 'x');
  fs.writeFileSync(path.join(WS, '.env.example'), 'NAME=value');
  fs.writeFileSync(path.join(WS, 'bin.dat'), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(WS, 'ok.js'), 'console.log("hello from " + process.cwd())');
  fs.writeFileSync(path.join(WS, 'bad.js'), 'console.error("broken"); process.exit(3)');
  fs.symlinkSync(OUTSIDE, path.join(WS, 'link'), 'junction');
}

/**
 * @sps test.workspaceToolsSuite
 * @what Verify that API-model tools stay inside the workspace, keep line
 *       endings, refuse credentials, and answer every refusal as text.
 * @sideEffects Writes and deletes a throwaway folder; runs two small node scripts in it.
 * @returns {Promise<void>} Resolves when all assertions pass.
 */
test('workspace-tools: contained file tools and commands', async () => {
  try {
    setup();
    const ctx = { root: WS, access: 'write' };
    // @sps test.workspaceToolsRun
    // @what Run one workspace tool the way the API driver does.
    // @params {string} name - Tool name.
    // @params {object | string} args - Arguments; text is used as it is.
    // @params {object} [c=ctx] - Tool context (workspace root and access).
    // @sideEffects Whatever the tool does in the throwaway folder.
    // @returns {Promise<{text: string, state: string}>} The tool's answer.
    const run = (name, args, c = ctx) => runWorkspaceTool(c, name, typeof args === 'string' ? args : JSON.stringify(args));
    // @sps test.workspaceToolsRead
    // @what Read a file of the throwaway workspace.
    // @params {string} f - Path inside it.
    // @sideEffects Reads the file.
    // @returns {string} Its text.
    const read = (f) => fs.readFileSync(path.join(WS, f), 'utf8');

    assert.strictEqual(resolveInside(WS, 'src/../src/a.js').rel, 'src/a.js');
    assert.strictEqual(resolveInside(WS, undefined).rel, '.');
    const drive = ['C', ':x.txt'].join('');
    for (const bad of ['../outside/private.txt', 'src/../../outside', path.join(OUTSIDE, 'private.txt'), drive, 'link/private.txt', 'link/new.txt', '.git/config', '.GIT/hooks/x', 'nul.txt', 'a.txt:hidden']) {
      assert.throws(() => resolveInside(WS, bad), bad + ' must be refused');
    }

    // Reading.
    assert.strictEqual((await run('read_file', { path: 'src/a.js' })).text, 'src/a.js, lines 1-4 of 4:\none\ntwo\nthree\n'.trimEnd() + '\n');
    assert.match((await run('read_file', { path: 'src/a.js', start_line: 3 })).text, /^src\/a\.js, lines 3-4 of 4:\nthree/);
    assert.match((await run('read_file', { path: 'src/a.js', start_line: 99 })).text, /has only 4 lines/);
    for (const f of ['.env', 'bin.dat', 'link/private.txt']) assert.strictEqual((await run('read_file', { path: f })).state, 'denied', f);
    // Nothing was refused here: that a file is not there is an answer, that it is a folder is a mistake.
    for (const [n, a] of [['read_file', { path: 'missing.js' }], ['list_files', { path: 'missing' }], ['search_text', { path: 'missing', query: 'x' }]]) {
      const gone = await run(n, a);
      assert.deepStrictEqual([gone.state, gone.text], ['ok', a.path + ' does not exist']);
    }
    assert.strictEqual((await run('read_file', { path: 'src' })).state, 'failed');
    assert.strictEqual((await run('read_file', { path: '.env.example' })).state, 'ok');
    const listed = (await run('list_files', { recursive: true })).text.split('\n');
    assert.ok(listed.includes('src/a.js') && listed.includes('src/'));
    assert.ok(!listed.some((l) => l.startsWith('.git/') || l.startsWith('link')), 'links and .git are left out');
    assert.strictEqual((await run('search_text', { query: 'TWO' })).text, 'src/a.js:2: two');

    // Editing keeps CRLF and needs exactly one match.
    assert.strictEqual((await run('replace_in_file', { path: 'src/a.js', old_text: 'one\ntwo', new_text: '$& 1\n2' })).state, 'ok');
    assert.strictEqual(read('src/a.js'), '$& 1\r\n2\r\nthree\r\n');
    assert.match((await run('replace_in_file', { path: 'src/a.js', old_text: 'nope', new_text: 'x' })).text, /was not found/);
    await run('write_file', { path: 'src/dup.txt', content: 'x\nx\n' });
    assert.match((await run('replace_in_file', { path: 'src/dup.txt', old_text: 'x', new_text: 'y' })).text, /occurs 2 times/);
    assert.strictEqual((await run('write_file', { path: 'src/a.js', content: 'new\nfile\n' })).text, 'replaced src/a.js');
    assert.strictEqual(read('src/a.js'), 'new\r\nfile\r\n');
    assert.strictEqual((await run('write_file', { path: 'deep/er/b.txt', content: 'b' })).text, 'created deep/er/b.txt');
    assert.strictEqual((await run('write_file', { path: 'link/new.txt', content: 'b' })).state, 'denied');
    assert.strictEqual(fs.existsSync(path.join(OUTSIDE, 'new.txt')), false);
    assert.strictEqual((await run('write_file', { path: 'c.txt', content: `a ${HIDDEN_PATH} b` })).state, 'denied', "ODC's placeholder never ends up in a file");
    fs.writeFileSync(path.join(WS, 'own.txt'), `keep ${HIDDEN_PATH}\nold\n`);
    assert.strictEqual((await run('replace_in_file', { path: 'own.txt', old_text: 'old', new_text: 'new' })).state, 'ok', 'a file that really contains that text can still be edited');
    assert.strictEqual((await run('replace_in_file', { path: 'own.txt', old_text: 'new', new_text: HIDDEN_PATH })).state, 'denied');
    for (const f of ['.env', 'src/.env.local', 'new.pem']) assert.strictEqual((await run('write_file', { path: f, content: 'x' })).state, 'denied', f);
    assert.strictEqual(fs.existsSync(path.join(WS, 'new.pem')), false);

    // An agent clears away what it made itself, and nothing else.
    const mine = { ...ctx, made: new Set() };
    await run('write_file', { path: 'helper.js', content: '1' }, mine);
    await run('write_file', { path: 'own.txt', content: 'changed' }, mine);
    assert.strictEqual((await run('delete_file', { path: 'own.txt' }, mine)).state, 'denied', 'a file that was there before stays');
    assert.strictEqual((await run('delete_file', { path: 'helper.js' })).state, 'denied', 'another session did not make it');
    assert.strictEqual((await run('delete_file', { path: 'helper.js' }, mine)).text, 'deleted helper.js');
    assert.strictEqual((await run('delete_file', { path: 'helper.js' }, mine)).state, 'denied');
    assert.deepStrictEqual([fs.existsSync(path.join(WS, 'helper.js')), read('own.txt')], [false, 'changed']);

    // Commands: a short list, run without a shell, exit code reported.
    const good = await run('run_command', { command: 'node ok.js' });
    assert.deepStrictEqual([good.state, good.text], ['ok', 'exit code 0\nhello from .']);
    const bad = await run('run_command', { command: 'node bad.js' });
    assert.deepStrictEqual([bad.state, bad.text], ['failed', 'exit code 3\nbroken']);
    assert.strictEqual((await run('run_command', { command: 'npm publish' })).state, 'denied');

    // Read access has no editing tools, and calls to them are refused.
    const ro = { root: WS, access: 'read' };
    assert.deepStrictEqual(workspaceToolDefs('read').map((d) => d.function.name), ['list_files', 'read_file', 'search_text']);
    assert.strictEqual(workspaceToolDefs('write').length, 7);
    for (const [n, a] of [['write_file', { path: 'z.txt', content: 'z' }], ['run_command', { command: 'npm test' }]]) assert.strictEqual((await run(n, a, ro)).state, 'denied');
    assert.strictEqual(fs.existsSync(path.join(WS, 'z.txt')), false);

    // Bad calls come back as text.
    assert.match((await run('read_file', '{"path": "src')).text, /not valid JSON/);
    assert.match((await run('read_file', '[1]')).text, /must be a JSON object/);
    assert.match((await run('read_file', {})).text, /needs 'path'/);
    assert.match((await run('delete_everything', {})).text, /no tool named/);
  } finally {
    fs.rmSync(DIR, { recursive: true, force: true });
  }
});

/**
 * @sps test.workspaceToolsCommandSuite
 * @what Verify the command list: what tests need is allowed; installs, publishing, committing, inline code, shell syntax, and outside paths are not.
 * @sideEffects none
 * @returns {void}
 */
test('workspace-tools: command list', () => {
  const abs = ['C', ':/x.js'].join('');
  for (const ok of ['npm test', 'npm run build:all', 'node --test', 'node --test test/a.test.js', 'node scripts/check.cjs --full', 'git status --short', 'git diff HEAD~1 -- src/a.js', 'git log --oneline -5', 'git show HEAD']) {
    assert.strictEqual(commandProblem(ok), null, ok);
  }
  for (const no of ['', 'npm install', 'npm publish', 'npm run', 'npx thing', 'node -e 1', 'node --eval 1', 'node', 'node ' + abs, 'node ../x.js', 'node a/../../x.js', 'git commit -m x', 'git push', 'git -c a=b status',
    'git diff --output=x', 'git diff --no-index a b', 'git diff --ext-diff', 'git', 'npm test; ls', 'npm test && ls', 'npm test | cat', 'npm test > out', 'npm run "a b"', 'npm test\nls', 'rm -rf .', 'powershell ls']) {
    assert.ok(commandProblem(no), no + ' must be refused');
  }
});

/**
 * @sps test.workspaceToolsSafeTextSuite
 * @what Verify that text prepared for a model always passes the egress filter and still reads well.
 * @sideEffects none
 * @returns {void}
 */
test('workspace-tools: results pass the egress filter', () => {
  const root = ['C', ':\\work\\app'].join('');
  const cases = [
    [`Error at ${root}\\src\\a.js:3`, 'Error at src\\a.js:3'],
    [['at C', ':\\Users\\someone\\x.js:1:2'].join(''), 'at ' + HIDDEN_PATH],
    [['see ', '/home', '/someone/x y'].join(''), `see ${HIDDEN_PATH} y`],
    [['open ', '\\\\', 'server\\share\\f'].join(''), 'open ' + HIDDEN_PATH],
    ['const o = {a:"x"}; switch (k) { case A: return 1; }', 'const o = {a:"x"}; switch (k) { case A: return 1; }'],
    ['see https://example.com/a and /api/v1', 'see https://example.com/a and /api/v1'],
  ];
  for (const [raw, want] of cases) {
    const out = safeForModel(raw, root);
    assert.strictEqual(out, want);
    assert.deepStrictEqual(scanPayload([out]), { secrets: [], localPaths: [] });
  }
  const secret = ['pass', 'word = "', 'abcdefgh1234', '"'].join('');
  assert.match(safeForModel('line 1\n' + secret, root), /^\[withheld by ODC's egress filter: this text contains a credential assignment\]$/);
});
