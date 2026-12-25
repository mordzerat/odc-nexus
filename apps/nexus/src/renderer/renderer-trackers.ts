/**
 * @file renderer-trackers.ts — USAGE panel: what agents have used, grouped by project, agent, build,
 * client, product, or groupings of your own.
 */

/** Plain names for the built-in groupings (core/trackers BUILTIN_TRACKERS), in the order they are offered. */
const TRACKER_WORDS: Record<string, string> = {
  'internal-project': 'by project',
  'chat-project': 'by agent',
  'build-preset': 'by build',
  client: 'by client',
  product: 'by product',
  'build-session': 'by single build',
};


/**
 * @sps renderer.trackerTags
 * @params none
 * @what Assemble the tracker dimension tags for a new session: project
 *       client/product labels, the selected agent as chat project, and the
 *       chat-options build selection (preset + session).
 * @sideEffects none
 * @returns {Record<string, string>} The tag map.
 */
function trackerTags(): Record<string, string> {
  const tags: Record<string, string> = {};
  if (state.trackerContext.client) tags.client = state.trackerContext.client;
  if (state.trackerContext.product) tags.product = state.trackerContext.product;
  if (state.selected) tags.chatProject = state.selected;
  const buildId = ($('build-select') as HTMLSelectElement).value;
  const build = state.builds.find((b) => b.id === buildId);
  if (build) { tags.buildPreset = build.name; tags.buildSession = build.id; }
  return tags;
}


/**
 * @sps renderer.trackersMsg
 * @what Show a message inside the Usage panel.
 * @params {string} text - Message to display.
 * @sideEffects Mutates the DOM (#trackers-msg).
 * @returns {void}
 */
function trackersMsg(text: string): void {
  $('trackers-msg').textContent = text;
}


/**
 * @sps renderer.refreshTrackers
 * @params none
 * @what Fetch tracker definitions and the current project's labels, then render.
 * @sideEffects Invokes the preload bridge; mutates state and the DOM.
 * @returns {void}
 */
function refreshTrackers(): void {
  const project = projectKey();
  void Promise.all([window.nexus.trackersList(), project ? window.nexus.trackersGetContext(project) : null]).then(([defs, ctx]) => {
    const order = Object.keys(TRACKER_WORDS);
    state.trackers = defs.slice().sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
    if (!defs.some((t) => t.id === state.activeTrackerId)) state.activeTrackerId = state.trackers[0]?.id ?? null;
    state.trackerContext = ctx ?? { client: '', product: '' };
    for (const [id, value] of [['tracker-client', state.trackerContext.client], ['tracker-product', state.trackerContext.product]]) {
      const input = $(id) as HTMLInputElement;
      input.disabled = !project;
      if (document.activeElement !== input) input.value = value;
    }
    renderTrackers();
  }).catch((e: Error) => trackersMsg(e.message));
}


/**
 * @sps renderer.wireTrackers
 * @params none
 * @what Wire the Usage panel: grouping select, custom grouping create and remove,
 *       and the client/product labels (saved on change).
 * @sideEffects Registers DOM listeners; invokes the preload bridge.
 * @returns {void}
 */
function wireTrackers(): void {
  $('tracker-select').addEventListener('change', () => {
    state.activeTrackerId = ($('tracker-select') as HTMLSelectElement).value || null;
    renderTrackers();
  });
  $('tracker-create').addEventListener('click', () => {
    const name = ($('tracker-name') as HTMLInputElement).value.trim();
    const dims = ($('tracker-dims') as HTMLInputElement).value.split(',').map((d) => d.trim()).filter(Boolean);
    if (!name || !dims.length) { trackersMsg('A grouping needs a name and at least one label, for example: client, product'); return; }
    void window.nexus.trackersCreate(name, dims).then((def) => {
      for (const id of ['tracker-name', 'tracker-dims']) ($(id) as HTMLInputElement).value = '';
      state.activeTrackerId = def.id;
      trackersMsg('');
      refreshTrackers();
    }).catch((e: Error) => trackersMsg(e.message));
  });
  // @sps renderer.wireTrackers.saveContext
  // @params none
  // @what Save the project's client/product labels when they change.
  // @sideEffects Invokes the preload bridge; shows a toast.
  // @returns {void}
  const saveContext = (): void => {
    const project = projectKey();
    if (!project) return;
    const ctx = { client: ($('tracker-client') as HTMLInputElement).value.trim(), product: ($('tracker-product') as HTMLInputElement).value.trim() };
    state.trackerContext = ctx;
    void window.nexus.trackersSetContext(project, ctx).then(() => toast('Saved. New sessions of this project count for it.', 'ok')).catch((e: Error) => trackersMsg(e.message));
  };
  $('tracker-client').addEventListener('change', saveContext);
  $('tracker-product').addEventListener('change', saveContext);
  $('tracker-remove').addEventListener('click', () => {
    const def = state.trackers.find((t) => t.id === state.activeTrackerId);
    if (!def || def.builtin || !window.confirm(`Remove the grouping '${def.name}'? Its numbers are removed too.`)) return;
    void window.nexus.trackersRemove(def.id).then(() => {
      state.activeTrackerId = null;
      trackersMsg('');
      refreshTrackers();
    }).catch((e: Error) => trackersMsg(e.message));
  });
}


/** One row of the usage table. */
interface UsageRowLite { key: string; sessions: number; requests: number; estTokens: number; real?: number }


/**
 * @sps renderer.usageRows
 * @what Read the numbers of a grouping. By project they include the token counts an API has reported.
 * @params {string} id - The grouping.
 * @sideEffects Invokes the preload bridge.
 * @returns {Promise<UsageRowLite[]>} The rows, the largest first.
 */
async function usageRows(id: string): Promise<UsageRowLite[]> {
  const rows: UsageRowLite[] = id === 'internal-project'
    ? Object.entries(await window.nexus.usageTotals()).map(([key, t]) => ({ key, sessions: t.sessions, requests: t.requests, estTokens: t.estTokens, real: t.real?.total }))
    : (await window.nexus.trackersTotals(id)).map((t) => ({ key: t.key, sessions: t.sessions, requests: t.requests, estTokens: t.estTokens }));
  return rows.sort((a, b) => b.estTokens - a.estTokens);
}


/**
 * @sps renderer.usageTable
 * @what Build the table of a grouping with a bar per row for its share.
 * @params {UsageRowLite[]} rows - The rows.
 * @sideEffects Creates detached DOM elements.
 * @returns {HTMLTableElement} The table.
 */
function usageTable(rows: UsageRowLite[]): HTMLTableElement {
  const table = document.createElement('table');
  table.className = 'usage-table';
  const reported = rows.some((r) => r.real);
  const max = Math.max(1, ...rows.map((r) => r.estTokens));
  // @sps renderer.usageTable.line
  // @what Append one row of cells.
  // @params {'th' | 'td'} tag - Header or value cells.
  // @params {string[]} cells - Their texts; all but the first are numbers.
  // @sideEffects Mutates the detached table.
  // @returns {HTMLTableRowElement} The row.
  const line = (tag: 'th' | 'td', cells: string[]): HTMLTableRowElement => {
    const tr = table.insertRow();
    cells.forEach((text, i) => { const c = document.createElement(tag); c.textContent = text; if (i) c.className = 'num'; tr.appendChild(c); });
    return tr;
  };
  line('th', ['', 'Sessions', 'Messages', 'Tokens (estimate)', ...(reported ? ['Tokens (reported)'] : [])]).appendChild(document.createElement('th'));
  for (const r of rows) {
    const tr = line('td', [r.key || 'not set', r.sessions.toLocaleString(), r.requests.toLocaleString(), '~' + r.estTokens.toLocaleString(), ...(reported ? [r.real ? r.real.toLocaleString() : ''] : [])]);
    const cell = document.createElement('td');
    cell.className = 'usage-bar-cell';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 8');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', String(Math.max(0.6, (100 * r.estTokens) / max)));
    rect.setAttribute('height', '8');
    svg.appendChild(rect);
    cell.appendChild(svg);
    tr.appendChild(cell);
  }
  return table;
}


/**
 * @sps renderer.renderTrackers
 * @params none
 * @what Render the Usage panel: the grouping select and the table of the chosen grouping.
 * @sideEffects Invokes the preload bridge; mutates the DOM (#tracker-select, #tracker-totals, #tracker-remove).
 * @returns {void}
 */
function renderTrackers(): void {
  const id = state.activeTrackerId ?? '';
  fillSelect('tracker-select', state.trackers.map((t) => [t.id, TRACKER_WORDS[t.id] ?? `by ${t.dims.join(' and ')} (${t.name})`]), id);
  const def = state.trackers.find((t) => t.id === id);
  $('tracker-remove').classList.toggle('hidden', !def || def.builtin);
  if (!def) return;
  void usageRows(id).then((rows) => {
    if (state.activeTrackerId !== id) return;
    $('tracker-totals').replaceChildren(rows.length ? usageTable(rows)
      : emptyState('bars', 'Nothing counted here yet', id === 'client' || id === 'product' ? 'Enter a client or product above; new sessions of this project then count for it.'
        : id.startsWith('build') ? 'Choose a build under “More” below the message box; the sessions you start then count for it.' : 'Every session you start is counted here.'));
  }).catch((e: Error) => trackersMsg(e.message));
}
