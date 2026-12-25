/**
 * @file renderer-models.ts — Local models (owner 2026-12-25): looking for the model servers on this
 * computer, as ODC starts or when the owner asks, and choosing one for the agents.
 */

/** Name under which the switch "Look when ODC starts" is kept; it is on until the owner turns it off. */
const LOOK_AT_START = 'look-at-start';


/**
 * @sps renderer.needsLocalModel
 * @what Tell whether the agents have no local model to run on: the default runtime does not answer, or none is set and an agent on 'default' finds none.
 * @params none
 * @sideEffects none
 * @returns {boolean} False as long as the runtimes are not checked yet.
 */
function needsLocalModel(): boolean {
  if (!Object.keys(state.runtimes).length || !state.effective.length) return false;
  if (state.defaultRuntime) return !runtimeUsable(state.defaultRuntime);
  return (state.doc?.nodes ?? []).some((n) => effectiveNodeRuntime(n) === coreRegistry.DEFAULT_RUNTIME_TOKEN);
}


/**
 * @sps renderer.looksAtStart
 * @what Tell whether ODC looks for local models by itself as it starts.
 * @params none
 * @sideEffects none
 * @returns {boolean} The owner's choice; true until it is turned off.
 */
function looksAtStart(): boolean {
  return remembered(LOOK_AT_START, 'on') === 'on';
}


/**
 * @sps renderer.lookSwitch
 * @what Build the switch "Look when ODC starts" for the dialog; the one in Settings follows it.
 * @params none
 * @sideEffects Creates detached DOM elements; a change is kept for the next start.
 * @returns {HTMLElement} The switch.
 */
function lookSwitch(): HTMLElement {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = looksAtStart();
  box.addEventListener('change', () => {
    remember(LOOK_AT_START, box.checked ? null : 'off');
    ($('look-at-start') as HTMLInputElement).checked = box.checked;
  });
  const label = mkEl('label', 'switch');
  label.append(box, document.createElement('i'), mkEl('span', '', 'Look when ODC starts'));
  return label;
}


/**
 * @sps renderer.findModelsBtn
 * @what Build the button that looks for local models.
 * @params {string} [cls] - Extra class.
 * @sideEffects Creates a detached DOM element; a click opens the dialog.
 * @returns {HTMLButtonElement} The button.
 */
function findModelsBtn(cls = ''): HTMLButtonElement {
  return mkBtn('Find local models', { icon: 'search', cls, title: 'Look for model servers on this computer: Strata, Ollama, LM Studio and others', click: () => { void openLocalModels(); } });
}


/**
 * @sps renderer.lookAtStart
 * @what As ODC starts and the agents have no local model to run on: look for one and offer what was found, or only offer to look when the owner turned the search off.
 * @params none
 * @sideEffects Asks this computer for its models through the bridge; shows a toast.
 * @returns {Promise<void>} Resolves when the offer is shown.
 */
async function lookAtStart(): Promise<void> {
  if (!looksAtStart()) {
    toast('No local model is ready.', 'warn', { label: 'Find local models', run: () => { void openLocalModels(); } }, 'local-models');
    return;
  }
  const found = await window.nexus.localModelsFind().catch(() => [] as LocalServerLite[]);
  if (!needsLocalModel()) return;
  if (found.length) toast(`Found on this computer: ${found.map((s) => s.name).join(', ')}.`, 'ok', { label: 'Choose a model', run: () => { void openLocalModels(found); } }, 'local-models');
  else toast('No local model answers. Start Strata, Ollama or LM Studio and load a model.', 'warn', { label: 'Look again', run: () => { void openLocalModels(); } }, 'local-models');
}


/**
 * @sps renderer.useLocalModel
 * @what Let the agents run on a model that was found: its server becomes the default runtime, and is added first when ODC does not know it yet.
 * @params {LocalServerLite} server - The server.
 * @params {string} model - The chosen model.
 * @sideEffects Saves settings through the bridge; checks the runtimes; closes the dialog; re-renders; shows a toast.
 * @returns {Promise<void>} Resolves when the choice is in use.
 */
async function useLocalModel(server: LocalServerLite, model: string): Promise<void> {
  const known = state.effective.some((e) => e.id === server.id);
  try {
    // Strata runs what is loaded in it; other servers must be told which model to use.
    const named = server.id === 'strata-api' && server.models.length === 1 ? undefined : model;
    await window.nexus.settingsSet(server.id, { hidden: false, model: named, ...(known ? {} : { api: true, provider: 'openai', baseUrl: server.baseUrl }) });
    state.defaultRuntime = await window.nexus.defaultRuntimeSet(server.id);
    await loadRuntimes();
    ($('choice') as HTMLDialogElement).close();
    renderAll();
    toast(`Your agents now run on ${model} (${server.name}).`, 'ok', undefined, 'local-models');
  } catch (e) { settingsFail(e); }
}


/**
 * @sps renderer.localServerBox
 * @what Build one found server with its models, each with a button to use it.
 * @params {LocalServerLite} server - The server.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLElement} The box.
 */
function localServerBox(server: LocalServerLite): HTMLElement {
  const box = mkEl('div', 'lm-server');
  const head = mkEl('div', 'lm-head');
  head.append(mkEl('strong', '', server.name), mkEl('span', 'muted', server.baseUrl.replace(/^https?:\/\//, '').replace(/\/v1\/?$/, '')));
  box.appendChild(head);
  const now = state.effective.find((e) => e.id === server.id);
  for (const model of server.models) {
    const used = state.defaultRuntime === server.id && !now?.hidden && (now?.model ? now.model === model : server.models.length === 1);
    const row = mkEl('div', 'lm-model');
    const name = mkEl('span', 'lm-name', model);
    name.title = model;
    row.append(name, used ? mkPill('in use', 'ok') : mkBtn('Use', { cls: 'primary', title: `Run your agents on ${model}`, click: () => { void useLocalModel(server, model); } }));
    box.appendChild(row);
  }
  return box;
}


/**
 * @sps renderer.openLocalModels
 * @what Show the dialog that looks for model servers on this computer and lists their models to choose from.
 * @params {LocalServerLite[]} [known] - What a search has just found; without it the search starts now.
 * @sideEffects Opens the dialog (#choice); asks this computer for its models through the bridge.
 * @returns {Promise<void>} Resolves when the list is shown.
 */
async function openLocalModels(known?: LocalServerLite[]): Promise<void> {
  const box = $('choice') as HTMLDialogElement;
  clearToast('local-models');
  const list = mkEl('div', 'lm-list');
  // @sps renderer.openLocalModels.show
  // @what List what was found, or say what to do when nothing answers.
  // @params {LocalServerLite[]} found - The servers.
  // @sideEffects Mutates the dialog.
  // @returns {void}
  const show = (found: LocalServerLite[]): void => {
    if (found.length) { list.replaceChildren(...found.map(localServerBox)); return; }
    list.replaceChildren(mkEl('p', '', 'Nothing answers on this computer. Start Strata, Ollama, LM Studio or another model server, load a model, and look again.'),
      mkBtn('My server has another address', { cls: 'link', click: () => {
        box.close();
        setTab('settings');
        ($('settings-add') as HTMLDetailsElement).open = true;
        $('rt-id').focus();
      } }));
  };
  // @sps renderer.openLocalModels.look
  // @what Search now and show the result.
  // @params none
  // @sideEffects Asks this computer for its models through the bridge; mutates the dialog.
  // @returns {Promise<void>} Resolves when the result is shown.
  const look = async (): Promise<void> => {
    again.disabled = true;
    list.replaceChildren(mkEl('p', 'muted', 'Looking on this computer…'));
    try { show(await window.nexus.localModelsFind()); } catch (e) { list.replaceChildren(mkEl('p', 'warn-text', 'The search failed: ' + (e as Error).message)); }
    again.disabled = false;
  };
  const again = mkBtn('Look again', { icon: 'refresh', click: () => { void look(); } });
  const foot = mkEl('div', 'choice-row lm-foot');
  foot.append(again, mkBtn('Close', { cls: 'quiet', click: () => box.close() }), lookSwitch());
  box.replaceChildren(mkEl('h3', '', 'Local models'), mkEl('p', 'muted', 'Model servers on this computer. Your agents run on the one you choose. Only the list of models is asked for; nothing else is sent.'), list, foot);
  if (!box.open) box.showModal();
  if (known) show(known); else await look();
}


/**
 * @sps renderer.wireLocalModels
 * @params none
 * @what Connect the button and the switch in Settings.
 * @sideEffects Registers DOM listeners; mutates the switch.
 * @returns {void}
 */
function wireLocalModels(): void {
  const box = $('look-at-start') as HTMLInputElement;
  box.checked = looksAtStart();
  box.addEventListener('change', () => remember(LOOK_AT_START, box.checked ? null : 'off'));
  $('find-models').addEventListener('click', () => { void openLocalModels(); });
}
