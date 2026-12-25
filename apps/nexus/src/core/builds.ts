/**
 * builds.ts — Build Mode: managed long-running task lifecycle
 * (FOUNDATION.MD §4.2 item 3, §5 Phase 2: "plans, approvals, completion
 * reports"). A build is a named plan of steps; steps flagged as sensitive
 * must be approved before the build can complete; completing a build
 * produces a markdown completion report. State persists as JSON inside
 * the app's own data directory (apps/nexus/SECURITY.md §4). No network I/O.
 */
import * as path from 'path';
import * as fs from 'fs';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { randomUUID } from 'crypto';
import { safeName } from './artifacts';

/** Lifecycle status of one build step. */
export type StepStatus = 'todo' | 'running' | 'done' | 'failed';

/** Approval state of a step. */
export type ApprovalState = 'pending' | 'approved' | 'denied' | null;

/** One step in a build plan. */
export interface BuildStep {
  id: string;
  text: string;
  status: StepStatus;
  /** Sensitive steps require an approval decision before build completion. */
  needsApproval: boolean;
  approved: ApprovalState;
  startedAt: string | null;
  finishedAt: string | null;
  /** G4: test-run steps remember their workspace so an approval cannot be
   *  reused for a different folder. Absent for ordinary build steps. */
  cwd?: string;
}

/** One recorded approval decision. */
export interface BuildDecision {
  at: string;
  stepId: string;
  stepText: string;
  decision: 'approved' | 'denied';
  note: string;
}

/** Overall build status. */
export type BuildStatus = 'draft' | 'active' | 'done';

/** A Build Mode build: plan, steps, decisions, report reference. */
export interface Build {
  id: string;
  name: string;
  status: BuildStatus;
  steps: BuildStep[];
  decisions: BuildDecision[];
  reportPath: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Per-project map of builds. */
export type BuildMap = Record<string, Build[]>;

/**
 * @sps builds.nowIso
 * @params none
 * @what Produce the current timestamp in ISO form.
 * @sideEffects none
 * @returns {string} ISO-8601 timestamp.
 */
function nowIso(): string {
  return new Date().toISOString();
}

/**
 * @sps builds.buildReport
 * @what Compose the markdown completion report for a build: summary,
 * step outcomes with timings, and the approval decision log.
 * @params {Build} build - The build to report on.
 * @sideEffects none
 * @returns {string} Markdown report text.
 */
export function buildReport(build: Build): string {
  const lines: string[] = [];
  lines.push(`# Build report — ${build.name}`);
  lines.push('');
  lines.push(`- Status: ${build.status}`);
  lines.push(`- Created: ${build.createdAt}`);
  lines.push(`- Updated: ${build.updatedAt}`);
  const done = build.steps.filter((s) => s.status === 'done').length;
  lines.push(`- Steps: ${done}/${build.steps.length} done`);
  lines.push('');
  lines.push('## Steps');
  lines.push('');
  for (const s of build.steps) {
    lines.push(`- [${s.status === 'done' ? 'x' : ' '}] ${s.text}` +
      (s.needsApproval ? ` (approval: ${s.approved ?? 'n/a'})` : '') +
      (s.startedAt ? ` — started ${s.startedAt}` : '') +
      (s.finishedAt ? `, finished ${s.finishedAt}` : ''));
  }
  lines.push('');
  lines.push('## Approvals');
  lines.push('');
  if (!build.decisions.length) lines.push('- none');
  for (const d of build.decisions) {
    lines.push(`- ${d.at} — ${d.decision}: "${d.stepText}"` + (d.note ? ` (${d.note})` : ''));
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * @sps builds.BuildStore
 * @what Manage Build Mode builds per project: plans, step lifecycle,
 * sensitive-step approval gate, and completion reports.
 */
export class BuildStore {
  private doc: BuildMap = {};
  private quarantinedPath: string | null = null;

  /**
   * @sps builds.BuildStore.constructor
   * @what Load persisted builds from the given file if present. G11: a corrupt
   *       file is quarantined (moved aside) instead of being silently reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/builds.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'builds.json')) {
    const loaded = loadJsonSafe<BuildMap>(this.filePath);
    this.doc = loaded.doc ?? {};
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`builds: corrupt state file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps builds.BuildStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps builds.BuildStore.save
   * @params none
   * @what Write the build map to the state file atomically (G11: tmp + rename).
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: build loss must never break the app */ }
  }

  /**
   * @sps builds.BuildStore.projectBuilds
   * @what Get or create the build list for a project.
   * @params {string} project - Project key.
   * @sideEffects Creates an empty list when missing.
   * @returns {Build[]} The project's builds (live references).
   */
  private projectBuilds(project: string): Build[] {
    if (!this.doc[project]) this.doc[project] = [];
    return this.doc[project];
  }

  /**
   * @sps builds.BuildStore.findBuild
   * @what Locate a build inside a project.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @sideEffects none
   * @returns {Build} The build (live reference).
   * @throws {Error} When the build does not exist in the project.
   */
  private findBuild(project: string, buildId: string): Build {
    const b = this.projectBuilds(project).find((x) => x.id === buildId);
    if (!b) throw new Error(`build '${buildId}' not found in project '${project}'`);
    return b;
  }

  /**
   * @sps builds.BuildStore.listBuilds
   * @what Read a snapshot of all builds for a project.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {Build[]} Deep copy of the project's builds.
   */
  listBuilds(project: string): Build[] {
    return JSON.parse(JSON.stringify(this.projectBuilds(project))) as Build[];
  }

  /**
   * @sps builds.BuildStore.createBuild
   * @what Create a build with an initial plan (one step per non-empty line).
   * @params {string} project - Project key.
   * @params {string} name - Build name.
   * @params {string[]} [planLines] - Initial step texts (empty lines skipped).
   * @sideEffects Persists the new build.
   * @returns {Build} The created build.
   * @throws {Error} When the name is empty.
   */
  createBuild(project: string, name: string, planLines: string[] = []): Build {
    const title = name.trim();
    if (!title) throw new Error('build name must not be empty');
    const build: Build = {
      id: randomUUID(),
      name: title,
      status: 'draft',
      steps: planLines
        .map((l) => l.trim())
        .filter(Boolean)
        .map((text) => ({ id: randomUUID(), text, status: 'todo' as StepStatus, needsApproval: false, approved: null, startedAt: null, finishedAt: null })),
      decisions: [],
      reportPath: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.projectBuilds(project).push(build);
    this.save();
    return JSON.parse(JSON.stringify(build)) as Build;
  }

  /**
   * @sps builds.BuildStore.removeBuild
   * @what Delete a build from a project and remove its report directory.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @sideEffects Persists the removal; deletes the build's report directory
   *       under data/builds/<project>/<id> when present.
   * @returns {boolean} True when a build was removed.
   */
  removeBuild(project: string, buildId: string): boolean {
    const list = this.projectBuilds(project);
    const i = list.findIndex((x) => x.id === buildId);
    if (i === -1) return false;
    list.splice(i, 1);
    this.save();
    // Remove the build's report directory too, so deleting a build does not
    // leave its artifacts behind (this was letting smoke-probe reports pile up).
    const reportDir = path.join(path.dirname(this.filePath), 'builds', safeName(project), safeName(buildId));
    fs.rmSync(reportDir, { recursive: true, force: true });
    return true;
  }

  /**
   * @sps builds.BuildStore.addStep
   * @what Append a step to a build's plan.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @params {string} text - Step text.
   * @params {boolean} [needsApproval] - Mark the step as sensitive.
   * @params {string} [stepCwd] - Workspace the step is bound to (test runs).
   * @sideEffects Persists the new step.
   * @returns {BuildStep} The created step.
   * @throws {Error} When the text is empty.
   */
  addStep(project: string, buildId: string, text: string, needsApproval = false, stepCwd?: string): BuildStep {
    const t = text.trim();
    if (!t) throw new Error('step text must not be empty');
    const build = this.findBuild(project, buildId);
    const step: BuildStep = { id: randomUUID(), text: t, status: 'todo', needsApproval, approved: null, startedAt: null, finishedAt: null };
    if (stepCwd) step.cwd = stepCwd;
    build.steps.push(step);
    build.updatedAt = nowIso();
    this.save();
    return { ...step };
  }

  /**
   * @sps builds.BuildStore.removeStep
   * @what Delete a step from a build.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @params {string} stepId - Step identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a step was removed.
   */
  removeStep(project: string, buildId: string, stepId: string): boolean {
    const build = this.findBuild(project, buildId);
    const i = build.steps.findIndex((s) => s.id === stepId);
    if (i === -1) return false;
    build.steps.splice(i, 1);
    build.updatedAt = nowIso();
    this.save();
    return true;
  }

  /**
   * @sps builds.BuildStore.setStepStatus
   * @what Move a step through its lifecycle (todo/running/done/failed);
   * starting a build flips its status to active, and timestamps are kept.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @params {string} stepId - Step identifier.
   * @params {StepStatus} status - New step status.
   * @sideEffects Persists the change.
   * @returns {Build} The updated build.
   * @throws {Error} When the step does not exist.
   */
  setStepStatus(project: string, buildId: string, stepId: string, status: StepStatus): Build {
    const build = this.findBuild(project, buildId);
    const step = build.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`step '${stepId}' not found`);
    step.status = status;
    if (status === 'running' && !step.startedAt) step.startedAt = nowIso();
    if (status === 'done' || status === 'failed') step.finishedAt = nowIso();
    if (build.status === 'draft' && status === 'running') build.status = 'active';
    build.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(build)) as Build;
  }

  /**
   * @sps builds.BuildStore.decideStep
   * @what Record an approval decision for a step (sensitive-operation
   * approval gate). Decisions are appended to the build's log.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @params {string} stepId - Step identifier.
   * @params {'approved' | 'denied'} decision - The decision.
   * @params {string} [note] - Optional reviewer note.
   * @sideEffects Persists the decision.
   * @returns {Build} The updated build.
   * @throws {Error} When the step does not exist.
   */
  decideStep(project: string, buildId: string, stepId: string, decision: 'approved' | 'denied', note = ''): Build {
    const build = this.findBuild(project, buildId);
    const step = build.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`step '${stepId}' not found`);
    step.approved = decision;
    build.decisions.push({ at: nowIso(), stepId, stepText: step.text, decision, note: note.trim() });
    build.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(build)) as Build;
  }

  /**
   * @sps builds.BuildStore.completeBuild
   * @what Complete a build: every step must be done and every sensitive
   * step approved; marks the build done and stamps the report path.
   * @params {string} project - Project key.
   * @params {string} buildId - Build identifier.
   * @params {string} [reportPath] - Path of the written report file (stored on the build).
   * @sideEffects Persists the completion.
   * @returns {Build} The completed build.
   * @throws {Error} When steps are unfinished or approvals are missing.
   */
  completeBuild(project: string, buildId: string, reportPath = ''): Build {
    const build = this.findBuild(project, buildId);
    const unfinished = build.steps.filter((s) => s.status !== 'done');
    if (unfinished.length) throw new Error(`${unfinished.length} step(s) not done`);
    const unapproved = build.steps.filter((s) => s.needsApproval && s.approved !== 'approved');
    if (unapproved.length) throw new Error(`${unapproved.length} sensitive step(s) awaiting approval`);
    build.status = 'done';
    build.reportPath = reportPath || null;
    build.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(build)) as Build;
  }

  /**
   * @sps builds.BuildStore.snapshot
   * @params none
   * @what Read a deep-copy snapshot of the whole build map.
   * @sideEffects none
   * @returns {BuildMap} Deep copy of all projects' builds.
   */
  snapshot(): BuildMap {
    return JSON.parse(JSON.stringify(this.doc)) as BuildMap;
  }
}