/**
 * @file renderer-tree.ts — Tree canvas: cards, flow view, zoom, search selection, hot swap,
 * bulk swap, loading and saving, and the paused gate. Tree logic (swap planning, status summaries,
 * the waiting overlay) is the single core implementation loaded through
 * coreBundle (R10, 2026-12-11) — no hand-written mirrors.
 */


/**
 * @sps renderer.applyDeferredSwap
 * @what Apply a node's deferred runtime swap (D9 §4.1.1) at its task boundary:
 *       the session has exited, so the node is no longer on the old runtime.
 *       Marks the tree dirty (the swap persists via Save) and reports the change.
 * @params {string} name - Node whose boundary was reached.
 * @params {number | null} exitSessionId - The session that just exited (its chat
 *       receives the notice when it has one).
 * @sideEffects Mutates the node's runtime, state.pendingSwaps, state.treeDirty;
 *       appends a system message to a chat; shows a toast.
 * @returns {void}
 */
function applyDeferredSwap(name: string, exitSessionId: number | null): void {
  const pend = state.pendingSwaps[name];
  if (!pend) return;
  delete state.pendingSwaps[name];
  const node = state.doc?.nodes.find((x) => x.name === name);
  if (!node) return;
  node.runtime = pend.runtime;
  state.treeDirty = true;
  const chatId = exitSessionId !== null ? state.sessionChat.get(exitSessionId) : undefined;
  appendMessage(chatId ?? state.activeChat ?? -1, 'system',
    `[nexus] deferred runtime swap applied at task boundary — '${name}' now runs on '${pend.runtime}'. Chat context did not carry over (workspace state and the saved tree did).`);
  toast(`${name} now runs on ${pend.runtime}.`, 'ok');
}


/**
 * @sps renderer.agentBusy
 * @what Tell whether an agent has a session that is at work now (an open one that waits for a message does not count).
 * @params {string} name - Node name.
 * @sideEffects none
 * @returns {boolean} True when it is at work.
 */
function agentBusy(name: string): boolean {
  return [...state.sessionNode].some(([id, owner]) => owner === name && state.busy.has(id));
}


/**
 * @sps renderer.endSessions
 * @what Stop all sessions of an agent, at work or waiting.
 * @params {string} name - Node name.
 * @sideEffects Stops the sessions over IPC; mutates state.sessionNode, state.busy and state.statuses.
 * @returns {void}
 */
function endSessions(name: string): void {
  for (const [id, owner] of [...state.sessionNode]) {
    if (owner !== name) continue;
    window.nexus.stopAgent(id);
    state.sessionNode.delete(id);
    state.busy.delete(id);
  }
  const st = state.statuses[name];
  if (st && st.status === 'running') st.status = state.paused.has(name) ? 'paused' : 'idle';
}


/**
 * @sps renderer.forceSwapNow
 * @what Owner-forced hot swap (D9 §4.1.1 force option): stop the node's live
 *       sessions and apply its deferred runtime swap immediately. Never restarts
 *       or sends anything — the owner presses Start (which sends nothing) or Send.
 * @params {string} name - Node whose pending swap is forced.
 * @sideEffects Stops the node's sessions over IPC; mutates the node's runtime,
 *       state.sessionNode, state.statuses, state.pendingSwaps, state.treeDirty;
 *       appends a system message.
 * @returns {void}
 */
function forceSwapNow(name: string): void {
  const pend = state.pendingSwaps[name];
  if (!pend) return;
  endSessions(name);
  const node = state.doc?.nodes.find((x) => x.name === name);
  if (node) { node.runtime = pend.runtime; state.treeDirty = true; }
  delete state.pendingSwaps[name];
  appendMessage(state.activeChat ?? -1, 'system',
    `[nexus] forced runtime swap — '${name}' now runs on '${pend.runtime}' (session stopped; nothing sent — press Start to run again). Chat context did not carry over.`);
  renderAll();
}


/**
 * @sps renderer.subtreeOf
 * @what Collect the names of an agent and everything below it.
 * @params {string} name - The agent.
 * @sideEffects none
 * @returns {Set<string>} The names.
 */
function subtreeOf(name: string): Set<string> {
  const names = new Set<string>([name]);
  for (let size = 0; size !== names.size;) {
    size = names.size;
    for (const n of state.doc?.nodes ?? []) if (n.parent && names.has(n.parent)) names.add(n.name);
  }
  return names;
}


/**
 * @sps renderer.applyBulkSwap
 * @what Apply the bulk runtime swap request (D9 §4.1.1): scope (entire tree or
 *       the selected subtree), pattern (all / current runtime / role), target
 *       runtime, optional force. Idle nodes swap immediately; running nodes
 *       defer to their task boundary — or are stopped and swapped now when
 *       forced. Marks the tree dirty and reports the split in chat. Never sends
 *       anything to a provider.
 * @params none
 * @sideEffects Mutates node runtimes, state.pendingSwaps, live sessions (force),
 *       state.treeDirty; appends a system message.
 * @returns {void}
 */
function applyBulkSwap(): void {
  const nodes = state.doc?.nodes ?? [];
  if (!nodes.length) return;
  const scope = ($('bulk-scope') as HTMLSelectElement).value;
  const field = ($('bulk-match') as HTMLSelectElement).value as 'all' | 'runtime' | 'role';
  const value = ($('bulk-value') as HTMLInputElement).value.trim();
  const target = ($('bulk-target') as HTMLSelectElement).value;
  const force = ($('bulk-force') as HTMLInputElement).checked;
  if (!target) { tell('bulk swap: pick a target runtime.'); return; }
  if (field !== 'all' && !value) { tell('bulk swap: enter the pattern (runtime id or role).'); return; }
  let names = nodes.map((n) => n.name);
  if (scope === 'subtree' && state.selected) {
    const keep = subtreeOf(state.selected);
    names = names.filter((x) => keep.has(x));
  }
  const entries = names.map((name) => {
    const n = nodes.find((x) => x.name === name)!;
    return { name, runtime: n.runtime, role: n.role, running: agentBusy(name) };
  });
  const plan = coreAgentTree.planBulkSwap(entries, { field, value: value || undefined }, force);
  for (const name of plan.applied) {
    const n = nodes.find((x) => x.name === name);
    if (!n) continue;
    // An open session would go on with the old runtime: the next message opens one on the new runtime.
    endSessions(name);
    n.runtime = target;
    delete state.pendingSwaps[name];
  }
  for (const name of plan.deferred) state.pendingSwaps[name] = { runtime: target };
  state.treeDirty = true;
  appendMessage(state.activeChat ?? -1, 'system',
    `[nexus] bulk swap → '${target}': ${plan.applied.length} applied, ${plan.deferred.length} deferred to task boundary (scope=${scope}, match=${field}${field !== 'all' ? ':' + value : ''}). Save the tree to persist.`);
  toast(`${plural(plan.applied.length, 'agent')} changed to ${target}` + (plan.deferred.length ? `, ${plan.deferred.length} after the current task` : '') + '.', 'ok');
  renderAll();
}


/**
 * @sps renderer.refreshDelegations
 * @what Reload the delegation ledger and re-apply the derived waiting overlay
 *       (waiting = issued an outstanding delegation with no running session).
 *       The overlay rule is the single core implementation (node-state.ts,
 *       R10) — no hand-written mirror.
 * @params none
 * @sideEffects Invokes the preload bridge; mutates state; re-renders.
 * @returns {Promise<void>} Resolves once the overlay is applied.
 */
async function refreshDelegations(): Promise<void> {
  try {
    state.delegationRecords = await window.nexus.delegationHistory();
  } catch { /* best-effort: keep the last known records */ }
  coreNodeState.applyWaitingOverlay(state.statuses, coreNodeState.deriveWaiting(state.statuses, state.delegationRecords));
  renderAll();
}


/**
 * @sps renderer.toggleNodePaused
 * @what Toggle a node's dispatch gate: paused nodes refuse new dispatches
 *       (Delegate, loop passes) while any running task finishes. The gate is
 *       shown as the paused status while the node has no live session.
 * @params {string} name - Node name.
 * @sideEffects Mutates state.paused and state.statuses; re-renders.
 * @returns {void}
 */
function toggleNodePaused(name: string): void {
  const st = state.statuses[name];
  if (state.paused.has(name)) {
    state.paused.delete(name);
    if (st && st.status === 'paused') st.status = 'idle';
  } else {
    state.paused.add(name);
    if (st && (st.status === 'idle' || st.status === 'waiting')) st.status = 'paused';
  }
  renderAll();
}


/** Avatar colours of the usual roles; other roles get a stable one from their name. */
const ROLE_HUE: Record<string, number> = { orchestrator: 3, reviewer: 0, implementer: 2, researcher: 5, planner: 1, writer: 4 };

/** Names a tree file can hold: a letter first, then letters, digits, underscores, or hyphens. */
const AGENT_NAME = /^[A-Za-z_$][\w$-]*$/;


/**
 * @sps renderer.hueClass
 * @what Pick one of six stable avatar colours for an agent by its role, so that agents of one kind look alike.
 * @params {NexusNodeLite} n - The agent.
 * @sideEffects none
 * @returns {string} A class name hue-0 … hue-5.
 */
function hueClass(n: NexusNodeLite): string {
  const role = (n.role || n.name).toLowerCase();
  if (role in ROLE_HUE) return 'hue-' + ROLE_HUE[role];
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 'hue-' + (h % 6);
}


/**
 * @sps renderer.initialsOf
 * @what Derive up to two uppercase initials from an agent name for its avatar (word starts, else the first two characters).
 * @params {string} name - Agent node name.
 * @sideEffects none
 * @returns {string} One or two characters; '?' for an empty name.
 */
function initialsOf(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+|(?=[A-Z][a-z])/).filter(Boolean);
  const raw = words.length >= 2 ? words[0][0] + words[1][0] : name.slice(0, 2);
  return raw.toUpperCase() || '?';
}


/**
 * @sps renderer.nodeMatches
 * @what Decide whether a node matches the tree search query (case-insensitive substring of name, role, runtime or prompt). An empty query matches every node.
 * @params {NexusNodeLite} n - Node to test.
 * @params {string} q - Search text as typed.
 * @sideEffects none
 * @returns {boolean} True when the node matches.
 */
function nodeMatches(n: NexusNodeLite, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [n.name, n.role ?? '', n.runtime, n.prompt ?? ''].some((v) => v.toLowerCase().includes(needle));
}


/**
 * @sps renderer.selectNode
 * @what Select a tree node (from a card, the agent list, the loop stages, or the inspector) and re-render. Collapsed agents
 *       above it are opened, so that the choice is always visible.
 * @params {string} name - Node name to select.
 * @params {boolean} [center=false] - Also scroll the canvas to center the node.
 * @sideEffects Mutates state.selected and state.collapsed; re-renders all views; may scroll the canvas.
 * @returns {void}
 */
function selectNode(name: string, center = false): void {
  const nodes = state.doc?.nodes ?? [];
  if (!nodes.some((n) => n.name === name)) return;
  state.selected = name;
  let up = nodes.find((n) => n.name === name)?.parent;
  while (up) { state.collapsed.delete(up); up = nodes.find((n) => n.name === up)?.parent; }
  // The chat follows the agent. The chat of a loop at work stays: its stages are what is being watched.
  const open = state.chats.find((c) => c.id === state.activeChat);
  const inLoop = state.activeChat !== null && state.activeChat === state.loopChatId;
  if (inLoop ? loopMode() !== 'busy' : open?.node !== name) {
    const own = state.chats.filter((c) => c.node === name && c.id !== state.loopChatId);
    state.activeChat = own.length ? own[own.length - 1].id : null;
  }
  renderAll();
  if (center) centerOnSelected();
}


/**
 * @sps renderer.renderTree
 * @params none
 * @what Render the agent tree in the active view mode: the card canvas
 *       (default) or the dependencies & flow diagram.
 * @sideEffects Mutates the DOM (#tree-canvas).
 * @returns {void}
 */
function renderTree(): void {
  if (state.treeView === 'flow') renderTreeFlow();
  else renderTreeCards();
  if (state.treeAutoFit) autoFitTree();
  else setTreeZoom(state.treeZoom);
}


/**
 * @sps renderer.treeZoomEl
 * @what Return the zoom wrapper inside #tree-canvas that all tree views render
 *       into, creating it on first use.
 * @params none
 * @sideEffects Creates the wrapper DOM element when missing.
 * @returns {HTMLElement} The wrapper element.
 */
function treeZoomEl(): HTMLElement {
  const canvas = $('tree-canvas');
  let wrap = document.getElementById('tree-zoom');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'tree-zoom';
    canvas.textContent = '';
    canvas.appendChild(wrap);
  }
  return wrap;
}


/**
 * @sps renderer.setTreeZoom
 * @what Apply a zoom level to the tree and refresh the zoom label.
 * @params {number} z - New zoom level (clamped to [0.4, 2.5]).
 * @sideEffects Mutates state.treeZoom and the DOM (#tree-zoom, label).
 * @returns {void}
 */
function setTreeZoom(z: number): void {
  state.treeZoom = Math.min(2.5, Math.max(0.4, Math.round(z * 100) / 100));
  treeZoomEl().style.zoom = String(state.treeZoom);
  $('tree-zoom-label').textContent = Math.round(state.treeZoom * 100) + '%';
}


/**
 * @sps renderer.zoomByHand
 * @what Change the zoom at the owner's request; from then on the tree is no longer fitted by itself.
 * @params {number} d - Change of the zoom level.
 * @sideEffects Mutates state.treeAutoFit, state.treeZoom and the DOM.
 * @returns {void}
 */
function zoomByHand(d: number): void {
  state.treeAutoFit = false;
  setTreeZoom(state.treeZoom + d);
}


/**
 * @sps renderer.measureTree
 * @what Measure how much room the tree has and how much it needs at 100 %.
 * @params none
 * @sideEffects Sets the zoom to 1 while measuring (the caller sets it afterwards).
 * @returns {{w: number, h: number, cw: number, ch: number} | null} Needed and available size; null while nothing is laid out.
 */
function measureTree(): { w: number; h: number; cw: number; ch: number } | null {
  const canvas = $('tree-canvas');
  const wrap = treeZoomEl();
  wrap.style.zoom = '1';
  const pad = getComputedStyle(canvas);
  const cw = canvas.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
  const ch = canvas.clientHeight - parseFloat(pad.paddingTop) - parseFloat(pad.paddingBottom);
  const w = wrap.scrollWidth;
  const h = wrap.scrollHeight;
  return w > 0 && h > 0 && cw > 0 && ch > 0 ? { w, h, cw, ch } : null;
}


/**
 * @sps renderer.fitTreeZoom
 * @what Scale the tree so that all of it is visible (the Fit button).
 * @params none
 * @sideEffects Mutates state.treeAutoFit, state.treeZoom and the DOM.
 * @returns {void}
 */
function fitTreeZoom(): void {
  state.treeAutoFit = false;
  const m = measureTree();
  setTreeZoom(m ? Math.min(m.cw / m.w, m.ch / m.h) : state.treeZoom);
}


/**
 * @sps renderer.autoFitTree
 * @what Scale a tree down until all of it fits, but not below 80 %: a tree that would need less fits in its width only,
 *       and never so far that it cannot be read. Does nothing once the owner has chosen a zoom.
 * @params none
 * @sideEffects Mutates state.treeZoom and the DOM.
 * @returns {void}
 */
function autoFitTree(): void {
  if (!state.treeAutoFit) return;
  const m = measureTree();
  if (!m) { setTreeZoom(1); return; }
  const wide = Math.min(1, m.cw / m.w);
  const all = Math.min(wide, m.ch / m.h);
  setTreeZoom(all >= 0.8 ? all : Math.max(0.65, wide));
}


/**
 * @sps renderer.centerOnSelected
 * @what Scroll the canvas so the selected node's card is centered.
 * @params none
 * @sideEffects Mutates the canvas scroll position.
 * @returns {void}
 */
function centerOnSelected(): void {
  const canvas = $('tree-canvas');
  const el = canvas.querySelector('.tnode.selected, .flow-node.selected');
  if (!el) return;
  const cr = canvas.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  canvas.scrollBy({
    left: (er.left + er.width / 2) - (cr.left + cr.width / 2),
    top: (er.top + er.height / 2) - (cr.top + cr.height / 2),
    behavior: 'smooth',
  });
}


/** Renderer-side view of a loop run (mirrors core/improve-loop.ts per the no-import rule). */
interface LoopRunLite {
  id: string;
  project: string;
  objective: string;
  node: string;
  nodePrompt: string;
  runtime: string;
  maxPasses: number;
  passCount: number;
  status: 'running' | 'waiting' | 'stopped' | 'cap-reached' | 'complete';
  /** True when the run may pause for the owner; `ask` is what it wants to know. */
  pause?: boolean;
  ask?: string;
  /** Tree file the run reads, relative to the app folder (absent for files outside it). */
  treeFile?: string;
  carry: string;
  passes: Array<{
    pass: number;
    startedMs: number;
    endedMs: number | null;
    exitCode: number | null;
    outcome: 'ok' | 'failed' | 'killed' | 'skipped' | 'timeout';
    outputBytes: number;
    carryChars: number;
    reflection?: { progressEvidence: string; issues: string[]; nextHint: string };
    roleRecords?: Array<{
      node: string;
      phase: 'plan' | 'delegate' | 'synthesize';
      kind?: 'task' | 'review';
      outcome: 'ok' | 'failed' | 'killed' | 'skipped' | 'timeout';
      exitCode: number | null;
      outputBytes: number;
      /** D13 relay contract status (delegate phase only). */
      status?: 'success' | 'failure' | 'incomplete';
      /** D13 capped contract SUMMARY (stored only, never raw output). */
      summary?: string;
      /** Tool calls of a session that had tools. */
      tools?: { access: 'read' | 'write'; calls: number; failed: number; denied: number };
      /** Why a failed session failed. */
      problem?: string;
    }>;
  }>;
  completeMs: number | null;
  completionEvidence?: string | null;
  createdAt: string;
  progress: 'no-data' | 'improving' | 'stalled' | 'degrading';
  /** What the run's sessions may do in the workspace (absent = text only). */
  tools?: 'off' | 'read' | 'write';
  /** D13 relay-cycle pipeline state: versioned with a decision audit log. */
  state?: {
    version: number;
    cycleId: string;
    text: string;
    log: Array<{ version: number; cycleId: string; accepted: string[]; modified: string[]; rejected: string[] }>;
  };
}


/**
 * @sps renderer.flowCurve
 * @what Build a cubic-bezier path string between two points: a vertical
 *       S-curve for tree edges, a horizontal S-curve for delegation edges.
 * @params {number} x1 - Start x.
 * @params {number} y1 - Start y.
 * @params {number} x2 - End x.
 * @params {number} y2 - End y.
 * @params {boolean} horizontal - True for side-to-side delegation curves.
 * @sideEffects none
 * @returns {string} The path `d` attribute.
 */
function flowCurve(x1: number, y1: number, x2: number, y2: number, horizontal: boolean): string {
  if (horizontal) {
    const mx = (x1 + x2) / 2;
    return `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
  }
  const my = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
}


/**
 * @sps renderer.renderTreeFlow
 * @params none
 * @what Render the dependencies & flow view: the agent tree as a top-down
 *       SVG diagram (delegation arrows, status-colored nodes, tidy layout)
 *       plus the recent actual delegations recorded in the ledger.
 * @sideEffects Mutates the DOM (#tree-canvas).
 * @returns {void}
 */
function renderTreeFlow(): void {
  const canvas = treeZoomEl();
  canvas.textContent = '';
  const nodes = state.doc ? state.doc.nodes : [];
  if (!nodes.length) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = 'no agents in this tree — load a .nexus file';
    canvas.appendChild(empty);
    return;
  }
  const roots = nodes.filter((n) => !n.parent);

  const slotW = 150;
  const levelH = 96;
  const nodeW = 120;
  const nodeH = 44;
  let nextSlot = 0;
  let maxDepth = 0;
  const pos = new Map<string, { x: number; y: number }>();
  // @sps renderer.renderTreeFlow.layout
  // @params {string} name - Node to lay out.
  // @params {number} depth - Tree depth of this node.
  // @what Assign a horizontal center: leaves take the next slot, parents center over their children.
  // @sideEffects Records the position in `pos`; advances the slot counter and maxDepth.
  // @returns {number} The horizontal center assigned to this node.
  const layout = (name: string, depth: number): number => {
    if (depth > maxDepth) maxDepth = depth;
    const y = depth * levelH + 24;
    const kids = nodes.filter((n) => n.parent === name);
    let x: number;
    if (!kids.length) {
      x = nextSlot * slotW + slotW / 2;
      nextSlot += 1;
    } else {
      const xs = kids.map((k) => layout(k.name, depth + 1));
      x = (xs[0] + xs[xs.length - 1]) / 2;
    }
    pos.set(name, { x, y });
    return x;
  };
  for (const r of roots) layout(r.name, 0);

  const width = Math.max(nextSlot * slotW, 320);
  const height = maxDepth * levelH + 90;

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('class', 'flow-svg');
  const defs = document.createElementNS(SVG_NS, 'defs');
  const marker = document.createElementNS(SVG_NS, 'marker');
  marker.setAttribute('id', 'flow-arrow');
  marker.setAttribute('viewBox', '0 0 10 10');
  marker.setAttribute('refX', '9');
  marker.setAttribute('refY', '5');
  marker.setAttribute('markerWidth', '7');
  marker.setAttribute('markerHeight', '7');
  marker.setAttribute('orient', 'auto-start-reverse');
  const arrowHead = document.createElementNS(SVG_NS, 'path');
  arrowHead.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
  arrowHead.setAttribute('class', 'flow-arrow-head');
  marker.appendChild(arrowHead);
  defs.appendChild(marker);
  // Extra arrow heads for the delegation edge kinds (Stage F legend).
  for (const pair of [['flow-arrow-deleg', 'flow-arrow-deleg-head'], ['flow-arrow-ret', 'flow-arrow-ret-head']] as const) {
    const mk = document.createElementNS(SVG_NS, 'marker');
    mk.setAttribute('id', pair[0]);
    mk.setAttribute('viewBox', '0 0 10 10');
    mk.setAttribute('refX', '9');
    mk.setAttribute('refY', '5');
    mk.setAttribute('markerWidth', '7');
    mk.setAttribute('markerHeight', '7');
    mk.setAttribute('orient', 'auto-start-reverse');
    const head = document.createElementNS(SVG_NS, 'path');
    head.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    head.setAttribute('class', pair[1]);
    mk.appendChild(head);
    defs.appendChild(mk);
  }
  svg.appendChild(defs);

  for (const n of nodes) {
    if (!n.parent) continue;
    const p = pos.get(n.parent);
    const c = pos.get(n.name);
    if (!p || !c) continue;
    // Tree edges are curved (Stage F): parent bottom to child top, S-curve.
    const edge = document.createElementNS(SVG_NS, 'path');
    edge.setAttribute('d', flowCurve(p.x, p.y + nodeH / 2, c.x, c.y - nodeH / 2, false));
    edge.setAttribute('class', 'flow-edge');
    edge.setAttribute('marker-end', 'url(#flow-arrow)');
    svg.appendChild(edge);
  }

  for (const n of nodes) {
    const p = pos.get(n.name);
    if (!p) continue;
    const status = shownStatus(n.name);
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'flow-node st-' + status + (n.name === state.selected ? ' selected' : ''));
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(p.x - nodeW / 2));
    rect.setAttribute('y', String(p.y - nodeH / 2));
    rect.setAttribute('width', String(nodeW));
    rect.setAttribute('height', String(nodeH));
    rect.setAttribute('rx', '8');
    g.appendChild(rect);
    const label = document.createElementNS(SVG_NS, 'text');
    label.setAttribute('x', String(p.x));
    label.setAttribute('y', String(p.y - 2));
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('class', 'flow-node-name');
    label.textContent = n.name;
    g.appendChild(label);
    const sub = document.createElementNS(SVG_NS, 'text');
    sub.setAttribute('x', String(p.x));
    sub.setAttribute('y', String(p.y + 13));
    sub.setAttribute('text-anchor', 'middle');
    sub.setAttribute('class', 'flow-node-sub');
    sub.textContent = [runtimeLabel(n), status === 'idle' ? n.role : statusWord(status)].filter(Boolean).join(' · ');
    g.appendChild(sub);
    g.addEventListener('click', () => selectNode(n.name));
    svg.appendChild(g);
  }
  // Legend (Stage F): the three edge kinds the reference diagram distinguishes.
  const legend = document.createElement('div');
  legend.className = 'flow-legend';
  // @sps renderer.renderTreeFlow.legendItem
  // @params {string} cls - Stroke class for the sample path.
  // @params {string} label - Legend text.
  // @what Build one legend row: a small sample stroke plus its label.
  // @sideEffects Creates detached DOM elements.
  // @returns {HTMLElement} The legend row.
  const legendItem = (cls: string, label: string): HTMLElement => {
    const row = document.createElement('span');
    row.className = 'flow-legend-item';
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('width', '28');
    s.setAttribute('height', '10');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M 0 5 C 9 5, 19 5, 28 5');
    p.setAttribute('class', cls);
    s.appendChild(p);
    row.appendChild(s);
    row.appendChild(document.createTextNode(label));
    return row;
  };
  legend.append(
    legendItem('flow-edge', 'parent of'),
    legendItem('flow-deledge', 'delegates to'),
    legendItem('flow-retedge', 'returns result'),
  );
  canvas.appendChild(legend);

  // @sps renderer.renderTreeFlow.delegationEdges
  // @params {DelegationLite[]} records - Ledger records (the newest twelve used).
  // @what Draw recent ledger delegations as dashed edges between laid-out nodes;
  //       completed delegations add a dotted reverse "returns result" edge.
  // @sideEffects Appends SVG paths to the diagram.
  // @returns {void}
  const delegationEdges = (records: DelegationLite[]): void => {
    for (const r of records.slice(-12)) {
      const a = pos.get(r.from);
      const b = pos.get(r.to);
      if (!a || !b) continue;
      const fwd = document.createElementNS(SVG_NS, 'path');
      fwd.setAttribute('d', flowCurve(a.x + nodeW / 2, a.y, b.x - nodeW / 2, b.y, true));
      fwd.setAttribute('class', 'flow-deledge st-' + r.status);
      fwd.setAttribute('marker-end', 'url(#flow-arrow-deleg)');
      svg.appendChild(fwd);
      if (r.status === 'done') {
        const back = document.createElementNS(SVG_NS, 'path');
        back.setAttribute('d', flowCurve(b.x - nodeW / 2, b.y + 12, a.x + nodeW / 2, a.y + 12, true));
        back.setAttribute('class', 'flow-retedge');
        back.setAttribute('marker-end', 'url(#flow-arrow-ret)');
        svg.appendChild(back);
      }
    }
  };

  const scroll = document.createElement('div');
  scroll.className = 'flow-scroll';
  scroll.appendChild(svg);
  canvas.appendChild(scroll);

  const list = document.createElement('div');
  list.className = 'flow-delegations';
  canvas.appendChild(list);
  delegationEdges(state.delegationRecords);
  renderFlowDelegations(list, state.delegationRecords);
}


/**
 * @sps renderer.renderFlowDelegations
 * @params {HTMLElement} list - Container to fill with the delegation rows.
 * @params {DelegationLite[]} records - Ledger records (oldest first).
 * @what Render the most recent delegations as "from → to · kind · status" rows.
 * @sideEffects Mutates the given container.
 * @returns {void}
 */
function renderFlowDelegations(list: HTMLElement, records: DelegationLite[]): void {
  list.textContent = '';
  const head = document.createElement('h4');
  head.textContent = 'Recent delegations';
  list.appendChild(head);
  if (!records.length) {
    const none = document.createElement('div');
    none.className = 'muted';
    none.textContent = 'no delegations recorded yet — use Delegate to hand a task to another agent';
    list.appendChild(none);
    return;
  }
  const recent = records.slice(-12).reverse();
  for (const r of recent) {
    const row = document.createElement('div');
    row.className = 'flow-delegation st-' + r.status;
    const who = document.createElement('span');
    who.textContent = `${r.from} → ${r.to}`;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = ` · ${r.kind} · ${r.status}`;
    row.append(who, meta);
    list.appendChild(row);
  }
}


/**
 * @sps renderer.setTreeView
 * @params {'cards' | 'flow'} view - View mode to activate.
 * @what Switch the tree canvas between the card layout and the flow diagram.
 * @sideEffects Mutates state and DOM (#tree-view-toggle, #tree-canvas).
 * @returns {void}
 */
function setTreeView(view: 'cards' | 'flow'): void {
  state.treeView = view;
  $('tree-view-cards').classList.toggle('active', view === 'cards');
  $('tree-view-flow').classList.toggle('active', view === 'flow');
  renderTree();
}


/**
 * @sps renderer.treeTitle
 * @what Name the loaded tree: its own title, else its project name.
 * @params none
 * @sideEffects none
 * @returns {string} The title.
 */
function treeTitle(): string {
  return state.treeInfo?.title || state.doc?.project || 'Agent tree';
}


/**
 * @sps renderer.renderTreeStatus
 * @params none
 * @what Show the tree's name and whether it has unsaved changes; the Save button appears in the header only when there is
 *       something to save.
 * @sideEffects Mutates the DOM (#tree-title-text, #tree-save, #tree-save-now, #tree-dirty, #tree-file-toggle).
 * @returns {void}
 */
function renderTreeStatus(): void {
  $('tree-title-text').textContent = treeTitle();
  $('tree-title').title = (state.treeInfo?.about ? state.treeInfo.about + '\n' : '') + 'Click to choose another tree';
  const btn = $('tree-save') as HTMLButtonElement;
  btn.classList.toggle('dirty', state.treeDirty);
  $('tree-save-now').classList.toggle('hidden', !state.treeDirty);
  $('tree-dirty').textContent = state.treeDirty ? '● unsaved' : '';
  $('tree-file-toggle').classList.toggle('dirty', state.treeDirty);
  const file = $('tree-file') as HTMLInputElement;
  if (document.activeElement !== file) file.value = state.treeFile ?? '';
}


/**
 * @sps renderer.setHeaderMenu
 * @what Owner Q10a (2026-12-11): open or close one of the tree header's collapsible groups
 *       (Actions menu, Tree file row); opening one closes the other so the canvas keeps
 *       its space. UI state only.
 * @params {'quick' | 'file' | null} which - Group to open, or null to close both.
 * @sideEffects Mutates the DOM (#quick-actions, #tree-row, their toggles' aria-expanded).
 * @returns {void}
 */
function setHeaderMenu(which: 'quick' | 'file' | null): void {
  $('quick-actions').classList.toggle('hidden', which !== 'quick');
  $('tree-row').classList.toggle('hidden', which !== 'file');
  $('quick-actions-toggle').setAttribute('aria-expanded', String(which === 'quick'));
  $('tree-file-toggle').setAttribute('aria-expanded', String(which === 'file'));
  if (which === 'quick') fillRuntimeSelect($('tree-child-runtime') as HTMLSelectElement);
}


/**
 * @sps renderer.saveTreeNow
 * @what Save the tree to its file. A tree without a file, or "Save as", asks for one first; cancelling leaves the tree
 *       as it is.
 * @params {boolean} [as=false] - Ask for a new file even when the tree has one.
 * @sideEffects May open a file dialog; writes the tree file over the bridge; mutates state and the DOM.
 * @returns {Promise<boolean>} True when it was saved.
 */
async function saveTreeNow(as = false): Promise<boolean> {
  if (!state.doc) return false;
  const file = as || !state.treeFile ? await window.nexus.treePick(true) : state.treeFile;
  if (!file) return false;
  try {
    if (!(await window.nexus.saveTree(file, state.doc))) throw new Error('the file was not written');
  } catch (e) {
    $('tree-errors').textContent = 'Save failed: ' + (e as Error).message;
    toast('The tree was not saved: ' + (e as Error).message, 'err');
    return false;
  }
  state.treeFile = file;
  state.treeDirty = false;
  $('tree-errors').textContent = '';
  toast('Tree saved.', 'ok');
  renderTreeStatus();
  renderLoop();
  return true;
}


/**
 * @sps renderer.applyTree
 * @what Make a tree the current one and forget what belonged to the old one (pauses, collapsed agents, test output, zoom).
 * @params {NexusDocLite} doc - The tree.
 * @params {TreeInfoLite | null} info - What its file says about it.
 * @params {string | null} file - Its file; null for a tree that has none yet.
 * @sideEffects Mutates state; re-renders all views.
 * @returns {void}
 */
function applyTree(doc: NexusDocLite, info: TreeInfoLite | null, file: string | null): void {
  state.doc = doc;
  state.treeInfo = info;
  state.treeFile = file;
  state.treeDirty = false;
  state.selected = doc.nodes[0]?.name ?? null;
  state.loopNode = null;
  state.treeAutoFit = true;
  state.paused.clear();
  state.collapsed.clear();
  state.worktreeCounts.clear();
  state.testsOutput = {};
  resetStatuses();
  renderAll();
}


/**
 * @sps renderer.leaveTree
 * @what Ask what to do with unsaved changes before another tree takes the place of this one.
 * @params none
 * @sideEffects May open a dialog and save the tree.
 * @returns {Promise<boolean>} True when the tree may be replaced.
 */
async function leaveTree(): Promise<boolean> {
  if (!state.treeDirty) return true;
  const a = await choose('Unsaved changes', `“${treeTitle()}” has changes that are not saved.`, [
    { label: 'Save and go on', value: 'save', primary: true }, { label: 'Discard changes', value: 'drop' },
  ]);
  return a === 'drop' || (a === 'save' && await saveTreeNow());
}


/**
 * @sps renderer.loadTreeFile
 * @what Load a tree file and make it the current tree. A file with mistakes is not loaded; the mistakes are shown.
 * @params {string} file - Path of the .nexus file (absolute, or relative to the app).
 * @sideEffects Reads the file over the bridge; may ask about unsaved changes; mutates state and the DOM.
 * @returns {Promise<boolean>} True when the tree was loaded.
 */
async function loadTreeFile(file: string): Promise<boolean> {
  if (!file || !(await leaveTree())) return false;
  const err = $('tree-errors');
  try {
    const res = await window.nexus.loadTree(file);
    const errors = res.errors.length ? res.errors : res.doc.nodes.length ? [] : ['the file has no agents'];
    if (errors.length) { err.textContent = errors.join('; '); toast('This tree cannot be used: ' + errors[0], 'err'); return false; }
    err.textContent = '';
    applyTree(res.doc, res.info, file);
    maybeNoticeNoDefaultRuntime();
    return true;
  } catch (e) {
    err.textContent = 'load failed: ' + (e as Error).message;
    toast('The tree could not be loaded: ' + (e as Error).message, 'err');
    return false;
  }
}


/**
 * @sps renderer.addChildAgent
 * @what Add an agent under the given one (or under the selected agent) and select it. It starts on the runtime chosen in
 *       the Actions menu, by default the machine's default runtime.
 * @params {string} [under] - Name of the parent.
 * @sideEffects Mutates the tree; marks it unsaved; re-renders.
 * @returns {void}
 */
function addChildAgent(under?: string): void {
  if (!state.doc) return;
  const parent = under ?? state.selected ?? state.doc.nodes[0]?.name;
  if (!parent) return;
  const sel = $('tree-child-runtime') as HTMLSelectElement;
  if (!sel.value) fillRuntimeSelect(sel);
  // One word: a tree file cannot name an agent with a space in it.
  let count = state.doc.nodes.length + 1;
  let name = 'Agent' + count;
  while (state.doc.nodes.some((n) => n.name === name)) name = 'Agent' + (++count);
  // Children inherit the parent's worktree by default (owner Q1); the
  // inspector's create action is the explicit override to an isolated one.
  state.doc.nodes.push({ name, parent, runtime: sel.value || coreRegistry.DEFAULT_RUNTIME_TOKEN, role: 'implementer', worktree: state.doc.nodes.find((n) => n.name === parent)?.worktree });
  state.treeDirty = true;
  state.statuses[name] = { status: 'idle', activity: 0 };
  setTab('agent');
  selectNode(name, true);
  ($('insp-name-input') as HTMLInputElement | null)?.select();
}


/**
 * @sps renderer.treeCard
 * @what Build the card of one agent: who it is, what it does, on which runtime, and what it is doing now.
 * @params {NexusNodeLite} n - The agent.
 * @params {number} step - Its place in the running order among its siblings; 0 to leave it out.
 * @sideEffects Creates detached DOM elements; a click selects the agent.
 * @returns {HTMLElement} The card.
 */
function treeCard(n: NexusNodeLite, step: number): HTMLElement {
  const status = shownStatus(n.name);
  const activity = state.statuses[n.name]?.activity ?? 0;
  const searching = state.treeSearch.trim().length > 0;
  const card = mkEl('div', 'tnode st-' + status + (n.name === state.selected ? ' selected' : '') + (searching ? (nodeMatches(n, state.treeSearch) ? ' match' : ' dim') : ''));
  const head = mkEl('div', 'tnode-head');
  const titles = mkEl('div', 'tnode-titles');
  // One line below the name: the runtime, then the role, or what it is doing now (a count of output events, never a percentage).
  const sub = mkEl('span', 'tnode-sub', runtimeLabel(n));
  if (status !== 'idle') sub.append(' · ', mkEl('b', 'tnode-now', statusWord(status) + (status === 'running' && activity ? ' ⚡' + activity : '')));
  else if (n.role) sub.append(' · ' + n.role);
  sub.title = sub.textContent ?? '';
  titles.append(mkEl('span', 'tnode-name', n.name), sub);
  head.append(mkEl('span', 'tnode-avatar ' + hueClass(n), initialsOf(n.name)), titles);
  const kids = (state.doc?.nodes ?? []).filter((x) => x.parent === n.name).length;
  if (kids) {
    const shut = state.collapsed.has(n.name);
    const toggle = mkEl('button', 'tnode-toggle quiet', shut ? `▸ ${kids}` : '▾') as HTMLButtonElement;
    toggle.type = 'button';
    toggle.title = shut ? `Show its ${plural(kids, 'sub-agent')}` : `Hide its ${plural(kids, 'sub-agent')}`;
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (shut) state.collapsed.delete(n.name);
      else state.collapsed.add(n.name);
      renderTree();
    });
    head.appendChild(toggle);
  } else if (step) {
    const no = mkEl('span', 'tnode-step', String(step));
    no.title = 'Its place in the running order';
    head.appendChild(no);
  }
  card.appendChild(head);
  if (n.prompt) { const p = mkEl('div', 'tnode-prompt', n.prompt); p.title = n.prompt; card.appendChild(p); }
  const meta = mkEl('div', 'tnode-meta');
  // @sps renderer.treeCard.chip
  // @what Append one small fact to the card.
  // @params {string} text - The fact.
  // @params {string} tip - Tooltip.
  // @sideEffects Mutates the detached card.
  // @returns {void}
  const chip = (text: string, tip: string): void => { const c = mkEl('span', 'tnode-chip', text); c.title = tip; meta.appendChild(c); };
  if (n.worktree) chip('⎇ ' + n.worktree, 'The branch of this agent\'s own worktree; its sessions run there');
  if (n.negotiate) chip('⇄ ' + n.negotiate, `Drafts, and ${n.negotiate} criticises, until both agree`);
  if (meta.childElementCount) card.appendChild(meta);
  card.addEventListener('click', () => selectNode(n.name));
  return card;
}


/**
 * @sps renderer.renderTreeCards
 * @params none
 * @what Render the agent tree as cards with connector lines. Many sub-agents without sub-agents of their own share one
 *       frame that wraps into rows, in running order, so that a team of eight fits without scrolling sideways.
 * @sideEffects Mutates the DOM (#tree-canvas).
 * @returns {void}
 */
function renderTreeCards(): void {
  const canvas = treeZoomEl();
  canvas.textContent = '';
  const nodes = state.doc?.nodes ?? [];
  const roots = nodes.filter((n) => !n.parent);
  // @sps renderer.renderTreeCards.emitGroup
  // @what Append one agent's card and, unless it is collapsed, its sub-agents.
  // @params {NexusNodeLite} n - The agent.
  // @params {HTMLElement} parentEl - Container to append to.
  // @params {number} step - Its place among its siblings; 0 for the top.
  // @sideEffects Appends DOM elements.
  // @returns {void}
  const emitGroup = (n: NexusNodeLite, parentEl: HTMLElement, step: number): void => {
    const group = mkEl('div', 'tgroup');
    group.appendChild(treeCard(n, step));
    const kids = nodes.filter((x) => x.parent === n.name);
    if (kids.length && !state.collapsed.has(n.name)) {
      const order = kids.length > 1;
      if (kids.length > 4 && kids.every((k) => !nodes.some((x) => x.parent === k.name))) {
        const box = mkEl('div', 'tleafs');
        kids.forEach((k, i) => box.appendChild(treeCard(k, i + 1)));
        group.appendChild(box);
      } else {
        const row = mkEl('div', 'tchildren');
        kids.forEach((k, i) => { const child = mkEl('div', 'tchild'); row.appendChild(child); emitGroup(k, child, order ? i + 1 : 0); });
        group.appendChild(row);
      }
    }
    parentEl.appendChild(group);
  };
  const rootRow = mkEl('div', 'troots');
  for (const r of roots) { const child = mkEl('div', 'tchild'); rootRow.appendChild(child); emitGroup(r, child, 0); }
  canvas.appendChild(rootRow);
  if (!roots.length) canvas.appendChild(emptyState('tree', 'No agents in this tree', 'Choose one of the ready-made trees, or load a .nexus file.', [mkBtn('Choose a tree', { icon: 'tree', cls: 'primary', click: () => openOverlay('trees') })]));
}


/**
 * @sps renderer.runtimeUsable
 * @what Tell whether a runtime answers and is not hidden.
 * @params {string} id - Runtime id.
 * @sideEffects none
 * @returns {boolean} True when agents can run on it now.
 */
function runtimeUsable(id: string): boolean {
  return !!state.runtimes[id]?.available && !state.effective.some((e) => e.id === id && e.hidden);
}


/**
 * @sps renderer.fillRuntimeSelect
 * @what Fill a list with the visible runtimes and their state. A choice already made is kept; else the machine's default is
 *       chosen when it answers, else the first local runtime that does, never one that cannot run (owner 2026-12-08/09) and
 *       never a cloud runtime (owner 2026-12-25): that is the owner's choice. Hidden runtimes never appear.
 * @params {HTMLSelectElement} sel - The list.
 * @params {string[]} [extra] - Further ids to offer (runtimes agents of the tree are saved on).
 * @sideEffects Mutates the list.
 * @returns {void}
 */
function fillRuntimeSelect(sel: HTMLSelectElement, extra: string[] = []): void {
  const before = sel.value;
  const hidden = new Set(state.effective.filter((e) => e.hidden).map((e) => e.id));
  const ids = [...new Set([...state.effective.map((e) => e.id), ...extra])].filter((id) => !hidden.has(id));
  sel.textContent = '';
  for (const id of ids) {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = `${id} (${runtimeState(id).text})`;
    sel.appendChild(o);
  }
  const ready = ids.filter(runtimeUsable);
  const pick = [before, state.defaultRuntime, ...coreRegistry.localRuntimeIds(state.effective)].find((id) => ready.includes(id));
  if (pick) { sel.value = pick; return; }
  const none = document.createElement('option');
  none.value = '';
  none.textContent = ready.length ? '— choose a runtime —' : '— nothing installed —';
  none.disabled = true;
  sel.appendChild(none);
  sel.value = '';
}


/**
 * @sps renderer.renderBulkTargets
 * @what Fill the target list of "Change runtimes" with the visible runtimes and those the tree's agents are saved on.
 * @params none
 * @sideEffects Mutates the DOM (#bulk-target).
 * @returns {void}
 */
function renderBulkTargets(): void {
  fillRuntimeSelect($('bulk-target') as HTMLSelectElement, (state.doc?.nodes ?? []).map((n) => n.runtime).filter((r) => r !== coreRegistry.DEFAULT_RUNTIME_TOKEN));
}


/**
 * @sps renderer.wireTree
 * @params none
 * @what Wire the tree header, its two menus, search, zoom, and the draggable border between tree and chat.
 * @sideEffects Registers DOM listeners.
 * @returns {void}
 */
function wireTree(): void {
  $('tree-title').addEventListener('click', () => openOverlay('trees'));
  $('tree-load').addEventListener('click', () => { void loadTreeFile(($('tree-file') as HTMLInputElement).value.trim()).then((ok) => { if (ok) setHeaderMenu(null); }); });
  $('tree-browse').addEventListener('click', () => { void browseTree(); });
  $('tree-save').addEventListener('click', () => { void saveTreeNow(); });
  $('tree-save-as').addEventListener('click', () => { void saveTreeNow(true); });
  $('tree-save-now').addEventListener('click', () => { void saveTreeNow(); });
  $('tree-add-child').addEventListener('click', () => addChildAgent());
  // Owner Q10a (2026-12-11): canvas-first header — Actions and File are
  // collapsible groups; Esc or a click outside closes them.
  $('quick-actions-toggle').addEventListener('click', () => setHeaderMenu($('quick-actions').classList.contains('hidden') ? 'quick' : null));
  $('tree-file-toggle').addEventListener('click', () => setHeaderMenu($('tree-row').classList.contains('hidden') ? 'file' : null));
  document.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Escape') setHeaderMenu(null); });
  document.addEventListener('mousedown', (e: MouseEvent) => {
    const tgt = e.target as Node | null;
    const inside = ['quick-actions', 'quick-actions-toggle', 'tree-row', 'tree-file-toggle'].some((id) => $(id).contains(tgt));
    if (tgt && !inside) setHeaderMenu(null);
  });
  $('qa-worktree').addEventListener('click', () => {
    if (!state.workspace) { needFolder('worktrees live in a git repository'); return; }
    setHeaderMenu(null);
    void createNodeWorktree();
  });
  $('tree-collapse-all').addEventListener('click', () => {
    for (const n of state.doc?.nodes ?? []) if (state.doc!.nodes.some((c) => c.parent === n.name)) state.collapsed.add(n.name);
    renderTree();
  });
  $('tree-expand-all').addEventListener('click', () => { state.collapsed.clear(); renderTree(); });
  $('tree-stop-all').addEventListener('click', stopAllSessions);
  // Pause all / resume all: close (or open) the dispatch gate for every node.
  $('tree-pause-all').addEventListener('click', () => {
    const names = (state.doc?.nodes ?? []).map((n) => n.name);
    const allPaused = names.length > 0 && names.every((n) => state.paused.has(n));
    for (const n of names) {
      if (allPaused) state.paused.delete(n);
      else state.paused.add(n);
      const st = state.statuses[n];
      if (st && ['idle', 'waiting', 'paused'].includes(st.status)) st.status = allPaused ? 'idle' : 'paused';
    }
    renderAll();
  });
  // Bulk runtime swap (D9 §4.1.1).
  $('bulk-swap-toggle').addEventListener('click', () => $('bulk-swap-row').classList.toggle('hidden'));
  $('bulk-match').addEventListener('change', () => $('bulk-value').classList.toggle('hidden', ($('bulk-match') as HTMLSelectElement).value === 'all'));
  $('bulk-apply').addEventListener('click', applyBulkSwap);
  $('tree-view-cards').addEventListener('click', () => setTreeView('cards'));
  $('tree-view-flow').addEventListener('click', () => setTreeView('flow'));
  const search = $('tree-search') as HTMLInputElement;
  search.addEventListener('input', () => { state.treeSearch = search.value; renderTree(); });
  search.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') { search.value = ''; state.treeSearch = ''; renderTree(); }
    const hit = e.key === 'Enter' ? (state.doc?.nodes ?? []).find((n) => nodeMatches(n, search.value)) : undefined;
    if (hit) selectNode(hit.name, true);
  });
  // Canvas navigation: zoom buttons, Ctrl+wheel, fit, center.
  $('tree-zoom-in').addEventListener('click', () => zoomByHand(0.1));
  $('tree-zoom-out').addEventListener('click', () => zoomByHand(-0.1));
  $('tree-zoom-fit').addEventListener('click', fitTreeZoom);
  $('tree-zoom-center').addEventListener('click', centerOnSelected);
  $('tree-canvas').addEventListener('wheel', (e: WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomByHand(e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  wireTreeSplit();
}


/**
 * @sps renderer.wireTreeSplit
 * @params none
 * @what Make the border between tree and chat draggable; a double-click resets it. The tree may shrink to its header row and
 *       grow until the chat keeps 160 pixels. UI state only, never written to a file.
 * @sideEffects Registers DOM listeners; mutates #tree-panel while dragging.
 * @returns {void}
 */
function wireTreeSplit(): void {
  const panel = $('tree-panel');
  let dragging = false;
  $('center-split').addEventListener('mousedown', (e: MouseEvent) => { dragging = true; e.preventDefault(); });
  window.addEventListener('mousemove', (e: MouseEvent) => {
    // The button can come up where the window does not see it, for example over a dialog.
    if (dragging && !(e.buttons & 1)) dragging = false;
    if (!dragging) return;
    const stage = $('center-stage').getBoundingClientRect();
    const least = $('tree-header').offsetHeight;
    const height = Math.min(Math.max(e.clientY - stage.top, least), Math.max(stage.height - 160, least));
    panel.classList.add('resized');
    panel.classList.toggle('is-low', height < least + 100);
    panel.style.height = height + 'px';
  });
  window.addEventListener('mouseup', () => { dragging = false; });
  $('center-split').addEventListener('dblclick', () => { panel.classList.remove('resized', 'is-low'); panel.style.height = ''; });
}
