'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { scratchDir } = require('./scratch.cjs');
const { resolvePlan, ignorePatterns, packagerOptions, archiveName, removeEmptyDirs, addLicenses, sha256File, artifactExe, artifactDataDir } = require('../scripts/package.cjs');
const { writeZip, readZip, unixMode, crc32 } = require('../scripts/zip.cjs');

const ENV_OK = { licensesFile: true, packagerInstalled: true };
const ENV_NO_PACKAGER = { licensesFile: true, packagerInstalled: false };

/**
 * @sps test.packagePlanSuite
 * @what Verify tier resolution, the portable-full license gate, platform
 * filtering, and dry-run command generation for the packaging script.
 * @sideEffects none
 * @returns {void}
 */
test('packaging: tier plan and license gate', () => {
  // Standard tier: all platforms, no gate.
  let plan = resolvePlan(['--tier', 'standard'], ENV_OK);
  assert.strictEqual(plan.ok, true);
  assert.strictEqual(plan.tier, 'standard');
  assert.strictEqual(plan.targets.length, 2); // win32/x64, linux/x64 — macOS is out of scope
  assert.ok(plan.commands.every((c) => c.includes('electron-packager')));
  assert.ok(plan.commands.some((c) => c.includes('--platform linux')));
  assert.ok(!plan.commands.some((c) => c.includes('--platform darwin')));
  // darwin is refused with an explanation, not built.
  plan = resolvePlan(['--tier', 'standard', '--platform', 'darwin'], ENV_OK);
  assert.strictEqual(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('out of scope')));

  // Platform filter.
  plan = resolvePlan(['--tier', 'standard', '--platform', 'linux'], ENV_OK);
  assert.strictEqual(plan.targets.length, 1);
  assert.strictEqual(plan.targets[0].platform, 'linux');

  // portable-full without the flag or the licenses record: refused (exit 2 path).
  plan = resolvePlan(['--tier', 'portable-full'], { licensesFile: false, packagerInstalled: true });
  assert.strictEqual(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('--allow-bundled-cli')));
  assert.ok(plan.errors.some((e) => e.includes('LICENSES.md')));
  // With flag + record: allowed.
  plan = resolvePlan(['--tier', 'portable-full', '--allow-bundled-cli'], ENV_OK);
  assert.strictEqual(plan.ok, true);
  assert.strictEqual(plan.targets.length, 2);

  // Unknown tier / platform / missing tier.
  assert.strictEqual(resolvePlan(['--tier', 'nope'], ENV_OK).ok, false);
  assert.strictEqual(resolvePlan(['--tier', 'standard', '--platform', 'beos'], ENV_OK).ok, false);
  plan = resolvePlan([], ENV_OK);
  assert.strictEqual(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('missing --tier')));

  // Missing electron-packager is reported.
  plan = resolvePlan(['--tier', 'standard'], ENV_NO_PACKAGER);
  assert.strictEqual(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('electron-packager')));
});

/**
 * @sps test.packageIgnoreSuite
 * @what Verify the G2 ignore list excludes developer data and sources, and
 * that artifact executable paths resolve per platform.
 * @sideEffects none
 * @returns {void}
 */
test('packaging: ignore list and artifact paths', () => {
  const patterns = ignorePatterns();
  assert.ok(Array.isArray(patterns) && patterns.length >= 6);
  const joined = patterns.map((p) => p.source).join('|');
  for (const banned of ['data', 'dist-packages', 'src', 'test', 'scripts', 'tsconfig']) {
    assert.ok(patterns.some((p) => p.source.includes(banned)), 'missing ignore pattern for ' + banned);
  }
  // The ignore list must not swallow shipped artifacts: dist/main, dist/renderer,
  // dist/core, dist/preload, dist/vendor, and package.json all survive.
  const shipped = ['/dist/main/main.js', '/dist/renderer/index.html', '/dist/core/egress.js', '/dist/vendor/egress.cjs', '/package.json', '/node_modules/electron/package.json'];
  for (const rel of shipped) {
    assert.ok(!patterns.some((p) => p.test(rel)), 'ignore pattern wrongly matches ' + rel + ' (' + joined + ')');
  }
  assert.ok(patterns.some((p) => p.test('/data/boards.json')));
  assert.ok(patterns.some((p) => p.test('/src/main/main.ts')));
  assert.ok(patterns.some((p) => p.test('/HANDOVER.md')), 'developer handover must not ship');
  assert.ok(patterns.some((p) => p.test('/node_modules/.package-lock.json')), 'npm metadata must not ship');
  assert.ok(!patterns.some((p) => p.test('/README.md')), 'README ships with the app');
  assert.ok(!patterns.some((p) => p.test('/presets/website-builder.nexus')), 'presets ship with the app');

  // Packager options carry identity, version, and the ignore list.
  const opts = packagerOptions({ platform: 'win32', arch: 'x64' }, 'out', { version: '1.2.3', productName: 'ODC Nexus' }, null);
  assert.strictEqual(opts.appVersion, '1.2.3');
  assert.strictEqual(opts.executableName, 'ODCNexus');
  assert.strictEqual(opts.asar, false); // the portable app writes data/ beside itself
  assert.strictEqual(opts.win32metadata.ProductName, 'ODC Nexus');
  assert.ok(!('icon' in opts));
  assert.strictEqual(packagerOptions({ platform: 'linux', arch: 'x64' }, 'out', {}, 'ico').icon, 'ico');
  assert.strictEqual(archiveName('win32', 'x64', '0.1.0', 'standard'), 'ODCNexus-0.1.0-win32-x64.zip');
  assert.strictEqual(archiveName('linux', 'x64', '0.1.0', 'portable-full'), 'ODCNexus-0.1.0-linux-x64-full.zip');

  const exeWin = artifactExe(path.join('out', 'standard'), 'win32', 'x64');
  assert.ok(exeWin.endsWith(path.join('ODCNexus-win32-x64', 'ODCNexus.exe')));
  const exeLin = artifactExe(path.join('out', 'standard'), 'linux', 'x64');
  assert.ok(exeLin.endsWith(path.join('ODCNexus-linux-x64', 'ODCNexus')));
  const exeMac = artifactExe(path.join('out', 'standard'), 'darwin', 'x64');
  assert.ok(exeMac.endsWith(path.join('ODCNexus.app', 'Contents', 'MacOS', 'ODCNexus')));

  // Post-smoke cleanup resolves the runtime data folder inside the artifact.
  assert.ok(artifactDataDir(exeWin, 'win32').endsWith(path.join('resources', 'app', 'data')));
  assert.ok(artifactDataDir(exeMac, 'darwin').endsWith(path.join('Resources', 'app', 'data')));
});

/**
 * @sps test.packageArchiveSuite
 * @what Verify the stdlib zip writer round-trips a folder (names, bytes, CRCs,
 * Unix modes for Linux executables), that empty-folder pruning keeps files,
 * and that the checksum helper matches node:crypto.
 * @sideEffects Creates and deletes a scratch folder under data/.
 * @returns {void}
 */
test('packaging: zip archive round-trip and helpers', () => {
  const root = scratchDir('zip');
  const src = path.join(root, 'ODCNexus-linux-x64');
  try {
    fs.mkdirSync(path.join(src, 'resources', 'app', 'node_modules', '@empty', 'deeper'), { recursive: true });
    fs.mkdirSync(path.join(src, 'locales'), { recursive: true });
    fs.writeFileSync(path.join(src, 'ODCNexus'), 'binary');
    fs.writeFileSync(path.join(src, 'libffmpeg.so'), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(src, 'locales', 'en-US.pak'), 'pak');
    fs.writeFileSync(path.join(src, 'resources', 'app', 'package.json'), '{"name":"x"}');
    assert.strictEqual(removeEmptyDirs(path.join(src, 'resources', 'app', 'node_modules')), 3);
    fs.writeFileSync(path.join(src, 'LICENSE'), 'Copyright (c) Electron contributors');
    addLicenses(src);
    assert.match(fs.readFileSync(path.join(src, 'LICENSE'), 'utf8'), /GNU AFFERO GENERAL PUBLIC LICENSE/, 'a package carries the license of ODC Nexus');
    assert.match(fs.readFileSync(path.join(src, 'LICENSE.electron.txt'), 'utf8'), /Electron contributors/, 'and keeps the one of Electron');
    assert.ok(fs.existsSync(path.join(src, 'NOTICE.md')));
    assert.ok(fs.existsSync(path.join(src, 'resources', 'app', 'package.json')));

    const zip = path.join(root, 'out.zip');
    const info = writeZip(src, zip, { platform: 'linux' });
    const entries = readZip(zip);
    assert.strictEqual(entries.length, info.entries);
    const by = Object.fromEntries(entries.map((e) => [e.name, e]));
    assert.strictEqual(by['ODCNexus-linux-x64/ODCNexus'].data.toString(), 'binary');
    assert.strictEqual(by['ODCNexus-linux-x64/ODCNexus'].mode, 0o755);
    assert.strictEqual(by['ODCNexus-linux-x64/libffmpeg.so'].mode, 0o755);
    assert.strictEqual(by['ODCNexus-linux-x64/libffmpeg.so'].data.length, 4096);
    assert.strictEqual(by['ODCNexus-linux-x64/locales/en-US.pak'].mode, 0o644);
    assert.ok(by['ODCNexus-linux-x64/resources/'], 'folders are recorded');
    assert.strictEqual(unixMode('x/resources/app/LICENSE', false, 'linux'), 0o644);
    assert.strictEqual(unixMode('x/ODCNexus.exe', false, 'win32'), 0o644);
    assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926);
    const expected = require('node:crypto').createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    assert.strictEqual(sha256File(zip), expected);
    assert.ok(!fs.existsSync(zip + '.tmp'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
