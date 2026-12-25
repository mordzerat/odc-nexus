/**
 * @file renderer-builds.ts — BUILD panel: build plans, step lifecycle, approval gate, reports.
 */

/**
 * @sps renderer.buildMsg
 * @what Show a message inside the Build panel.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#build-msg).
 * @returns {void}
 */
function buildMsg(text: string): void {
  $('build-msg').textContent = text;
}


/**
 * @sps renderer.activeBuild
 * @params none
 * @what Read the currently selected build (or null).
 * @sideEffects none
 * @returns {BuildLite | null} The active build.
 */
function activeBuild(): BuildLite | null {
  return state.builds.find((b) => b.id === state.activeBuildId) ?? null;
}


/**
 * @sps renderer.runBuild
 * @what Run a build mutation, refreshing the panel and surfacing errors.
 * @params {Promise<unknown>} p - The IPC promise to run.
 * @sideEffects Refreshes builds; mutates the DOM on error.
 * @returns {void}
 */
function runBuild(p: Promise<unknown>): void {
  p.then(() => { buildMsg(''); refreshBuilds(); })
    .catch((e: Error) => buildMsg(e.message));
}


/**
 * @sps renderer.refreshBuilds
 * @params none
 * @what Fetch and render the project's Build Mode builds, and offer them as a usage tag in the chat options.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshBuilds(): void {
  const project = projectKey();
  if (!project) { state.builds = []; state.activeBuildId = null; renderBuilds(); return; }
  window.nexus.buildsList(project).then((list) => {
    state.builds = list;
    if (!list.some((b) => b.id === state.activeBuildId)) state.activeBuildId = list.length ? list[0].id : null;
    renderBuilds();
    const cur = ($('build-select') as HTMLSelectElement).value;
    fillSelect('build-select', [['', 'none'], ...list.map((b): [string, string] => [b.id, b.name])], list.some((b) => b.id === cur) ? cur : '');
  }).catch((e: Error) => buildMsg(e.message));
}


/**
 * @sps renderer.reportFileName
 * @what Derive a safe delivery file name for a build's completion report.
 * @params {BuildLite} build - The build.
 * @sideEffects none
 * @returns {string} Sanitized '<build name> — report.md'.
 */
function reportFileName(build: BuildLite): string {
  return (build.name + ' — report').replace(/[\\/:*?"<>|]/g, '_') + '.md';
}


/**
 * @sps renderer.deliverReport
 * @what Post a build's completion report as a file card in the open chat.
 * @params {BuildLite} build - The build.
 * @params {string} path - Path of its report.
 * @sideEffects Mutates the open chat; shows a toast.
 * @returns {void}
 */
function deliverReport(build: BuildLite, path: string): void {
  const file = { path, name: reportFileName(build) };
  if (state.activeChat !== null) appendMessage(state.activeChat, 'system', '[delivered] completion report', [file]);
  toast(state.activeChat !== null ? 'The report is in the open chat.' : 'The report is written.', 'ok', { label: 'Open it', run: () => { void window.nexus.filesOpen(path).then((r) => { if (!r.ok) tell(r.error ?? 'could not open the report'); }); } });
}


/**
 * @sps renderer.createBuild
 * @what Create a build and show it.
 * @params {string} name - Its name.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function createBuild(name: string): void {
  const project = projectKey();
  if (!project) { needFolder('builds belong to a project'); return; }
  if (!name) { buildMsg('Give the build a name.'); $('build-name').focus(); return; }
  ($('build-name') as HTMLInputElement).value = '';
  runBuild(window.nexus.buildsCreate(project, name).then((b) => { state.activeBuildId = b.id; }));
}


/**
 * @sps renderer.wireBuilds
 * @params none
 * @what Wire the Build panel controls: select, create/remove build, add
 *       step, complete (writes report + delivers a chat file card), re-deliver.
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireBuilds(): void {
  $('build-panel-select').addEventListener('change', () => {
    state.activeBuildId = ($('build-panel-select') as HTMLSelectElement).value || null;
    renderBuilds();
  });
  $('build-create').addEventListener('click', () => createBuild(($('build-name') as HTMLInputElement).value.trim()));
  $('build-remove').addEventListener('click', () => {
    const project = projectKey();
    const build = activeBuild();
    if (!project || !build) return;
    if (!window.confirm(`Remove build '${build.name}' and its ${build.steps.length} step(s)?`)) return;
    runBuild(window.nexus.buildsRemove(project, build.id));
  });
  $('build-step-add').addEventListener('click', () => {
    const project = projectKey();
    const build = activeBuild();
    const input = $('build-step-input') as HTMLInputElement;
    const approval = $('build-step-approval') as HTMLInputElement;
    const text = input.value.trim();
    if (!project || !build || !text) { input.focus(); return; }
    runBuild(window.nexus.buildsAddStep(project, build.id, text, approval.checked));
    input.value = '';
    approval.checked = false;
    input.focus();
  });
  onEnter('build-name', 'build-create');
  onEnter('build-step-input', 'build-step-add');
  $('build-complete').addEventListener('click', () => {
    const project = projectKey();
    const build = activeBuild();
    if (!project || !build) return;
    window.nexus.buildsComplete(project, build.id).then((res) => {
      state.buildReports.set(build.id, res.reportPath);
      buildMsg('');
      deliverReport(build, res.reportPath);
      refreshBuilds();
    }).catch((e: Error) => buildMsg('Not complete yet: ' + e.message + '.'));
  });
  $('build-deliver').addEventListener('click', () => {
    const build = activeBuild();
    const path = build ? state.buildReports.get(build.id) ?? build.reportPath : null;
    if (build && path) deliverReport(build, path);
  });
}


/**
 * @sps renderer.buildStepRow
 * @what Build the row of one step: its state in words, its text, the approval it waits for, and what can be done next.
 * @params {string} project - Project key.
 * @params {BuildLite} build - The build.
 * @params {BuildStepLite} s - The step.
 * @sideEffects Creates detached DOM elements; wires controls to IPC.
 * @returns {HTMLElement} The row.
 */
function buildStepRow(project: string, build: BuildLite, s: BuildStepLite): HTMLElement {
  const row = mkEl('div', 'build-step');
  const word: Record<BuildStepLite['status'], [string, string]> = { todo: ['to do', 'mute'], running: ['running', 'run'], done: ['done', 'ok'], failed: ['failed', 'err'] };
  row.append(mkPill(...word[s.status]), mkEl('span', 'step-text' + (s.status === 'done' ? ' muted' : ''), s.text));
  // @sps renderer.buildStepRow.act
  // @what Add one button to the row.
  // @params {string} label - Its text.
  // @params {string} tip - Tooltip.
  // @params {() => Promise<unknown>} run - The action.
  // @params {string} [cls] - Extra class.
  // @sideEffects Mutates the detached row.
  // @returns {void}
  const act = (label: string, tip: string, run: () => Promise<unknown>, cls = ''): void => { row.appendChild(mkBtn(label, { title: tip, cls, click: () => runBuild(run()) })); };
  if (s.needsApproval) {
    if (s.approved === 'approved') row.appendChild(mkPill('approved', 'ok'));
    else {
      if (s.approved === 'denied') row.appendChild(mkPill('denied', 'err'));
      act('Approve', 'Allow this step. The decision is recorded in the report.', () => window.nexus.buildsDecide(project, build.id, s.id, 'approved'), 'primary');
      if (s.approved !== 'denied') act('Deny', 'Do not allow this step', () => window.nexus.buildsDecide(project, build.id, s.id, 'denied'));
    }
  }
  if (s.status === 'todo' || s.status === 'failed') act('Start', 'Mark it as running', () => window.nexus.buildsSetStepStatus(project, build.id, s.id, 'running'));
  if (s.status !== 'done') act('Done', 'Mark it as done', () => window.nexus.buildsSetStepStatus(project, build.id, s.id, 'done'));
  if (s.status === 'running') act('Failed', 'Mark it as failed', () => window.nexus.buildsSetStepStatus(project, build.id, s.id, 'failed'));
  if (s.status === 'done') act('Reopen', 'Put it back to do', () => window.nexus.buildsSetStepStatus(project, build.id, s.id, 'todo'), 'quiet');
  row.appendChild(mkBtn('', { icon: 'trash', title: 'Remove this step', click: () => runBuild(window.nexus.buildsRemoveStep(project, build.id, s.id)) }));
  return row;
}


/**
 * @sps renderer.renderBuilds
 * @params none
 * @what Render the Build panel: build selector, plan steps with lifecycle
 *       and approval buttons, and completion actions.
 * @sideEffects Mutates the DOM (#build-panel-select, #build-plan).
 * @returns {void}
 */
function renderBuilds(): void {
  const build = activeBuild();
  const plan = $('build-plan');
  fillSelect('build-panel-select', state.builds.map((b) => [b.id, b.name]), state.activeBuildId ?? '').classList.toggle('hidden', !state.builds.length);
  for (const id of ['build-remove', 'build-add-row', 'build-actions']) $(id).classList.toggle('hidden', !build);
  if (!build) {
    plan.replaceChildren(projectKey()
      ? emptyState('list', 'No build yet', 'A build is a list of steps you tick off. Test runs from the Agent tab are listed here too.', [mkBtn('Create the first build', { icon: 'plus', cls: 'primary', click: () => createBuild('Build') })])
      : emptyState('folder', 'No project open', 'Builds belong to a project.', [openFolderBtn()]));
    return;
  }
  const done = build.steps.filter((s) => s.status === 'done').length;
  const wait = build.steps.filter((s) => s.needsApproval && s.approved !== 'approved').length;
  const head = mkEl('div', 'build-head');
  head.append(mkEl('h3', '', build.name), mkPill(build.status === 'done' ? 'complete' : build.status, build.status === 'done' ? 'ok' : 'mute'),
    mkEl('span', 'muted', build.steps.length ? `${done} of ${plural(build.steps.length, 'step')} done` : 'no steps yet'));
  if (wait) head.appendChild(mkPill(`${wait} waiting for you`, 'warn'));
  const report = state.buildReports.get(build.id) ?? build.reportPath;
  $('build-deliver').classList.toggle('hidden', !report);
  ($('build-complete') as HTMLButtonElement).disabled = !build.steps.length;
  plan.replaceChildren(head, ...build.steps.map((s) => buildStepRow(projectKey()!, build, s)));
}
