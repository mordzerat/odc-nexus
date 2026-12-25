/**
 * @file renderer-settings.ts — SETTINGS tab: the default runtime, one card per runtime, the choices of
 * the open project, loop and session ceilings, and the limits on text passed between agents. Every
 * change is saved at once.
 */

/** One line about each built-in runtime: what it is and whose login it uses. */
const RUNTIME_ABOUT: Record<string, string> = {
  claude: 'Claude Code. Uses the login of the claude command on this computer.',
  codex: 'Codex CLI. Uses the login of the codex command on this computer.',
  strata: 'The strata command-line agent.',
  ollama: 'The ollama command.',
  opencode: 'The opencode command. Uses its own login.',
  'strata-api': 'The Strata app. On this computer it is found by itself, also when it moved to another port.',
  'maya-api': 'A self-hosted Maya server.',
};

/** Runtime cards the owner has opened. */
const openRuntimes = new Set<string>();

/** What the runtime cards were built from; the same values are not drawn again. */
let runtimeCardsSig = '';


/**
 * @sps renderer.renderRuntimeSelect
 * @params none
 * @what Populate the runtime selector for the selected agent (hot swap, D9).
 *       Owner rule (2026-12-08): the default selection is never an uninstalled
 *       runtime — the runtime the agent would run on when one is usable, else a
 *       disabled placeholder; a cloud runtime is only ever the owner's own choice. Hidden runtimes never appear
 *       (including the node's saved runtime); uninstalled ones stay listed,
 *       labelled, for an explicit choice.
 * @sideEffects Mutates the DOM (#runtime-select).
 * @returns {void}
 */
function renderRuntimeSelect(): void {
  const sel = $('runtime-select') as HTMLSelectElement;
  const node = state.doc?.nodes.find((n) => n.name === state.selected);
  const hidden = new Set(state.effective.filter((e) => e.hidden).map((e) => e.id));
  const ids = new Set(state.effective.map((e) => e.id).filter((id) => !hidden.has(id)));
  if (node && !hidden.has(node.runtime)) ids.add(node.runtime);
  sel.textContent = '';
  for (const id of ids) {
    const opt = document.createElement('option');
    const st = state.runtimes[id];
    opt.value = id;
    opt.textContent = id === coreRegistry.DEFAULT_RUNTIME_TOKEN ? defaultTokenText()
      : st?.available ? `${id} ${runtimeState(id).text}`
      : `${id} (${st ? runtimeState(id).text : 'unknown'})`;
    sel.appendChild(opt);
  }
  // Owner 2026-12-09 (second pass): the machine-level default wins over the
  // saved runtime — the one core rule (effectiveNodeRuntime) decides.
  const now = node ? effectiveNodeRuntime(node) : coreRegistry.localRuntimeIds(state.effective).find(runtimeUsable) ?? '';
  if (runtimeUsable(now)) { sel.value = now; return; }
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = ![...ids].some(runtimeUsable) ? '— nothing installed —' : state.defaultRuntime ? `— ${state.defaultRuntime} ${runtimeState(state.defaultRuntime).text} —` : '— no local runtime —';
  ph.disabled = true;
  ph.selected = true;
  sel.appendChild(ph);
}


/**
 * @sps renderer.renderRuntimeStatus
 * @params none
 * @what Show how many runtimes are ready, the state of the default runtime, and fresh runtime cards when something changed.
 * @sideEffects Mutates the DOM (#runtime-status, #default-runtime-note, the runtime cards).
 * @returns {void}
 */
function renderRuntimeStatus(): void {
  const shown = state.effective.filter((e) => !e.hidden);
  $('runtime-status').textContent = !Object.keys(state.runtimes).length ? 'detecting…'
    : `${shown.filter((e) => state.runtimes[e.id]?.available).length} of ${shown.length} ready`;
  const note = $('default-runtime-note');
  const problem = defaultRuntimeProblem();
  note.classList.toggle('warn-text', !!problem);
  note.textContent = problem || (state.defaultRuntime ? 'Every agent runs on it, whatever the tree says. A loop can keep each agent\'s own runtime.' : 'Agents run on the runtime in the tree, or on the first local one that answers.') + (problem ? '' : ' A cloud runtime is never the default.');
  renderSettings();
}


/**
 * @sps renderer.refreshSettings
 * @params none
 * @what Reload the effective runtime list and re-render everything that shows a runtime.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {Promise<void>} Resolves when the list is shown.
 */
async function refreshSettings(): Promise<void> {
  [state.effective, state.defaultRuntime] = await Promise.all([window.nexus.runtimesEffective(), window.nexus.defaultRuntimeGet()]);
  renderAll();
  void renderAllowedRuntimes();
  maybeNoticeNoDefaultRuntime();
}


/**
 * @sps renderer.settingsFail
 * @what Report a rejected settings call.
 * @params {unknown} e - The rejection reason.
 * @sideEffects Shows a toast.
 * @returns {void}
 */
function settingsFail(e: unknown): void {
  toast('Not saved: ' + (e instanceof Error ? e.message : String(e)), 'err');
}


/**
 * @sps renderer.isAddress
 * @what Tell whether a text is a complete http(s) address.
 * @params {string} text - The text.
 * @sideEffects none
 * @returns {boolean} True for a full address.
 */
function isAddress(text: string): boolean {
  try { return /^https?:$/.test(new URL(text).protocol); } catch { return false; }
}


/**
 * @sps renderer.recheck
 * @what Look again which runtimes answer after a setting of one of them changed, and say whether it does.
 * @params {string} id - The runtime whose setting changed.
 * @sideEffects Probes the runtimes through the bridge; mutates state and the DOM; shows a toast.
 * @returns {Promise<void>} Resolves when the result is shown.
 */
async function recheck(id: string): Promise<void> {
  toast(`Checking ${id}…`, 'info', undefined, id);
  // A field that keeps the cursor would hold back the new list.
  if ($('settings-list').contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  await loadRuntimes();
  state.defaultRuntime = await window.nexus.defaultRuntimeGet();
  renderAll();
  const at = state.effective.find((e) => e.id === id);
  const where = at?.baseUrl ? ' at ' + at.baseUrl : '';
  if (state.runtimes[id]?.available) toast(`${id} answers${where}.`, 'ok', undefined, id);
  else if (at?.api && at.provider !== 'anthropic') toast(`${id}: no model answers${where}. Is the server running with a model loaded? Most servers need /v1 at the end.`, 'warn', undefined, id);
  else toast(`${id} is ${runtimeState(id).text}.`, 'warn', undefined, id);
}


/**
 * @sps renderer.saveRuntimeAddress
 * @what Store where an API runtime answers and say whether it does. An empty
 *       address puts a built-in runtime back on its default.
 * @params {EffectiveLite} rt - The runtime.
 * @params {string} value - The address as typed.
 * @sideEffects Persists settings through the bridge; probes the runtimes; mutates state and the DOM.
 * @returns {void}
 */
function saveRuntimeAddress(rt: EffectiveLite, value: string): void {
  if (value ? !isAddress(value) : !rt.builtin) { toast('Enter a full address, for example http://127.0.0.1:47831/v1', 'warn', undefined, rt.id); return; }
  void window.nexus.settingsSet(rt.id, { baseUrl: value || undefined }).then(() => recheck(rt.id)).catch(settingsFail);
}


/**
 * @sps renderer.runtimeCard
 * @what Build the card of one runtime: its state in one line, and below it, when open, its address or key, what it is, and what can be done with it. A server that does not answer is open by itself, because its address is what usually needs a change.
 * @params {EffectiveLite} rt - The runtime.
 * @sideEffects Creates detached DOM elements; its controls save settings through the bridge.
 * @returns {HTMLElement} The card.
 */
function runtimeCard(rt: EffectiveLite): HTMLElement {
  const st = runtimeState(rt.id);
  const checked = !!Object.keys(state.runtimes).length;
  const open = openRuntimes.has(rt.id) || (!rt.hidden && !!rt.api && checked && !st.ready && !openRuntimes.has('-' + rt.id));
  const card = mkEl('div', 'rt-card ' + (st.ready ? 'rt-ready' : 'rt-off'));
  const head = mkEl('div', 'rt-head');
  const more = mkBtn('', { icon: 'chevron', cls: 'rt-more' + (open ? ' open' : ''), title: open ? 'Show less' : 'Address, key and more' });
  const where = rt.api && rt.baseUrl && st.ready ? ' · ' + rt.baseUrl.replace(/^https?:\/\//, '').replace(/\/v1\/?$/, '') : '';
  const text = mkEl('span', 'rt-state', st.text + where);
  text.title = st.text + where;
  head.append(mkEl('span', 'dot'), mkEl('span', 'rt-name', rt.id), text);
  const local = coreRegistry.isLocalRuntime(rt);
  if (rt.id === state.defaultRuntime) head.appendChild(mkPill('default', 'info'));
  else if (!local && !(rt.builtin === false && !rt.api)) head.appendChild(mkPill('cloud', 'mute'));
  head.appendChild(more);
  // @sps renderer.runtimeCard.toggle
  // @what Open or close the card.
  // @params none
  // @sideEffects Mutates openRuntimes; re-renders the cards.
  // @returns {void}
  const toggle = (): void => {
    if (open) { openRuntimes.delete(rt.id); openRuntimes.add('-' + rt.id); } else { openRuntimes.add(rt.id); openRuntimes.delete('-' + rt.id); }
    renderSettings(true);
  };
  head.addEventListener('click', toggle);
  card.appendChild(head);
  const body = mkEl('div', 'rt-body' + (open ? '' : ' hidden'));
  if (rt.api && rt.provider !== 'anthropic') {
    const url = document.createElement('input');
    url.type = 'text';
    url.className = 'settings-url';
    url.spellcheck = false;
    url.value = rt.baseUrl ?? '';
    url.placeholder = 'address, e.g. http://127.0.0.1:47831/v1';
    url.title = 'Where this runtime answers. A local server can come up on another port after a restart; enter the address it shows and press Enter.';
    url.addEventListener('change', () => saveRuntimeAddress(rt, url.value.trim()));
    body.appendChild(url);
  }
  if (rt.provider === 'anthropic') {
    const key = document.createElement('input');
    key.type = 'password';
    key.placeholder = st.ready ? 'a key is stored; paste another to replace it' : 'API key';
    key.title = 'Stored encrypted on this computer. Without a key, use Claude Code (the claude runtime) with its own login. Subscription logins are never reused.';
    key.addEventListener('change', () => {
      if (!key.value) return;
      const value = key.value;
      key.value = '';
      void window.nexus.runtimeSetKey('anthropic', value).then((res) => { if (!res.ok) throw new Error(res.error); return recheck(rt.id); }).catch(settingsFail);
    });
    body.appendChild(key);
  }
  const tools = coreLoopTools.toolDriverFor(rt);
  body.appendChild(mkEl('div', 'muted', [RUNTIME_ABOUT[rt.id] ?? (rt.api ? 'Added by you.' : `Added by you: runs the command ${rt.exe ?? ''}.`), rt.agentTools ? `Works with its own tools: it can ${coreLoopTools.agentAbilities(rt.agentTools)}. Switch them on and off in Strata under Settings, Tools.` : tools ? 'Can use tools in loops.' : 'Text only in loops.', local ? '' : 'Never the default, because it does not run on this computer; choose it for single agents.'].filter(Boolean).join(' ')));
  const row = mkEl('div', 'rt-actions');
  if (local && st.ready && rt.id !== state.defaultRuntime && !rt.hidden) row.appendChild(mkBtn('Make default', { icon: 'flag', click: () => saveDefaultRuntime(rt.id) }));
  if (!st.ready && rt.downloadUrl) {
    row.appendChild(mkBtn('Get it', { icon: 'download', title: 'Open the official download page', click: () => {
      void window.nexus.runtimesDownload(rt.id).then((res) => { if (!res.ok) throw new Error(res.error); }).catch(settingsFail);
    } }));
  }
  row.appendChild(mkBtn(rt.hidden ? 'Show' : 'Hide', { icon: rt.hidden ? 'eye' : 'eyeoff', title: rt.hidden ? 'Offer it again' : 'Do not offer it anywhere', click: () => {
    void window.nexus.settingsSet(rt.id, { hidden: !rt.hidden }).then(refreshSettings).then(() => {
      if (!rt.hidden) toast(`${rt.id} is hidden.`, 'info', { label: 'Undo', run: () => { void window.nexus.settingsSet(rt.id, { hidden: false }).then(refreshSettings).catch(settingsFail); } });
    }).catch(settingsFail);
  } }));
  if (!rt.builtin) {
    row.appendChild(mkBtn('Remove', { icon: 'trash', click: () => {
      if (window.confirm(`Remove the runtime '${rt.id}' from Nexus?`)) void window.nexus.settingsRemove(rt.id).then(refreshSettings).catch(settingsFail);
    } }));
  }
  body.appendChild(row);
  card.appendChild(body);
  return card;
}


/**
 * @sps renderer.renderSettings
 * @what Render the default-runtime list and one card per runtime: ready ones first, hidden ones in their own group. Nothing is redrawn while the values are the same or the owner is typing in a card.
 * @params {boolean} [force] - True after a card was opened or closed.
 * @sideEffects Mutates the DOM (#default-runtime, #settings-list, #settings-hidden).
 * @returns {void}
 */
function renderSettings(force = false): void {
  const sig = JSON.stringify([state.effective, state.runtimes, state.defaultRuntime]);
  const list = $('settings-list');
  if (!force && (sig === runtimeCardsSig || typingIn(list))) return;
  runtimeCardsSig = sig;
  const shown = state.effective.filter((e) => !e.hidden);
  const hidden = state.effective.filter((e) => e.hidden);
  // @sps renderer.renderSettings.rank
  // @what Order of a card: the default runtime, then the ready ones, local before cloud, then the others.
  // @params {EffectiveLite} e - The runtime.
  // @sideEffects none
  // @returns {number} Smaller comes first.
  const rank = (e: EffectiveLite): number => (e.id === state.defaultRuntime ? 0 : !state.runtimes[e.id]?.available ? 3 : coreRegistry.isLocalRuntime(e) ? 1 : 2);
  list.replaceChildren(...shown.slice().sort((a, b) => rank(a) - rank(b)).map(runtimeCard));
  $('settings-hidden').classList.toggle('hidden', !hidden.length);
  $('settings-hidden-count').textContent = hidden.map((e) => e.id).join(', ');
  $('settings-hidden-list').replaceChildren(...hidden.map(runtimeCard));
  // Owner 2026-12-09: the machine-level default runtime preference.
  const def = $('default-runtime') as HTMLSelectElement;
  def.textContent = '';
  for (const id of new Set(['', ...coreRegistry.localRuntimeIds(state.effective), state.defaultRuntime])) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = id ? `${id} (${state.effective.find((e) => e.id === id)?.hidden ? 'hidden' : runtimeState(id).text})` : 'The first local one that answers';
    def.appendChild(opt);
  }
  def.value = state.defaultRuntime;
}


/**
 * @sps renderer.saveDefaultRuntime
 * @what Set the runtime every agent on this computer runs on first (owner 2026-12-09).
 * @params {string} id - Runtime id, '' for no preference.
 * @sideEffects Persists the setting through the bridge; mutates state; re-renders; shows a toast.
 * @returns {void}
 */
function saveDefaultRuntime(id: string): void {
  void window.nexus.defaultRuntimeSet(id).then((v) => {
    state.defaultRuntime = v;
    renderAll();
    toast(v ? `Agents now run on ${v} first.` : 'Agents run on the runtime in the tree, or on the first local one that answers.', 'ok');
  }).catch(settingsFail);
}


/**
 * @sps renderer.autoNumber
 * @what Make a number field save itself when it is left or Enter is pressed. A value outside its limits is refused and the saved one comes back.
 * @params {string} id - Input element id.
 * @params {string} label - Its name in messages.
 * @params {(n: number) => Promise<number>} save - Stores the number and returns what was stored.
 * @sideEffects Registers a listener that persists the value, shows a toast, and mutates the field.
 * @returns {(n: number) => void} Shows a stored value in the field.
 */
function autoNumber(id: string, label: string, save: (n: number) => Promise<number>): (n: number) => void {
  const el = $(id) as HTMLInputElement;
  let stored = '';
  // @sps renderer.autoNumber.show
  // @what Show a stored value in the field.
  // @params {number} n - The value.
  // @sideEffects Mutates the field.
  // @returns {void}
  const show = (n: number): void => { stored = String(n); el.value = stored; };
  el.addEventListener('change', () => {
    const n = Number(el.value);
    if (el.value.trim() === '' || !Number.isInteger(n) || n < Number(el.min) || n > Number(el.max)) {
      toast(`${label}: a whole number from ${Number(el.min).toLocaleString()} to ${Number(el.max).toLocaleString()}.`, 'warn');
      el.value = stored;
      return;
    }
    void save(n).then((v) => { show(v); toast(`${label}: ${v.toLocaleString()}`, 'ok'); }).catch((e: unknown) => { el.value = stored; settingsFail(e); });
  });
  return show;
}


/** Fields of the open project's ceilings: how to show a stored value in each. */
let showCeilings: { ops: (n: number) => void; subs: (n: number) => void; timeout: (n: number) => void } | null = null;

/**
 * @sps renderer.loadConcurrency
 * @params none
 * @what Load the open project's ceilings and allowed runtimes into their fields (per project: they are locked while none is open).
 * @sideEffects Invokes the preload bridge; mutates the DOM (#settings-project).
 * @returns {Promise<void>} Resolves when the values are shown.
 */
async function loadConcurrency(): Promise<void> {
  const key = projectKey();
  $('settings-project-name').textContent = key ?? 'no project open';
  for (const id of ['conc-ops', 'conc-subs', 'conc-timeout']) ($(id) as HTMLInputElement).disabled = !key;
  void renderAllowedRuntimes();
  if (!key) return;
  const c = await window.nexus.concurrencyGet(key);
  showCeilings?.ops(c.maxOperations);
  showCeilings?.subs(c.maxSubagents);
  showCeilings?.timeout(c.sessionTimeoutMinutes);
}


/**
 * @sps renderer.renderAllowedRuntimes
 * @params none
 * @what Show the installed runtimes as switches: checked ones may be used in the open project (G9, owner Q3; stored as the list of the others).
 * @sideEffects Invokes the preload bridge; mutates the DOM (#disabled-runtimes); a switch saves the list.
 * @returns {Promise<void>} Resolves when the switches are shown.
 */
async function renderAllowedRuntimes(): Promise<void> {
  const box = $('disabled-runtimes');
  const key = projectKey();
  if (!key) { box.replaceChildren(mkEl('span', 'muted', 'Open a project first; this list belongs to it.')); return; }
  const off = await window.nexus.projectRuntimesGet(key);
  if (key !== projectKey()) return;
  // Owner Q3: only installed runtimes are listed; one that is switched off stays visible so it can come back.
  const ids = state.effective.filter((e) => off.includes(e.id) || (!e.hidden && state.runtimes[e.id]?.available)).map((e) => e.id);
  box.replaceChildren(...ids.map((id) => {
    const chip = mkEl('label', 'chip') as HTMLLabelElement;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !off.includes(id);
    cb.addEventListener('change', () => {
      const next = cb.checked ? off.filter((x) => x !== id) : [...off, id];
      void window.nexus.projectRuntimesSet(key, next)
        .then((list) => { toast(list.includes(id) ? `${id} may no longer be used in ${key}.` : `${id} may be used in ${key}.`, 'ok'); return renderAllowedRuntimes(); })
        .catch((e: unknown) => { settingsFail(e); void renderAllowedRuntimes(); });
    });
    chip.append(cb, id);
    return chip;
  }));
  if (!ids.length) box.appendChild(mkEl('span', 'muted', 'No runtime is ready.'));
}


/** Plain words for each limit key; every lock is named, never hidden. */
const LIMIT_LABELS: Record<string, string> = {
  PARENT: 'Parent\'s answer given to a sub-agent',
  REPORT: 'One earlier report',
  DOCUMENT: 'Working text handed to the next agent',
  PRIOR_TOTAL: 'All earlier reports together',
  REPORT_BACK: 'Report back to the first agent',
  GATE_TAIL: 'Output kept per check',
  MAX_DEPTH: 'Levels of sub-agents',
  TURN: 'Draft or critique in a negotiation',
  TRANSCRIPT: 'Negotiation so far',
  SUMMARY: 'Summary of a stage',
  DATA: 'Result of a stage',
  STATE_CHANGES: 'What a stage changed',
  INSTRUCTIONS: 'Instructions of a stage',
  PLAN: 'Plan of a pass',
  STATE: 'State kept between passes',
  RELAY: 'Reports and checks for the wrap-up',
  RETRIEVAL: 'Looked up from earlier passes',
  PACKAGE: 'Everything a stage gets',
};

/** Limit presets by name, as main reports them. */
let limitsPresets: Record<string, { relay: Record<string, number>; pipeline: { sections: Record<string, number>; relay: Record<string, number> } }> = {};

/** Context window each preset is sized for (owner 2026-12-11). */
const LIMIT_PRESET_FITS: Record<string, string> = { low: '32k tokens (default)', medium: '128k tokens', high: '512k tokens', ultra: '1M tokens', mega: '2M tokens' };


/**
 * @sps renderer.limitInputs
 * @params none
 * @what List the limit fields on the page.
 * @sideEffects none
 * @returns {HTMLInputElement[]} The fields.
 */
function limitInputs(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll('#relay-limits input, #pipeline-caps input'));
}


/**
 * @sps renderer.presetValue
 * @what Look up the value a preset has for one limit field.
 * @params {string} name - Preset name.
 * @params {HTMLInputElement} el - The field.
 * @sideEffects none
 * @returns {number | undefined} The value.
 */
function presetValue(name: string, el: HTMLInputElement): number | undefined {
  const p = limitsPresets[name];
  const key = el.dataset.key ?? '';
  return el.dataset.group === 'relay' ? p?.relay[key] : el.dataset.group === 'section' ? p?.pipeline.sections[key] : p?.pipeline.relay[key];
}


/**
 * @sps renderer.showLimitsPreset
 * @params none
 * @what Show which preset the values match, or that they are the owner's own.
 * @sideEffects Mutates the DOM (#limits-current, #limits-preset).
 * @returns {void}
 */
function showLimitsPreset(): void {
  const fields = limitInputs();
  if (!fields.length || !Object.keys(limitsPresets).length) return;
  const name = Object.keys(limitsPresets).find((p) => fields.every((el) => presetValue(p, el) === Number(el.value))) ?? '';
  ($('limits-preset') as HTMLSelectElement).value = name;
  $('limits-current').textContent = name ? 'fits ' + (LIMIT_PRESET_FITS[name] ?? name) : 'your own values';
}


/**
 * @sps renderer.saveLimits
 * @what Store the values of all limit fields and show what was stored (values outside the allowed range are moved to its edge).
 * @params {string} said - What the toast says.
 * @sideEffects Persists the limits through the bridge; re-renders the fields; shows a toast.
 * @returns {void}
 */
function saveLimits(said: string): void {
  const patch: Record<string, Record<string, number>> = { relay: {}, section: {}, relayPkg: {} };
  for (const el of limitInputs()) if (el.value.trim() && Number.isFinite(Number(el.value))) patch[el.dataset.group ?? 'relay'][el.dataset.key ?? ''] = Number(el.value);
  void Promise.all([window.nexus.relayLimitsSet(patch.relay), window.nexus.pipelineCapsSet({ sections: patch.section, relay: patch.relayPkg })])
    .then(renderLimitsPanels).then(() => toast(said, 'ok')).catch(settingsFail);
}


/**
 * @sps renderer.renderLimitsPanels
 * @params none
 * @what Show every limit on text passed between agents with its current value and default, so that no lock is hidden.
 * @sideEffects Invokes the preload bridge; mutates the DOM (#relay-limits, #pipeline-caps, #limits-current).
 * @returns {Promise<void>} Resolves when the fields are shown.
 */
async function renderLimitsPanels(): Promise<void> {
  const [relay, caps] = await Promise.all([window.nexus.relayLimitsGet(), window.nexus.pipelineCapsGet()]);
  // @sps renderer.renderLimitsPanels.rows
  // @what Build the rows of one group of limits.
  // @params {string} group - 'relay', 'section' or 'relayPkg'.
  // @params {Record<string, number>} current - Current values.
  // @params {Record<string, number>} defaults - Built-in values.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement[]} The rows.
  const rows = (group: string, current: Record<string, number>, defaults: Record<string, number>): HTMLElement[] => Object.keys(defaults).map((key) => {
    const row = mkEl('label', 'num-row');
    const el = document.createElement('input');
    el.type = 'number';
    el.min = '1';
    el.max = '8000000';
    el.value = String(current[key] ?? defaults[key]);
    el.dataset.group = group;
    el.dataset.key = key;
    el.title = `default ${defaults[key].toLocaleString()}`;
    el.addEventListener('change', () => saveLimits((LIMIT_LABELS[key] ?? key) + ' saved.'));
    row.append(mkEl('span', '', LIMIT_LABELS[key] ?? key), el);
    return row;
  });
  $('relay-limits').replaceChildren(mkEl('h4', '', 'Send with relay'), ...rows('relay', relay.current, relay.defaults));
  $('pipeline-caps').replaceChildren(mkEl('h4', '', 'Loops'), ...rows('section', caps.current.sections, caps.defaults.sections), ...rows('relayPkg', caps.current.relay, caps.defaults.relay));
  showLimitsPreset();
}


/**
 * @sps renderer.wireLimits
 * @params none
 * @what Connect the limits group: a preset fills and saves all fields, Back to the defaults is the smallest preset.
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireLimits(): void {
  const sel = $('limits-preset') as HTMLSelectElement;
  // @sps renderer.wireLimits.use
  // @what Fill every field with a preset's values and save them.
  // @params {string} name - The preset.
  // @sideEffects Mutates the fields; persists the limits.
  // @returns {void}
  const use = (name: string): void => {
    for (const el of limitInputs()) { const v = presetValue(name, el); if (v !== undefined) el.value = String(v); }
    saveLimits(`Limits now fit a model with ${LIMIT_PRESET_FITS[name] ?? name}.`);
  };
  void window.nexus.limitsPresetsGet().then((presets) => {
    limitsPresets = presets;
    for (const name of ['', ...Object.keys(presets)]) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.disabled = !name;
      opt.textContent = name ? LIMIT_PRESET_FITS[name] ?? name : 'your own values';
      sel.appendChild(opt);
    }
    showLimitsPreset();
  });
  sel.addEventListener('change', () => { if (sel.value) use(sel.value); });
  $('limits-reset').addEventListener('click', () => use('low'));
  void renderLimitsPanels();
}


/** Shows the stored "Most passes per loop" in its field. */
let showLoopCap: ((n: number) => void) | null = null;

/**
 * @sps renderer.syncLoopCapInput
 * @params none
 * @what Show the most passes a loop may have in Settings and as the limit of the LOOP tab's field.
 * @sideEffects Mutates the DOM (#loop-cap, #loop-passes, #loop-count).
 * @returns {void}
 */
function syncLoopCapInput(): void {
  showLoopCap?.(state.loopCap);
  const passes = $('loop-passes') as HTMLInputElement;
  passes.max = String(state.loopCap);
  passes.title = `1 to ${state.loopCap.toLocaleString()} (Most passes per loop, in Settings)`;
  renderLoopCount();
}


/**
 * @sps renderer.addRuntime
 * @params none
 * @what Add a runtime from the form: a server with an OpenAI-style address, a command-line agent, or the Anthropic API.
 * @sideEffects Persists the runtime through the bridge; probes it; clears the form; shows a toast.
 * @returns {void}
 */
function addRuntime(): void {
  // @sps renderer.addRuntime.read
  // @what Read one field of the form.
  // @params {string} id - Element id.
  // @sideEffects none
  // @returns {string} Its trimmed text.
  const read = (id: string): string => ($(id) as HTMLInputElement).value.trim();
  const id = read('rt-id');
  const kind = read('rt-kind');
  const why = !id ? 'Give the runtime a name.'
    : state.effective.some((e) => e.id === id) || id === coreRegistry.DEFAULT_RUNTIME_TOKEN ? `The name '${id}' is taken.`
    : kind === 'cli' && !read('rt-exe') ? 'Enter the command that starts the agent.'
    : kind === 'openai' && !isAddress(read('rt-base')) ? 'Enter a full address, for example http://127.0.0.1:8080/v1' : '';
  if (why) { toast(why, 'warn'); $(!id ? 'rt-id' : kind === 'cli' ? 'rt-exe' : 'rt-base').focus(); return; }
  const patch: Record<string, unknown> = kind === 'cli' ? { exe: read('rt-exe') }
    : { api: true, provider: kind, baseUrl: read('rt-base') || undefined, model: read('rt-model') || undefined };
  void window.nexus.settingsSet(id, patch).then(() => {
    for (const f of ['rt-id', 'rt-exe', 'rt-base', 'rt-model']) ($(f) as HTMLInputElement).value = '';
    ($('settings-add') as HTMLDetailsElement).open = false;
    openRuntimes.add(id);
    return recheck(id);
  }).catch(settingsFail);
}


/**
 * @sps renderer.wireSettings
 * @params none
 * @what Connect the SETTINGS tab and load the stored values.
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireSettings(): void {
  wireLocalModels();
  $('default-runtime').addEventListener('change', () => saveDefaultRuntime(($('default-runtime') as HTMLSelectElement).value));
  $('runtimes-check').addEventListener('click', () => { void checkRuntimes(); });
  const kind = $('rt-kind') as HTMLSelectElement;
  // @sps renderer.wireSettings.fields
  // @what Show only the fields the chosen kind of runtime needs.
  // @params none
  // @sideEffects Mutates the DOM (#settings-add).
  // @returns {void}
  const fields = (): void => {
    $('rt-exe-field').classList.toggle('hidden', kind.value !== 'cli');
    $('rt-base-field').classList.toggle('hidden', kind.value === 'cli');
    $('rt-model-field').classList.toggle('hidden', kind.value === 'cli');
  };
  kind.addEventListener('change', fields);
  fields();
  $('rt-add').addEventListener('click', addRuntime);
  // Per-project ceilings (Constraint 8 / D7) and the loop/delegate session timeout (owner Q2).
  // @sps renderer.wireSettings.ceiling
  // @what Build the save function of one per-project ceiling.
  // @params {'maxOperations' | 'maxSubagents' | 'sessionTimeoutMinutes'} field - The ceiling.
  // @sideEffects none (the returned function persists the value).
  // @returns {(n: number) => Promise<number>} Stores a value and returns what was stored.
  const ceiling = (field: 'maxOperations' | 'maxSubagents' | 'sessionTimeoutMinutes') => (n: number): Promise<number> => {
    const key = projectKey();
    return key ? window.nexus.concurrencySet(key, { [field]: n }).then((c) => c[field]) : Promise.reject(new Error('open a project first'));
  };
  showCeilings = {
    ops: autoNumber('conc-ops', 'Sessions at once per agent', ceiling('maxOperations')),
    subs: autoNumber('conc-subs', 'Delegations at once per agent', ceiling('maxSubagents')),
    timeout: autoNumber('conc-timeout', 'Minutes per loop step', ceiling('sessionTimeoutMinutes')),
  };
  showLoopCap = autoNumber('loop-cap', 'Most passes per loop', (n) => window.nexus.loopCapSet(n).then((c) => { state.loopCap = c; syncLoopCapInput(); return c; }));
  void window.nexus.treeCapGet().then(autoNumber('tree-cap', 'Agent sessions at once', (n) => window.nexus.treeCapSet(n)));
  void window.nexus.negotiationCapGet().then(autoNumber('negotiation-cap', 'Rounds of a negotiation', (n) => window.nexus.negotiationCapSet(n)));
  wireLimits();
}
