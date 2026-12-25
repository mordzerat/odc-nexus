#!/usr/bin/env node
/**
 * build-assets.cjs — Copy non-TypeScript renderer assets (HTML/CSS) into dist/.
 * tsc emits only JS; this keeps the build a single command. `--check` verifies
 * the copied assets are present and current without writing.
 *
 * Usage:
 *   node build-assets.cjs          # copy assets
 *   node build-assets.cjs --check  # verify only (exit 1 when stale)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'src', 'renderer');
const DEST = path.join(__dirname, 'dist', 'renderer');
const ASSETS = ['index.html', 'styles.css'];
// G1: the egress chokepoint lives at the repository root; packaged builds must
// carry a copy because the root path does not exist outside the repo.
const VENDOR_SRC = path.resolve(__dirname, '..', '..', 'lib', 'egress.cjs');
const VENDOR_DEST = path.join(__dirname, 'dist', 'vendor', 'egress.cjs');

/**
 * @sps buildAssets.copyAsset
 * @what Copy one renderer asset into dist when missing or changed.
 * @params {string} name - Asset file name inside src/renderer.
 * @params {boolean} checkOnly - When true, only verify (never write).
 * @sideEffects Reads src/renderer; writes dist/renderer unless checkOnly.
 * @returns {boolean} True when the asset was copied or already current.
 */
function copyAsset(name, checkOnly) {
  const srcFile = path.join(SRC, name);
  const destFile = path.join(DEST, name);
  const srcText = fs.readFileSync(srcFile, 'utf8');
  let destText = null;
  try { destText = fs.readFileSync(destFile, 'utf8'); } catch { destText = null; }
  if (destText === srcText) return true;
  if (checkOnly) return false;
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(destFile, srcText, 'utf8');
  return true;
}

/**
 * @sps buildAssets.copyVendor
 * @what Copy the repository root egress chokepoint into dist/vendor (the copy
 * packaged builds load; the root file stays the single source of truth).
 * @params {boolean} checkOnly - When true, only verify (never write).
 * @sideEffects Reads lib/egress.cjs at the repo root; writes dist/vendor unless checkOnly.
 * @returns {boolean} True when the vendor copy is present or was copied.
 */
function copyVendor(checkOnly) {
  const srcText = fs.readFileSync(VENDOR_SRC, 'utf8');
  let destText = null;
  try { destText = fs.readFileSync(VENDOR_DEST, 'utf8'); } catch { destText = null; }
  if (destText === srcText) return true;
  if (checkOnly) return false;
  fs.mkdirSync(path.dirname(VENDOR_DEST), { recursive: true });
  fs.writeFileSync(VENDOR_DEST, srcText, 'utf8');
  return true;
}

/**
 * @sps buildAssets.main
 * @params none
 * @what Copy or verify renderer assets and the vendored egress module; set the exit code.
 * @sideEffects May write dist/renderer and dist/vendor; prints to stdout.
 * @returns {void} Exits with code 1 when --check finds stale or missing assets.
 */
function main() {
  const checkOnly = process.argv.includes('--check');
  let ok = true;
  for (const name of ASSETS) {
    const fine = copyAsset(name, checkOnly);
    if (!fine) {
      ok = false;
      console.log(`build-assets: ${checkOnly ? 'STALE' : 'FAILED'}: dist/renderer/${name}`);
    }
  }
  if (!copyVendor(checkOnly)) {
    ok = false;
    console.log(`build-assets: ${checkOnly ? 'STALE' : 'FAILED'}: dist/vendor/egress.cjs`);
  }
  if (ok) console.log(`build-assets: ${checkOnly ? 'up to date' : 'assets copied'} (${ASSETS.length + 1} file(s)).`);
  if (!ok) process.exitCode = 1;
}

main();