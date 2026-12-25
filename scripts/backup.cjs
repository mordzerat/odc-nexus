#!/usr/bin/env node
/**
 * backup.cjs — Local full-history backup (HANDOVER §5 Q7, owner 2026-12-11).
 *
 * Writes `backups/odc-<YYYY-MM-DD-HHMMSS>.bundle` (all refs) at the repository
 * root, verifies it with `git bundle verify`, and prunes `backups/` to the
 * newest bundles (default 5). The folder is gitignored. Nothing is written
 * outside the repository and nothing touches the network: copying the bundle
 * to the external drive is the owner's step. Restore with
 * `git clone <bundle> ODC`.
 *
 * Usage:
 *   node scripts/backup.cjs            create, verify, prune (keep 5)
 *   node scripts/backup.cjs --keep 8   keep the newest 8 instead
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, 'backups');
const NAME_RE = /^odc-\d{4}-\d{2}-\d{2}-\d{6}\.bundle$/;

/**
 * @sps backup.bundleName
 * @what Build the bundle file name for a moment in local time (sortable: odc-YYYY-MM-DD-HHMMSS.bundle).
 * @params {Date} d - Moment the backup is taken.
 * @sideEffects none
 * @returns {string} File name matching NAME_RE.
 */
function bundleName(d) {
  // @sps backup.bundleName.pad
  // @what Zero-pad a date part to two digits.
  // @params {number} n - Date part.
  // @sideEffects none
  // @returns {string} Two-digit string.
  const p = (n) => String(n).padStart(2, '0');
  return `odc-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.bundle`;
}

/**
 * @sps backup.selectPrune
 * @what Choose which backup bundles to delete so only the newest `keep` remain; files not matching the bundle naming pattern are never selected.
 * @params {string[]} names - File names found in the backups folder.
 * @params {number} keep - How many of the newest bundles to keep (at least 1).
 * @sideEffects none
 * @returns {string[]} Names to delete, oldest first.
 */
function selectPrune(names, keep) {
  const k = Math.max(1, Math.floor(keep) || 1);
  const bundles = names.filter((n) => NAME_RE.test(n)).sort();
  return bundles.slice(0, Math.max(0, bundles.length - k));
}

/**
 * @sps backup.parseKeep
 * @what Read the --keep value from CLI arguments (default 5; invalid or < 1 values fall back to 5).
 * @params {string[]} argv - CLI arguments.
 * @sideEffects none
 * @returns {number} Number of bundles to keep.
 */
function parseKeep(argv) {
  const i = argv.indexOf('--keep');
  const v = i >= 0 ? Number(argv[i + 1]) : NaN;
  return Number.isInteger(v) && v >= 1 ? v : 5;
}

/**
 * @sps backup.main
 * @what CLI entry: create a full-history bundle in backups/, verify it, then prune older bundles.
 * @params {string[]} argv - CLI arguments.
 * @sideEffects Runs local git (bundle create/verify, shell: false); writes and deletes files under backups/; prints to stdout/stderr.
 * @returns {number} Exit code: 0 success, 1 failure.
 */
function main(argv) {
  const keep = parseKeep(argv);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const name = bundleName(new Date());
  const rel = 'backups/' + name;
  try {
    execFileSync('git', ['bundle', 'create', rel, '--all'], { cwd: ROOT, stdio: 'pipe', shell: false });
    execFileSync('git', ['bundle', 'verify', rel], { cwd: ROOT, stdio: 'pipe', shell: false });
  } catch (e) {
    console.error('backup: FAILED — ' + String((e && e.stderr) || (e && e.message) || e).trim());
    return 1;
  }
  const size = fs.statSync(path.join(BACKUP_DIR, name)).size;
  console.log(`backup: wrote and verified ${rel} (${(size / 1048576).toFixed(1)} MB)`);
  for (const old of selectPrune(fs.readdirSync(BACKUP_DIR), keep)) {
    fs.rmSync(path.join(BACKUP_DIR, old), { force: true });
    console.log('backup: pruned backups/' + old);
  }
  console.log('backup: now copy it to the external drive (owner step — this script never writes outside the repo).');
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { bundleName, selectPrune, parseKeep, main };
