/**
 * pipeline.ts — Relay-cycle pipeline orchestration (owner decision, 2026-12-08,
 * FOUNDATION.MD D13): a tree-order chain of engine nodes where every node
 * returns the universal contract (SUMMARY / DATA / STATE_CHANGES / STATUS),
 * every node receives distilled, budgeted context (instructions + cycle plan +
 * current state + earlier engines' summaries + deterministic capped retrieval),
 * and the orchestrator's synthesis validates, synthesizes, and versions the
 * pipeline state. Pure functions only — the loop driver (main process) wires
 * sessions to these primitives; nothing here spawns or sends.
 *
 * Budget rules: every cap is applied BEFORE anything is stored or relayed;
 * oversized output never bypasses storage limits; malformed output is stored
 * truncated with STATUS incomplete. The caps themselves are explicit,
 * user-adjustable settings (Settings → pipeline caps; the constants below are
 * the defaults). Retrieval is fully deterministic: identical inputs produce
 * identical results.
 */

/**
 * Hard character caps for the four contract sections. DATA carries the stage's
 * whole result (a chapter, an article) to the next one, so it is as generous
 * as the chat relay's reports (2026-12-24; it was 2000, which cut a chapter to
 * a fragment, the fault the owner reported for the chat relay on 2026-12-11).
 */
export const SECTION_CAPS = {
  SUMMARY: 1500,
  DATA: 12000,
  STATE_CHANGES: 1000,
  STATUS: 64,
} as const;

/**
 * Input-section caps for the relay package (context-limit discipline). The
 * whole package stays near 8k tokens, well inside a 32k context.
 */
export const RELAY_CAPS = {
  INSTRUCTIONS: 2000,
  PLAN: 4000,
  STATE: 4000,
  RELAY: 16000,
  RETRIEVAL: 1500,
  PACKAGE: 32000,
} as const;

/** Node contract status values (owner-locked: failure never aborts). */
export type NodeStatus = 'success' | 'failure' | 'incomplete';

/** The contract-section keys a user may change (STATUS stays fixed — it carries a word, not content). */
export const PIPELINE_SECTION_KEYS = ['SUMMARY', 'DATA', 'STATE_CHANGES'] as const;

/** Every relay-package key a user may change. */
export const PIPELINE_RELAY_KEYS = ['INSTRUCTIONS', 'PLAN', 'STATE', 'RELAY', 'RETRIEVAL', 'PACKAGE'] as const;

/** The configurable pipeline cap set: contract sections + relay-package inputs.
 *  Every cap is a user-adjustable setting (Settings → pipeline caps). */
export type PipelineCaps = {
  sections: Record<(typeof PIPELINE_SECTION_KEYS)[number], number>;
  relay: Record<(typeof PIPELINE_RELAY_KEYS)[number], number>;
};

/**
 * @sps pipeline.clampCap
 * @what Clamp one candidate pipeline cap into its allowed range (200..8000000
 *       characters — the ceiling fits the 'mega' preset at 128x the defaults
 *       for 2M-token context models); a non-number or non-finite value keeps
 *       the default.
 * @params {number} value - Candidate cap.
 * @params {number} def - Built-in default used when the candidate is invalid.
 * @sideEffects none
 * @returns {number} The clamped integer cap.
 */
export function clampCap(value: unknown, def: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return def;
  return Math.min(8000000, Math.max(200, Math.floor(value)));
}

/**
 * @sps pipeline.mergePipelineCaps
 * @what Resolve the effective pipeline caps: built-in defaults with the
 *       caller's overrides merged and clamped (unknown keys ignored).
 *       Deterministic; pure.
 * @params {{ sections?: Partial<Record<string, number>>; relay?: Partial<Record<string, number>> }} [over] - User overrides.
 * @sideEffects none
 * @returns {PipelineCaps} The resolved cap set.
 */
export function mergePipelineCaps(over?: { sections?: Partial<Record<string, number>>; relay?: Partial<Record<string, number>> } | null): PipelineCaps {
  const sections: PipelineCaps['sections'] = { SUMMARY: SECTION_CAPS.SUMMARY, DATA: SECTION_CAPS.DATA, STATE_CHANGES: SECTION_CAPS.STATE_CHANGES };
  const relay: PipelineCaps['relay'] = {
    INSTRUCTIONS: RELAY_CAPS.INSTRUCTIONS, PLAN: RELAY_CAPS.PLAN, STATE: RELAY_CAPS.STATE,
    RELAY: RELAY_CAPS.RELAY, RETRIEVAL: RELAY_CAPS.RETRIEVAL, PACKAGE: RELAY_CAPS.PACKAGE,
  };
  const s = over?.sections;
  if (s && typeof s === 'object') {
    for (const key of PIPELINE_SECTION_KEYS) {
      if (Object.prototype.hasOwnProperty.call(s, key)) sections[key] = clampCap((s as Record<string, unknown>)[key], sections[key]);
    }
  }
  const r = over?.relay;
  if (r && typeof r === 'object') {
    for (const key of PIPELINE_RELAY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(r, key)) relay[key] = clampCap((r as Record<string, unknown>)[key], relay[key]);
    }
  }
  return { sections, relay };
}

/** One engine's parsed, capped contract block for a cycle. */
export interface RelayBlock {
  node: string;
  summary: string;
  data: string;
  stateChanges: string;
  status: NodeStatus;
  /** True when any section exceeded its cap and was truncated at storage. */
  truncated: boolean;
  /** What the app saw the session do with its tools (describeWork); absent without tools. */
  work?: string;
}

/** One STATE_CHANGES proposal made by an engine in a cycle. */
export interface StateProposal {
  node: string;
  changes: string;
}

/** One verdict recorded against a proposal by the orchestrator's synthesis. */
export interface StateDecision {
  node: string;
  verdict: 'ACCEPT' | 'MODIFY' | 'REJECT';
  reason: string;
}

/** A versioned pipeline state entry in the audit log. */
export interface StateLogEntry {
  version: number;
  cycleId: string;
  accepted: string[];
  modified: string[];
  rejected: string[];
}

/** The pipeline state document: current text plus a bounded audit log. */
export interface PipelineState {
  version: number;
  cycleId: string;
  text: string;
  /** Bounded audit log (newest last, capped at STATE_LOG_MAX entries). */
  log: StateLogEntry[];
}

/** Maximum audit-log entries kept per run (storage discipline). */
export const STATE_LOG_MAX = 20;

/**
 * @sps pipeline.emptyPipelineState
 * @what Create the initial pipeline state (version 1, empty text and log).
 * @params none
 * @sideEffects none
 * @returns {PipelineState} The initial state document.
 */
export function emptyPipelineState(): PipelineState {
  return { version: 1, cycleId: 'c0', text: '', log: [] };
}

/**
 * @sps pipeline.truncateSection
 * @what Hard-truncate one section to its cap, keeping the head (deterministic).
 * @params {string} text - Raw section text.
 * @params {number} cap - Character cap.
 * @sideEffects none
 * @returns {{text: string, truncated: boolean}} Capped text and overflow flag.
 */
export function truncateSection(text: string, cap: number): { text: string; truncated: boolean } {
  const t = text ?? '';
  if (t.length <= cap) return { text: t, truncated: false };
  return { text: t.slice(0, cap), truncated: true };
}

/** Contract markers of an engine's report. */
const REPORT_MARKERS = ['SUMMARY', 'DATA', 'STATE_CHANGES', 'STATUS'];
/** Contract markers of a synthesis. */
const SYNTH_MARKERS = ['STATE', 'DECISIONS', 'OWNER'];
/** Text before the first marker shorter than this is small talk, not the result. */
const PREAMBLE_MIN = 200;

/**
 * @sps pipeline.markerOf
 * @what Recognise a contract marker at the start of a line: "SUMMARY: text",
 *       and the Markdown forms models like to write in capitals
 *       ("**SUMMARY:** text", "## SUMMARY", "SUMMARY" alone on its line).
 * @params {string} line - One output line.
 * @params {string[]} keys - Marker names to accept.
 * @sideEffects none
 * @returns {{key: string, rest: string} | null} The marker and the text after it, or null.
 */
export function markerOf(line: string, keys: string[]): { key: string; rest: string } | null {
  const plain = /^\s*([A-Za-z_]+)\s*:(.*)$/.exec(line);
  if (plain && keys.includes(plain[1].toUpperCase())) return { key: plain[1].toUpperCase(), rest: plain[2].trim() };
  const md = /^\s*(#{1,6}\s+)?([*_`]{0,3})([A-Z]+(?:[ _][A-Z]+)*)[*_`]{0,3}\s*(:?)\s*[*_`]{0,3}\s*(.*)$/.exec(line);
  if (!md) return null;
  const key = md[3].replace(' ', '_');
  // "## DATA flow" is a heading of the text itself: a marker has a colon or nothing after it.
  return keys.includes(key) && (md[4] || !md[5]) ? { key, rest: md[5].trim() } : null;
}

/**
 * @sps pipeline.synthMarker
 * @what Recognise a synthesis marker (STATE, DECISIONS, OWNER). OWNER counts only in capitals: "Owner: Kim" is ordinary text.
 * @params {string} line - One output line.
 * @sideEffects none
 * @returns {{key: string, rest: string} | null} The marker and the text after it, or null.
 */
function synthMarker(line: string): { key: string; rest: string } | null {
  const m = markerOf(line, SYNTH_MARKERS);
  return m && m.key === 'OWNER' && !line.includes('OWNER') ? null : m;
}

/**
 * @sps pipeline.isNone
 * @what Tell whether a report section says there is nothing ("none", "n/a", "-", or empty).
 * @params {string} text - The section text.
 * @sideEffects none
 * @returns {boolean} True when it holds no content.
 */
export function isNone(text: string): boolean {
  return /^\W*(?:none|no|nothing(?: needed)?|n\/a|not needed|no changes?)?\W*$/i.test(text ?? '');
}

/**
 * @sps pipeline.describeWork
 * @what Say in words what the app saw a tool-using session do, so later agents and the wrap-up can tell done work from claimed work.
 * @params {{access: 'read' | 'write', calls: number, failed: number, denied: number}} tools - Access level and tool-call counts.
 * @sideEffects none
 * @returns {string} The note, for example "3 tool calls, 1 failed".
 */
export function describeWork(tools: { access: 'read' | 'write'; calls: number; failed: number; denied: number }): string {
  if (!tools.calls) return tools.access === 'write' ? 'used no tools, so it changed nothing' : 'used no tools, so it read nothing';
  const bad = [tools.failed ? `${tools.failed} failed` : '', tools.denied ? `${tools.denied} refused` : ''].filter(Boolean);
  return [`${tools.calls} tool call${tools.calls === 1 ? '' : 's'}`, ...bad].join(', ') + (tools.access === 'read' ? ', read only' : '');
}

/**
 * @sps pipeline.captureCap
 * @what How many characters of a session's output to keep for parseContract: room for every section at its cap plus the text around them, so raised caps are not undone by the capture.
 * @params {PipelineCaps} caps - Resolved cap set.
 * @sideEffects none
 * @returns {number} The capture cap.
 */
export function captureCap(caps: PipelineCaps): number {
  return Math.max(20000, Math.ceil((caps.sections.SUMMARY + caps.sections.DATA + caps.sections.STATE_CHANGES) * 1.25));
}

/**
 * @sps pipeline.parseContract
 * @what Parse one engine session's stdout into the four-section contract,
 *       applying every cap BEFORE returning (owner-locked: caps before
 *       persistence). Output with no markers is stored truncated with
 *       STATUS incomplete — oversized raw output never bypasses the limits;
 *       what does not fit the summary continues in DATA. A result written
 *       before the first marker counts as DATA.
 * @params {string} node - Engine node name (attribution).
 * @params {string} text - Raw session stdout.
 * @params {PipelineCaps} [caps] - Resolved cap set (defaults to SECTION_CAPS).
 * @sideEffects none
 * @returns {RelayBlock} The capped, parsed block.
 */
export function parseContract(node: string, text: string, caps?: PipelineCaps): RelayBlock {
  const sec = caps?.sections ?? { SUMMARY: SECTION_CAPS.SUMMARY, DATA: SECTION_CAPS.DATA, STATE_CHANGES: SECTION_CAPS.STATE_CHANGES };
  const lines = (text ?? '').split(/\r?\n/);
  const sections: Record<string, string> = {};
  let current: string | null = null;
  let preamble = '';
  const buf: string[] = [];
  // @sps pipeline.parseContract.flush
  // @what Close the open section into the sections map (text before the first marker is the preamble).
  // @params none
  // @sideEffects Mutates sections, preamble, and buf.
  // @returns {void}
  const flush = (): void => {
    if (current !== null) sections[current] = buf.join('\n').trim();
    else preamble = buf.join('\n').trim();
    buf.length = 0;
  };
  for (const line of lines) {
    const m = markerOf(line, REPORT_MARKERS);
    if (m) {
      flush();
      current = m.key;
      if (m.rest) buf.push(m.rest);
    } else {
      buf.push(line);
    }
  }
  flush();
  if (Object.keys(sections).length && preamble.length >= PREAMBLE_MIN) {
    sections.DATA = sections.DATA ? `${preamble}\n${sections.DATA}` : preamble;
  }
  let truncated = false;
  // @sps pipeline.parseContract.cap
  // @what Cap one parsed section and record overflow.
  // @params {string} key - Section key (upper-case).
  // @params {number} capN - Character cap.
  // @sideEffects Mutates truncated.
  // @returns {string} The capped section text.
  const cap = (key: string, capN: number): string => {
    const r = truncateSection(sections[key] ?? '', capN);
    if (r.truncated) truncated = true;
    return r.text;
  };
  const summary = cap('SUMMARY', sec.SUMMARY);
  const data = cap('DATA', sec.DATA);
  const stateChanges = cap('STATE_CHANGES', sec.STATE_CHANGES);
  const statusRaw = cap('STATUS', SECTION_CAPS.STATUS).toLowerCase();
  let status: NodeStatus = 'incomplete';
  if (Object.keys(sections).length === 0) {
    // Malformed output: the raw text IS the truncated summary (owner-locked);
    // the rest goes to DATA, under its own cap, so a long result still travels.
    const whole = (text ?? '').trim();
    const r = truncateSection(whole, sec.SUMMARY);
    const rest = r.truncated ? truncateSection(whole.slice(sec.SUMMARY), sec.DATA).text : '';
    return { node, summary: r.text, data: rest, stateChanges: '', status: 'incomplete', truncated: r.truncated };
  }
  if (statusRaw.startsWith('success')) status = 'success';
  else if (statusRaw.startsWith('fail')) status = 'failure';
  return { node, summary, data, stateChanges, status, truncated };
}

/** Fixed stop-word list for deterministic retrieval scoring (documented set). */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'then',
  'than', 'when', 'what', 'will', 'have', 'has', 'was', 'were', 'you', 'its',
  'all', 'any', 'each', 'per', 'out', 'about', 'should', 'must', 'only', 'keep',
  'make', 'use', 'uses', 'using',
]);

/**
 * @sps pipeline.normalizeTokens
 * @what Deterministic tokenization for retrieval: lower-case, split on
 *       non-alphanumerics, drop tokens shorter than 3 chars and stop-words,
 *       preserve first-appearance order without duplicates.
 * @params {string} text - Raw text.
 * @sideEffects none
 * @returns {string[]} The unique token list.
 */
export function normalizeTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of (text ?? '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * @sps pipeline.scoreEntry
 * @what Score one prior summary against the query tokens: for each unique
 *       query token add its occurrence count in the entry, capped at 2 per
 *       token (deterministic; documented scoring rule).
 * @params {string[]} entryTokens - Normalized tokens of the prior summary.
 * @params {string[]} queryTokens - Unique normalized query tokens.
 * @sideEffects none
 * @returns {number} The relevance score.
 */
export function scoreEntry(entryTokens: string[], queryTokens: string[]): number {
  let score = 0;
  for (const qt of queryTokens) {
    let count = 0;
    for (const et of entryTokens) if (et === qt) count++;
    score += Math.min(count, 2);
  }
  return score;
}

/**
 * @sps pipeline.retrieveSlice
 * @what Build the limited memory-retrieval slice: score prior cycles'
 *       summaries against the query, order by score desc then pass asc then
 *       node asc (deterministic tie-breaking), and include entries while the
 *       cap allows. Identical inputs always produce identical output.
 * @params {Array<{pass: number, node: string, summary: string}>} prior - Prior
 *       cycles' engine summaries.
 * @params {string} query - Query text (engine name + instructions).
 * @params {number} cap - Maximum characters of the slice.
 * @sideEffects none
 * @returns {string} The retrieval slice (empty when nothing matches).
 */
export function retrieveSlice(prior: Array<{ pass: number; node: string; summary: string }>, query: string, cap: number): string {
  const queryTokens = normalizeTokens(query);
  if (!queryTokens.length || !prior.length) return '';
  // @sps pipeline.retrieveSlice.scored
  // @what Score and deterministically order one prior entry.
  // @params {{pass: number, node: string, summary: string}} entry - Prior entry.
  // @sideEffects none
  // @returns {{entry: {pass: number, node: string, summary: string}, score: number}} Scored entry.
  const scored = prior.map((entry) => ({
    entry,
    score: scoreEntry(normalizeTokens(entry.summary), queryTokens),
  }));
  scored.sort((a, b) => (b.score - a.score) || (a.entry.pass - b.entry.pass) || (a.entry.node < b.entry.node ? -1 : a.entry.node > b.entry.node ? 1 : 0));
  const parts: string[] = [];
  let used = 0;
  for (const s of scored) {
    if (s.score <= 0) break;
    const header = `— cycle ${s.entry.pass} · ${s.entry.node}: `;
    const room = cap - used;
    if (room <= header.length) break;
    const body = s.entry.summary.slice(0, Math.min(room - header.length, s.entry.summary.length));
    parts.push(header + body);
    used += header.length + body.length + 1;
  }
  return parts.join('\n');
}

/** One earlier engine's block for the relay list. */
export interface RelayItem {
  node: string;
  block: RelayBlock;
}

/** Where a session stands in its loop: what the owner asked for and which pass this is. */
export interface PassInfo {
  /** The owner's objective, in the owner's words. */
  objective: string;
  /** 1-based pass number and the owner's limit. */
  pass: number;
  maxPasses: number;
  /** What the owner said when continuing the loop ('' when nothing). */
  note?: string;
  /** Where the tree says its results go (its `# files:` line; '' when it has none). */
  files?: string;
  /** The session's own name and the agents of its level in running order. */
  team?: { me: string; order: string[] };
}

/** Inputs for the relay package composition. */
export interface RelayContext {
  instructions: string;
  plan: string;
  state: string;
  /** Earlier engines of the CURRENT cycle, in tree order. */
  prior: RelayItem[];
  retrieval: string;
  /** The objective and pass (absent: the package leaves them out). */
  about?: PassInfo;
}

/**
 * @sps pipeline.resultLine
 * @what Tell a session where the tree's results go. The owner looks for them there, so a plan or a report must not rename them.
 * @params {string} [files] - The tree's `# files:` line.
 * @sideEffects none
 * @returns {string} The sentences ('' without such a line).
 */
export function resultLine(files?: string): string {
  return files?.trim() ? `Where the results go: ${files.trim()}. The owner looks for exactly these folders and files: use these names, also when a plan or a report calls them something else.` : '';
}

/**
 * @sps pipeline.passLine
 * @what Tell a session which pass it is in, so a stage builds on what earlier passes made instead of starting again, where the results go, and which agents work before and after it, so that it does not do their part as well.
 * @params {PassInfo} about - The pass.
 * @sideEffects none
 * @returns {string} The sentences.
 */
function passLine(about: PassInfo): string {
  const pass = [about.pass <= 1
    ? `This is pass 1 of up to ${about.maxPasses}.`
    : `This is pass ${about.pass} of up to ${about.maxPasses}. Your step already ran in earlier passes: take what they produced (files, current state) and improve or extend it. Do not start again.`,
  resultLine(about.files)].filter(Boolean).join('\n');
  if (!about.team || about.team.order.length < 2) return pass;
  return `${pass}\nYou are ${about.team.me}. In every pass these agents work one after another: ${about.team.order.join(', ')}. Do your own part only: leave what the instructions or the plan give to a later agent, and the files it makes, to that agent.`;
}

/**
 * @sps pipeline.relayList
 * @what Lay out the earlier engines' reports within a budget. The newest one
 *       is what the next engine works on, so its SUMMARY and DATA come first;
 *       up to a quarter of the budget is held for the older engines'
 *       SUMMARY, and their DATA is added where it still fits. Listed in tree
 *       order, never longer than the budget.
 * @params {RelayItem[]} prior - Earlier engines, tree order.
 * @params {number} budget - Characters for all of them together.
 * @sideEffects none
 * @returns {string} The list ('' when nothing ran before).
 */
export function relayList(prior: RelayItem[], budget: number): string {
  const CUT = ' [cut: relay budget]';
  const OMITTED = 'DATA: [omitted: relay budget]';
  const parts: string[] = [];
  // @sps pipeline.relayList.short
  // @what The line that stands for a report without room.
  // @params {RelayItem} item - The report.
  // @sideEffects none
  // @returns {string} The line.
  const short = (item: RelayItem): string => `— ${item.node}: [omitted: relay budget]`;
  // The list ends with the newest report, so it must never run over: the
  // short line of every older report is set aside first.
  const older = prior.slice(0, -1);
  let left = budget - older.reduce((n, item) => n + short(item).length + 2, 0);
  const held = Math.min(Math.floor(budget / 4), older.reduce((n, item) => n + item.block.summary.length + (item.block.work ?? '').length + 16, 0));
  // @sps pipeline.relayList.fit
  // @what Cut text to a size, marking the cut.
  // @params {string} text - The text.
  // @params {number} size - Allowed characters.
  // @sideEffects none
  // @returns {string} The text, at most size characters ('' when only a scrap would fit).
  const fit = (text: string, size: number): string =>
    (text.length <= size ? text : size >= CUT.length + 60 ? text.slice(0, size - CUT.length) + CUT : '');
  for (let i = prior.length - 1; i >= 0; i--) {
    const { node, block } = prior[i];
    const newest = i === prior.length - 1;
    if (!newest) left += short(prior[i]).length + 2;
    const share = newest ? left : Math.floor(left / (i + 1));
    const head = `— ${node}${block.work ? ` (${block.work})` : ''}:\n`;
    const summary = fit(`SUMMARY: ${block.summary}`, share - head.length - 2);
    parts[i] = summary ? head + summary : short(prior[i]);
    left -= parts[i].length + 2;
    const data = newest && summary && block.data ? fit(`DATA: ${block.data}`, left - held - 1) : '';
    if (data) {
      parts[i] += '\n' + data;
      left -= data.length + 1;
    }
  }
  for (let i = prior.length - 2; i >= 0; i--) {
    const { data } = prior[i].block;
    const line = [`DATA: ${data}`, OMITTED].find((t) => data && t.length + 1 <= left);
    if (!line || parts[i] === short(prior[i])) continue;
    parts[i] += '\n' + line;
    left -= line.length + 1;
  }
  return parts.join('\n\n');
}

/**
 * @sps pipeline.composeRelayPackage
 * @what Build what one engine receives: the owner's objective and the pass,
 *       its instructions, the cycle plan, the current state, earlier engines'
 *       reports (relayList), the deterministic retrieval slice, and the output
 *       contract — every section capped BEFORE assembly and the whole package
 *       hard-capped (budget discipline; actionable, not history). When the
 *       package is full, the contract, the instructions, and the objective get
 *       room first, then the earlier reports, the plan, the state, and last
 *       the retrieval slice. Empty sections are left out. Caps come from the
 *       resolved cap set (Settings → text limits; defaults SECTION/RELAY_CAPS).
 * @params {RelayContext} ctx - The relay inputs.
 * @params {PipelineCaps} [caps] - Resolved cap set (defaults to the built-ins).
 * @sideEffects none
 * @returns {string} The composed package text.
 */
export function composeRelayPackage(ctx: RelayContext, caps?: PipelineCaps): string {
  const C = caps?.relay ?? RELAY_CAPS;
  const secCaps = caps?.sections ?? SECTION_CAPS;
  const NOTE = '[package truncated: budget]';
  let left = C.PACKAGE - NOTE.length;
  let cut = false;
  // @sps pipeline.composeRelayPackage.section
  // @what Frame one section, cut to its own cap and to what is left of the package.
  // @params {string} header - Section header line.
  // @params {string} body - Section body.
  // @params {number} cap - The section's own cap.
  // @sideEffects Mutates left and cut.
  // @returns {string} The framed section ('' when it is empty or has no room).
  const section = (header: string, body: string, cap: number): string => {
    const text = truncateSection((body ?? '').trim(), cap).text;
    const room = left - header.length - 5;
    if (!text) return '';
    if (room < Math.min(text.length, 80)) { cut = true; return ''; }
    if (text.length > room) cut = true;
    const framed = `[${header}]\n${text.slice(0, room)}\n`;
    left -= framed.length + 1;
    return framed;
  };
  const about = ctx.about;
  const contract = section('OUTPUT CONTRACT', [
    'Return exactly four sections, one marker per line:',
    `SUMMARY: concise output (max ${secCaps.SUMMARY} chars)`,
    `DATA: the complete result the next agents work from (max ${secCaps.DATA} chars)`,
    `STATE_CHANGES: what the project state should say from now on (max ${secCaps.STATE_CHANGES} chars), or none`,
    'STATUS: success | failure | incomplete',
    'Sections exceeding their cap are truncated at storage. Failure never aborts the cycle.',
    'Report only what you really did, read, or found. Never make up sources, quotes, figures, test results, or what a person said: name what is missing instead and use STATUS: incomplete.',
  ].join('\n'), C.PACKAGE);
  const instructions = section('INSTRUCTIONS', ctx.instructions, C.INSTRUCTIONS);
  const objective = section('OBJECTIVE', about?.objective ?? '', C.INSTRUCTIONS);
  const pass = section('PASS', about ? passLine(about) : '', C.INSTRUCTIONS);
  const note = section("OWNER'S NOTE FOR THIS PASS", about?.note ?? '', C.STATE * 2);
  const relay = section('RELAY — earlier engines this cycle', relayList(ctx.prior, C.RELAY), C.RELAY);
  const plan = section('CYCLE PLAN', ctx.plan, C.PLAN);
  const state = section('CURRENT STATE', ctx.state, C.STATE);
  const retrieval = section('MEMORY RETRIEVAL', ctx.retrieval, C.RETRIEVAL);
  return [objective, pass, note, instructions, plan, state, relay, retrieval, contract, cut ? NOTE : ''].filter(Boolean).join('\n');
}

/**
 * @sps pipeline.composeSynthPrompt
 * @what Build the orchestrator's synthesis prompt: the objective, its own role
 *       and the pass, the current state, cycle plan, every engine's
 *       four-section report with what the app saw it do (DATA shares the
 *       package budget), and the synthesis contract (STATE: plus one DECISIONS
 *       verdict line per proposal; proposals without a verdict are recorded
 *       REJECT by applySynthesis). Only when the owner allows pausing does it
 *       offer the OWNER line (ownerAsk).
 * @params {PipelineState} state - The current pipeline state.
 * @params {RelayItem[]} blocks - This cycle's engine blocks, tree order.
 * @params {string} plan - The cycle plan.
 * @params {string} [gates] - Owner Q8: validation-gate results / halt note for this cycle (section omitted when empty).
 * @params {PipelineCaps} [caps] - Resolved cap set (defaults to the built-ins).
 * @params {PassInfo & {role?: string, mayPause?: boolean}} [about] - Objective and pass, the orchestrator's own prompt, and whether it may ask to pause.
 * @sideEffects none
 * @returns {string} The composed synthesis prompt.
 */
export function composeSynthPrompt(state: PipelineState, blocks: RelayItem[], plan: string, gates?: string, caps?: PipelineCaps, about?: PassInfo & { role?: string; mayPause?: boolean }): string {
  const C = caps?.relay ?? RELAY_CAPS;
  const parts: string[] = [];
  if (about) {
    parts.push(`[OBJECTIVE]\n${truncateSection(about.objective, C.INSTRUCTIONS).text}`);
    if (about.note?.trim()) parts.push(`[OWNER'S NOTE FOR THIS PASS]\n${truncateSection(about.note, C.STATE * 2).text}`);
    if (about.role?.trim()) parts.push(`[YOUR ROLE]\n${truncateSection(about.role, C.INSTRUCTIONS).text}`);
    parts.push(`[PASS]\nThis is the wrap-up of pass ${about.pass} of up to ${about.maxPasses}: the agents below have finished and their reports are in.${about.files ? '\n' + resultLine(about.files) : ''}`);
  }
  parts.push(`[CURRENT STATE v${state.version}]\n${truncateSection(state.text, C.STATE).text}`);
  parts.push(`[CYCLE PLAN]\n${truncateSection(plan, C.PLAN).text}`);
  const share = Math.floor(C.PACKAGE / Math.max(1, blocks.length));
  const reportParts: string[] = [];
  for (const { node, block } of blocks) {
    const data = truncateSection(block.data, share);
    reportParts.push(`— ${node} (${block.status}${block.work ? '; ' + block.work : ''}):\nSUMMARY: ${block.summary}\nDATA: ${data.text}${data.truncated ? ' [cut: relay budget]' : ''}\nSTATE_CHANGES (proposal): ${block.stateChanges}`);
  }
  parts.push(`[ENGINE REPORTS]\n${reportParts.join('\n')}`);
  if (gates && gates.trim()) parts.push(`[VALIDATION GATES]\n${truncateSection(gates, C.RELAY).text}`);
  parts.push([
    'Validate, synthesize, and update the pipeline state. A report is a claim: trust the gate results, and the notes in brackets on what the app saw each agent do, over what a report says.',
    'First give your verdict on this pass in a few lines. Then return exactly:',
    `STATE: the updated pipeline state text (max ${C.STATE} chars): what exists now and where, what is decided, and what is still open, so the next pass can continue from it`,
    'DECISIONS: one line per proposal above:',
    'ACCEPT <node> :: <reason>',
    'MODIFY <node> :: <reason>',
    'REJECT <node> :: <reason>',
    'Every proposal must receive exactly one verdict line.',
    ...(about?.mayPause ? [
      'OWNER: add this line only when another pass would achieve nothing, because it needs something only the owner can give (answers, real results, a decision, a file) or because nothing is left to do. Say in one to three sentences what you need, or why the work is finished. The loop then pauses for the owner. In every other case leave this line out.',
    ] : []),
  ].join('\n'));
  return parts.join('\n\n');
}

/** Longest request to the owner that is kept and shown. */
export const OWNER_ASK_MAX = 1500;

/**
 * @sps pipeline.ownerAsk
 * @what Read the OWNER line of a synthesis: what the loop needs from the owner before another pass makes sense.
 * @params {string} synthText - The synthesis session's output.
 * @sideEffects none
 * @returns {string} The request ('' when there is none, or it says "none").
 */
export function ownerAsk(synthText: string): string {
  let ask: string[] = [];
  let on = false;
  for (const line of (synthText ?? '').split(/\r?\n/)) {
    const m = synthMarker(line);
    if (m) {
      on = m.key === 'OWNER';
      if (on) ask = m.rest ? [m.rest] : [];
    } else if (on) ask.push(line);
  }
  const text = ask.join('\n').trim();
  return isNone(text) ? '' : truncateSection(text, OWNER_ASK_MAX).text;
}

/**
 * @sps pipeline.applySynthesis
 * @what Apply the orchestrator's synthesis output: create the next state
 *       version (owner-locked versioning: new version + cycle id), record which
 *       proposals were accepted / modified / rejected (proposals without a
 *       verdict default to REJECT), and keep the audit log bounded.
 * @params {PipelineState} state - The current state.
 * @params {string} cycleId - The cycle identifier for the new version.
 * @params {string} synthText - The synthesis session's stdout.
 * @params {StateProposal[]} proposals - This cycle's engine proposals.
 * @params {PipelineCaps} [caps] - Resolved cap set (STATE cap for the new state text).
 * @sideEffects none (pure; returns a new state document)
 * @returns {PipelineState} The new versioned state.
 */
export function applySynthesis(state: PipelineState, cycleId: string, synthText: string, proposals: StateProposal[], caps?: PipelineCaps): PipelineState {
  const lines = (synthText ?? '').split(/\r?\n/);
  let stateText = '';
  let mode = '';
  const decisionLines: string[] = [];
  for (const line of lines) {
    const m = synthMarker(line);
    if (m) {
      mode = m.key;
      if (mode === 'STATE' && m.rest) stateText = m.rest;
      if (mode === 'DECISIONS' && m.rest) decisionLines.push(m.rest);
    } else if (mode === 'STATE') stateText = stateText ? stateText + '\n' + line : line;
    else if (mode === 'DECISIONS' && line.trim()) decisionLines.push(line.trim());
  }
  const cappedState = truncateSection(stateText.trim(), (caps?.relay ?? RELAY_CAPS).STATE);
  const decisions = new Map<string, StateDecision>();
  for (const dl of decisionLines) {
    // "ACCEPT Coder :: reason", also as a list item, in bold, or with a dash or colon as the separator.
    const m = /^[\s\-*•\d.)]*(ACCEPT|MODIFY|REJECT)[\s:*]+([A-Za-z_$][\w$-]*)[\s*]*(?:::|[—–:]|\s-\s)?\s*(.*)$/i.exec(dl);
    if (!m) continue;
    decisions.set(m[2], { node: m[2], verdict: m[1].toUpperCase() as StateDecision['verdict'], reason: m[3].trim() });
  }
  const entry: StateLogEntry = { version: state.version + 1, cycleId, accepted: [], modified: [], rejected: [] };
  for (const p of proposals) {
    const d = decisions.get(p.node) ?? { node: p.node, verdict: 'REJECT' as const, reason: 'no verdict given' };
    const line = `${p.node} — ${d.reason}`.slice(0, 200);
    if (d.verdict === 'ACCEPT') entry.accepted.push(line);
    else if (d.verdict === 'MODIFY') entry.modified.push(line);
    else entry.rejected.push(line);
  }
  return {
    version: state.version + 1,
    cycleId,
    text: cappedState.text || state.text,
    log: [...state.log, entry].slice(-STATE_LOG_MAX),
  };
}
