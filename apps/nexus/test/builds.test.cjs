'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratchDir } = require('./scratch.cjs');
const { BuildStore, buildReport } = require('../dist/core/builds.js');

const TEST_FILE = path.join(scratchDir('builds'), 'builds.json');

/**
 * @sps test.buildsSuite
 * @what Verify build lifecycle: plan creation, step transitions, the
 * sensitive-step approval gate, decision log, completion report content,
 * and persistence across reload (test file cleaned up).
 * @sideEffects Writes and deletes data/builds-test.json inside the app directory.
 * @returns {void}
 */
test('builds: plan, approvals, completion report', () => {
  try { fs.unlinkSync(TEST_FILE); } catch { /* absent is fine */ }
  const store = new BuildStore(TEST_FILE);

  // Create with an initial plan (blank lines skipped).
  const build = store.createBuild('projA', 'Release 1.0', ['write code', '', 'ship it']);
  assert.strictEqual(build.name, 'Release 1.0');
  assert.strictEqual(build.status, 'draft');
  assert.strictEqual(build.steps.length, 2);
  assert.throws(() => store.createBuild('projA', '  '), /empty/);

  // Step lifecycle: running timestamps, build flips to active.
  store.setStepStatus('projA', build.id, build.steps[0].id, 'running');
  let snap = store.listBuilds('projA')[0];
  assert.strictEqual(snap.status, 'active');
  assert.ok(snap.steps[0].startedAt);
  store.setStepStatus('projA', build.id, build.steps[0].id, 'done');
  snap = store.listBuilds('projA')[0];
  assert.strictEqual(snap.steps[0].status, 'done');
  assert.ok(snap.steps[0].finishedAt);
  assert.throws(() => store.setStepStatus('projA', build.id, 'ghost', 'done'), /not found/);

  // Approval gate: sensitive step blocks completion until approved.
  store.setStepStatus('projA', build.id, build.steps[1].id, 'done');
  const sensitive = store.addStep('projA', build.id, 'delete old branch', true);
  store.setStepStatus('projA', build.id, sensitive.id, 'done');
  assert.throws(() => store.completeBuild('projA', build.id), /awaiting approval/);
  store.decideStep('projA', build.id, sensitive.id, 'approved', 'branch backed up');
  snap = store.listBuilds('projA')[0];
  assert.strictEqual(snap.steps.find((s) => s.id === sensitive.id).approved, 'approved');
  assert.strictEqual(snap.decisions.length, 1);
  assert.strictEqual(snap.decisions[0].note, 'branch backed up');

  // Completion report content.
  const report = buildReport(snap);
  assert.ok(report.includes('# Build report — Release 1.0'));
  assert.ok(report.includes('- [x] write code'));
  assert.ok(report.includes('(approval: approved)'));
  assert.ok(report.includes('approved: "delete old branch" (branch backed up)'));

  // Complete with a report path; done builds reject further steps? (allowed, but status stays done)
  const done = store.completeBuild('projA', build.id, path.join('data', 'builds', 'projA', build.id, 'report.md'));
  assert.strictEqual(done.status, 'done');
  assert.ok(done.reportPath);

  // Unfinished steps block completion.
  const b2 = store.createBuild('projA', 'Partial');
  const s2 = store.addStep('projA', b2.id, 'not finished');
  assert.throws(() => store.completeBuild('projA', b2.id), /not done/);

  // Step removal and build removal.
  assert.strictEqual(store.removeStep('projA', b2.id, s2.id), true);
  assert.strictEqual(store.removeBuild('projA', b2.id), true);
  assert.strictEqual(store.listBuilds('projA').length, 1);

  // Persistence: reload reflects the completed build.
  const reloaded = new BuildStore(TEST_FILE);
  const snap2 = reloaded.listBuilds('projA')[0];
  assert.strictEqual(snap2.status, 'done');
  assert.strictEqual(snap2.decisions.length, 1);

  fs.unlinkSync(TEST_FILE);
});