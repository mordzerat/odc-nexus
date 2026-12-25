/**
 * scratch.cjs — a folder of its own for every test process. Tests used to write to fixed names under data/, so two
 * runs at the same time broke each other. Not a test file itself.
 */
const fs = require('fs');
const path = require('path');

/**
 * @sps test.scratchDir
 * @what Make a new, empty folder under data/ that only this process uses, and remove it when the process ends.
 * @params {string} name - Short name that shows which test made the folder.
 * @sideEffects Creates the folder; removes it with everything in it on process exit.
 * @returns {string} Absolute path of the folder.
 */
function scratchDir(name) {
  const data = path.join(__dirname, '..', 'data');
  fs.mkdirSync(data, { recursive: true });
  const dir = fs.mkdtempSync(path.join(data, `test-${name}-`));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still locked: only clutter */ } });
  return dir;
}

module.exports = { scratchDir };
