'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { checkOpenable, EXECUTABLE_EXTENSIONS } = require('../dist/core/file-open.js');

const WS = path.resolve('C:', 'ws');
const DATA = path.resolve('C:', 'app', 'data');

/**
 * @sps test.fileOpenSuite
 * @what Verify the G6 open-safety rule: containment, executable refusal, and
 *       app-produced exceptions.
 * @sideEffects none
 * @returns {void}
 */
test('file-open: containment and executable rule', () => {
  // Inside the workspace: openable.
  let r = checkOpenable(path.join(WS, 'notes.md'), [WS, DATA]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.executable, false);

  // Inside app data (worktrees, artifacts): openable.
  r = checkOpenable(path.join(DATA, 'worktrees', 'b1', 'f.txt'), [WS, DATA]);
  assert.strictEqual(r.ok, true);

  // Outside every root (an agent writing to the home dir, a stray path):
  // refused outright.
  r = checkOpenable(path.resolve('D:', 'elsewhere', 'run.bat'), [WS, DATA]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.reason.includes('outside'));

  // Traversal escapes are caught even when they textually start in a root.
  r = checkOpenable(path.join(WS, '..', '..', 'Windows', 'system32', 'x.dll'), [WS, DATA]);
  assert.strictEqual(r.ok, false);

  // Executable/script extensions inside the workspace are reveal-only.
  for (const ext of ['.exe', '.bat', '.cmd', '.ps1', '.lnk', '.js', '.vbs', '.msi', '.sh']) {
    r = checkOpenable(path.join(WS, 'agent-wrote' + ext), [WS, DATA]);
    assert.strictEqual(r.ok, true, ext + ' is still a known file');
    assert.strictEqual(r.executable, true, ext + ' must be reveal-only');
    assert.ok(EXECUTABLE_EXTENSIONS.includes(ext));
  }

  // Case-insensitive extension matching.
  r = checkOpenable(path.join(WS, 'PAYLOAD.EXE'), [WS, DATA]);
  assert.strictEqual(r.executable, true);

  // A file the app itself wrote (e.g. an RTF export chosen by the owner in a
  // save dialog) opens even outside the roots.
  const exportPath = path.resolve('C:', 'Users', 'owner', 'Downloads', 'card.rtf');
  r = checkOpenable(exportPath, [WS, DATA], [exportPath]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.executable, false);

  // The root directory itself is never "a file inside".
  r = checkOpenable(WS, [WS, DATA]);
  assert.strictEqual(r.ok, false);
});