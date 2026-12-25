/**
 * @file renderer-automation.ts — AUTOMATE panel: connectors, workflows, triggers.
 */

/**
 * @sps renderer.autoMsg
 * @what Show a message inside the Automate panel.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#auto-msg).
 * @returns {void}
 */
function autoMsg(text: string): void {
  $('auto-msg').textContent = text;
}


/**
 * @sps renderer.runAuto
 * @what Run an automation mutation, refreshing the panel and surfacing errors.
 * @params {Promise<unknown>} p - The IPC promise to run.
 * @params {string} [done] - What to say when it worked.
 * @sideEffects Refreshes automation; mutates the DOM on error; may show a toast.
 * @returns {void}
 */
function runAuto(p: Promise<unknown>, done = ''): void {
  p.then(() => { autoMsg(''); if (done) toast(done, 'ok'); refreshAutomation(); })
    .catch((e: Error) => autoMsg(e.message));
}


/**
 * @sps renderer.refreshAutomation
 * @params none
 * @what Fetch and render connectors, workflows, and triggers for the project.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshAutomation(): void {
  const project = projectKey();
  if (!project) {
    state.connectors = [];
    state.workflows = [];
    state.triggers = [];
    renderAutomation();
    return;
  }
  Promise.all([
    window.nexus.automationConnectors(project),
    window.nexus.automationWorkflows(project),
    window.nexus.automationTriggers(project),
  ]).then(([conns, wfs, trigs]) => {
    state.connectors = conns;
    state.workflows = wfs;
    state.triggers = trigs;
    if (!wfs.some((w) => w.id === state.activeWorkflowId)) state.activeWorkflowId = wfs.length ? wfs[0].id : null;
    renderAutomation();
  }).catch((e: Error) => autoMsg(e.message));
}


/**
 * @sps renderer.stepsToText
 * @what Serialize workflow steps back into editable "action key=value" lines.
 * @params {WorkflowStepLite[]} steps - Steps to serialize.
 * @sideEffects none
 * @returns {string} The step lines.
 */
function stepsToText(steps: WorkflowStepLite[]): string {
  return steps.map((s) => s.action + ' ' + Object.entries(s.params).map(([k, v]) => k + '=' + v).join(' ')).join('\n');
}


/**
 * @sps renderer.autoProject
 * @params none
 * @what Get the project automation is stored for, asking for one when none is open.
 * @sideEffects May show a message.
 * @returns {string | null} The project key.
 */
function autoProject(): string | null {
  const project = projectKey();
  if (!project) needFolder('automation belongs to a project');
  return project;
}


/**
 * @sps renderer.addStep
 * @what Put a ready-made step at the end of the workflow's text, with the names of this project's first board and connection filled in, and select its text to be changed.
 * @params {string} action - The kind of step.
 * @sideEffects Mutates the DOM (#workflow-steps); moves the focus.
 * @returns {void}
 */
function addStep(action: string): void {
  const board = activeBoard() ?? state.boards[0];
  const line = ({
    notify: 'notify text={agent} is done',
    'create-card': `create-card board=${board?.name ?? 'Board'} title=Check the work of {agent}`,
    'append-note': `append-note board=${board?.name ?? 'Board'} card=${board?.cards[0]?.title ?? 'title of the card'} text={agent} has worked on this`,
    'start-agent': `start-agent connection=${state.connectors[0]?.id ?? 'name'} prompt=What should it do?`,
  } as Record<string, string>)[action];
  const box = $('workflow-steps') as HTMLTextAreaElement;
  box.value = (box.value.trim() ? box.value.trimEnd() + '\n' : '') + line;
  box.focus();
  box.setSelectionRange(box.value.lastIndexOf('=') + 1, box.value.length);
}


/**
 * @sps renderer.wireAutomation
 * @params none
 * @what Wire the Automate panel: connector add/remove/toggle, workflow
 *       create/save/remove/select, trigger add/toggle/remove.
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireAutomation(): void {
  const steps = $('workflow-steps') as HTMLTextAreaElement;
  for (const [action, label, tip] of [['notify', 'Show a message', 'notify'], ['create-card', 'Make a card', 'create-card'], ['append-note', 'Add to a card', 'append-note'], ['start-agent', 'Ask a connection', 'start-agent: sends the prompt to one of the connections on the right']]) {
    $('workflow-adds').appendChild(mkBtn(label, { icon: 'plus', title: tip, click: () => addStep(action) }));
  }
  $('conn-add').addEventListener('click', () => {
    const project = autoProject();
    const id = ($('conn-id') as HTMLInputElement).value.trim();
    const baseUrl = ($('conn-url') as HTMLInputElement).value.trim();
    if (!project) return;
    if (!id || !isAddress(baseUrl)) { autoMsg('A connection needs a name and a full address, for example http://127.0.0.1:8080/v1'); return; }
    runAuto(window.nexus.automationSetConnector(project, {
      id,
      kind: ($('conn-kind') as HTMLSelectElement).value as 'openai-compat' | 'anthropic',
      baseUrl,
      model: ($('conn-model') as HTMLInputElement).value.trim(),
      enabled: ($('conn-enabled') as HTMLInputElement).checked,
      note: '',
    }), `Connection '${id}' added.`);
    for (const f of ['conn-id', 'conn-url', 'conn-model']) ($(f) as HTMLInputElement).value = '';
  });
  $('workflow-create').addEventListener('click', () => {
    const project = autoProject();
    const input = $('workflow-name') as HTMLInputElement;
    const name = input.value.trim();
    if (!project) return;
    if (!name) { autoMsg('Give the workflow a name.'); input.focus(); return; }
    // The steps of the open workflow are not copied into a new one.
    const text = state.activeWorkflowId ? '' : steps.value;
    runAuto(window.nexus.automationCreateWorkflow(project, name, text).then((w) => { state.activeWorkflowId = w.id; }), `Workflow '${name}' created.`);
    input.value = '';
  });
  onEnter('workflow-name', 'workflow-create');
  $('workflow-save').addEventListener('click', () => {
    const project = autoProject();
    if (!project) return;
    if (!state.activeWorkflowId) { autoMsg('Create a workflow first: give it a name below.'); $('workflow-name').focus(); return; }
    const lines = steps.value.split('\n').filter((l) => l.trim()).length;
    runAuto(window.nexus.automationSetWorkflowSteps(project, state.activeWorkflowId, steps.value).then((w) => {
      if (w.steps.length < lines) toast(`${plural(lines - w.steps.length, 'line')} left out: a step starts with notify, create-card, append-note or start-agent.`, 'warn');
      else toast('Steps saved.', 'ok');
    }));
  });
  $('workflow-remove').addEventListener('click', () => {
    const project = autoProject();
    const wf = state.workflows.find((w) => w.id === state.activeWorkflowId);
    if (!project || !wf || !window.confirm(`Delete the workflow '${wf.name}'? Triggers that run it stop working.`)) return;
    runAuto(window.nexus.automationRemoveWorkflow(project, wf.id));
  });
  $('workflow-select').addEventListener('change', () => {
    state.activeWorkflowId = ($('workflow-select') as HTMLSelectElement).value || null;
    renderAutomation();
  });
  $('trig-add').addEventListener('click', () => {
    const project = autoProject();
    const workflowId = ($('trig-workflow') as HTMLSelectElement).value;
    if (!project) return;
    if (!workflowId) { autoMsg('Create a workflow first; a trigger starts one.'); $('workflow-name').focus(); return; }
    runAuto(window.nexus.automationAddTrigger(project, 'session-exit', workflowId), 'The workflow now runs whenever an agent\'s session ends.');
  });
}


/**
 * @sps renderer.renderAutomation
 * @params none
 * @what Render the Automate panel: connector rows with explicit enable
 *       toggles, the workflow editor, and trigger rows.
 * @sideEffects Mutates the DOM (#auto-connectors, #workflow-*, #auto-triggers).
 * @returns {void}
 */
function renderAutomation(): void {
  const project = projectKey() ?? '';
  const none = project ? '' : 'Open a project first; automation belongs to it.';
  $('auto-connectors').replaceChildren(...state.connectors.map((c) => {
    const row = mkEl('div', 'auto-row');
    const text = mkEl('span', 'auto-text');
    text.append(mkEl('b', '', c.id), mkEl('div', 'muted', c.baseUrl + (c.model ? ' · ' + c.model : '')));
    row.append(mkSwitch('', c.enabled, `Allow workflows of this project to use '${c.id}'`, (on) => runAuto(window.nexus.automationSetConnector(project, { ...c, enabled: on }))), text,
      mkBtn('', { icon: 'trash', title: 'Remove this connection', click: () => runAuto(window.nexus.automationRemoveConnector(project, c.id)) }));
    return row;
  }));
  // D6: app-originated endpoints are explicit per project; their traffic passes the egress chokepoint.
  if (!state.connectors.length) $('auto-connectors').textContent = none || 'None yet. Only the step start-agent needs one.';
  fillSelect('workflow-select', state.workflows.length ? state.workflows.map((w) => [w.id, `${w.name} (${plural(w.steps.length, 'step')})`]) : [['', 'no workflow yet']], state.activeWorkflowId ?? '');
  fillSelect('trig-workflow', state.workflows.length ? state.workflows.map((w) => [w.id, 'run ' + w.name]) : [['', 'no workflow yet']], state.activeWorkflowId ?? '');
  $('workflow-remove').classList.toggle('hidden', !state.activeWorkflowId);
  const wf = state.workflows.find((w) => w.id === state.activeWorkflowId);
  const steps = $('workflow-steps') as HTMLTextAreaElement;
  if (document.activeElement !== steps) steps.value = wf ? stepsToText(wf.steps) : '';
  $('auto-triggers').replaceChildren(...state.triggers.map((t) => {
    const row = mkEl('div', 'auto-row');
    const name = state.workflows.find((w) => w.id === t.workflowId)?.name;
    row.append(mkSwitch('', t.enabled, 'Switch this trigger on or off', (on) => runAuto(window.nexus.automationSetTriggerEnabled(project, t.id, on))),
      mkEl('span', 'auto-text', `When an agent session ends: ${name ? 'run ' + name : 'its workflow was deleted'}`),
      mkBtn('', { icon: 'trash', title: 'Remove this trigger', click: () => runAuto(window.nexus.automationRemoveTrigger(project, t.id)) }));
    return row;
  }));
  if (!state.triggers.length) $('auto-triggers').textContent = none || 'None yet.';
}
