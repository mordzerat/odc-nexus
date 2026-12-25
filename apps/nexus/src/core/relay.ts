/**
 * relay.ts — Deterministic tree relay (owner decision, 2026-12-09: "the app
 * needs to do the delegation, not the agents"). A Send to a node that has
 * children runs one relay: the node's reply goes to each child in sibling
 * (file) order, every child receives its own node prompt, the parent's reply,
 * and the reports of the siblings that ran before it; children with children
 * relay further down the same way. When the subtree is done the app runs the
 * tree file's `# gate:` commands and sends one report back to the node. No
 * agent output ever decides routing — only the tree does. Pure functions;
 * the IPC layer owns sessions.
 *
 * Negotiation (owner 2026-12-09): a child with `negotiate=<Sibling>` drafts
 * and the sibling critiques, round by round, until the critic's reply ends
 * with `VERDICT: AGREE` (fixed marker — the app applies the rule) or the
 * owner-configurable round cap is reached. Later siblings run only after
 * agreement and receive the agreed final draft; without agreement the relay
 * stops and reports the last draft and critique.
 */
import { NexusNode } from './nexus-tree';

/** Section caps for relay prompts and the report back (context-limit discipline). */
export const RELAY_LIMITS = {
  /** The parent's reply forwarded to a child. */
  PARENT: 6000,
  /** One earlier report carried to a later sibling. */
  REPORT: 3000,
  /** The most recent sibling's report when it is the next child's working
   *  document (the chapter, plan, or analysis it must process) — larger than
   *  REPORT so a full deliverable reaches the node that edits or reviews it
   *  (owner bug report 2026-12-11: a chapter draft arrived truncated). */
  DOCUMENT: 24000,
  /** All earlier reports carried to one child, together. */
  PRIOR_TOTAL: 9000,
  /** The whole report sent back to the relay's root node. */
  REPORT_BACK: 16000,
  /** Gate output kept per gate in the report back. */
  GATE_TAIL: 1200,
  /** Deepest level the relay descends below its root (cycle/runaway guard). */
  MAX_DEPTH: 8,
  /** One draft or critique carried into a negotiation turn. */
  TURN: 8000,
  /** The whole negotiation transcript carried into one turn. */
  TRANSCRIPT: 16000,
};

/** The relay limit set (character caps and the depth bound). */
export type RelayLimits = typeof RELAY_LIMITS;

/** Every relay limit key (the settings UI and store iterate this list). */
export const RELAY_LIMIT_KEYS: Array<keyof RelayLimits> =
  Object.keys(RELAY_LIMITS) as Array<keyof RelayLimits>;

/**
 * @sps relay.relayLimitRange
 * @what The allowed [min, max] range for one relay limit: MAX_DEPTH is a
 *       small integer bound (1..64), every other limit is a character cap
 *       (200..8000000 — below that a prompt section is useless; the ceiling
 *       must fit the 'mega' preset at 128x the defaults for 2M-token context
 *       models, and the model's own context window remains the practical
 *       limit beyond this).
 * @params {keyof RelayLimits} key - The limit key.
 * @sideEffects none
 * @returns {[number, number]} The inclusive range.
 */
export function relayLimitRange(key: keyof RelayLimits): [number, number] {
  return key === 'MAX_DEPTH' ? [1, 64] : [200, 8000000];
}

/**
 * @sps relay.clampRelayLimit
 * @what Clamp one candidate relay limit into its allowed range; a non-number
 *       or non-finite value keeps the built-in default.
 * @params {keyof RelayLimits} key - The limit key.
 * @params {unknown} value - Candidate value (anything the caller hands in).
 * @sideEffects none
 * @returns {number} The clamped integer limit.
 */
export function clampRelayLimit(key: keyof RelayLimits, value: unknown): number {
  const def = RELAY_LIMITS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return def;
  const [lo, hi] = relayLimitRange(key);
  return Math.min(hi, Math.max(lo, Math.floor(value)));
}

/**
 * @sps relay.mergeRelayLimits
 * @what Resolve the effective relay limits: the built-in defaults with the
 *       caller's overrides merged and clamped (unknown keys ignored, bad
 *       values fall back to the default). Deterministic; pure.
 * @params {Partial<RelayLimits>} [over] - User overrides (e.g. from settings).
 * @sideEffects none
 * @returns {RelayLimits} The resolved limit set.
 */
export function mergeRelayLimits(over?: Partial<RelayLimits> | null): RelayLimits {
  const out: RelayLimits = { ...RELAY_LIMITS };
  if (!over || typeof over !== 'object') return out;
  for (const key of RELAY_LIMIT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(over, key)) out[key] = clampRelayLimit(key, (over as Record<string, unknown>)[key]);
  }
  return out;
}

/** Validation-gate commands that may run from a tree-file header (owner gate rule). */
export const GATE_ALLOWLIST: string[] = ['npm run verify', 'npm test', 'npm run smoke', 'node scripts/', 'node --test ', 'git '];

/** One finished child of a relay, in the order it ran. */
export interface RelayResult {
  /** Node name, or 'Drafter ⇄ Critic' for a negotiation. */
  node: string;
  /** The node that forwarded to it. */
  parent: string;
  kind: 'task' | 'review' | 'negotiate';
  outcome: 'ok' | 'failed' | 'timeout' | 'skipped' | 'stopped' | 'agreed' | 'no agreement';
  /** Capped report text (the child's reply; for an agreed negotiation, the final draft). */
  report: string;
}

/** One relay step at a level: a single child, or a negotiating pair. */
export type RelayStep =
  | { type: 'single'; node: NexusNode }
  | { type: 'negotiate'; drafter: NexusNode; critic: NexusNode };

/** One finished negotiation turn. */
export interface NegotiationTurn {
  round: number;
  speaker: string;
  side: 'drafter' | 'critic';
  text: string;
  /** Critic turns only. */
  verdict?: 'agree' | 'revise';
}

/** One gate's result for the report back. */
export interface GateResult {
  command: string;
  /** 'pass' | 'fail' | 'refused' (not allow-listed) | 'error' (could not start) | 'skipped' (the project has no such npm script or test file yet). */
  status: 'pass' | 'fail' | 'refused' | 'error' | 'skipped';
  /** Capped output tail. */
  tail: string;
}

/**
 * @sps relay.childrenOf
 * @what List a node's direct children in sibling (file) order — the relay's
 *       execution order.
 * @params {NexusNode[]} nodes - All tree nodes, file order.
 * @params {string} name - The parent node name.
 * @sideEffects none
 * @returns {NexusNode[]} The children, file order.
 */
export function childrenOf(nodes: NexusNode[], name: string): NexusNode[] {
  return (nodes ?? []).filter((n) => (n.parent ?? '') === name);
}

/**
 * @sps relay.planSteps
 * @what Turn a level's children (file order) into relay steps: a child with
 *       `negotiate=<Sibling>` and that sibling become one negotiation step at
 *       the position of whichever of the two comes first; every other child
 *       is a single step. A partner that is missing, is the node itself, or is
 *       already paired leaves the node as a single step (validation reports it).
 * @params {NexusNode[]} kids - One parent's children, file order.
 * @sideEffects none
 * @returns {RelayStep[]} The steps in execution order.
 */
export function planSteps(kids: NexusNode[]): RelayStep[] {
  const byName = new Map(kids.map((k) => [k.name, k] as const));
  const pairOf = new Map<string, { drafter: NexusNode; critic: NexusNode }>();
  for (const k of kids) {
    if (!k.negotiate || k.negotiate === k.name) continue;
    const critic = byName.get(k.negotiate);
    if (!critic || pairOf.has(k.name) || pairOf.has(critic.name)) continue;
    const pair = { drafter: k, critic };
    pairOf.set(k.name, pair);
    pairOf.set(critic.name, pair);
  }
  const steps: RelayStep[] = [];
  const done = new Set<string>();
  for (const k of kids) {
    if (done.has(k.name)) continue;
    const pair = pairOf.get(k.name);
    if (pair) {
      steps.push({ type: 'negotiate', drafter: pair.drafter, critic: pair.critic });
      done.add(pair.drafter.name);
      done.add(pair.critic.name);
    } else {
      steps.push({ type: 'single', node: k });
      done.add(k.name);
    }
  }
  return steps;
}

/**
 * @sps relay.parseVerdict
 * @what Read a critic's verdict by the fixed rule: the LAST line of the form
 *       `VERDICT: AGREE` or `VERDICT: REVISE` (case-insensitive, optional
 *       markdown emphasis) decides; no such line means 'revise'.
 * @params {string} text - The critic's reply.
 * @sideEffects none
 * @returns {'agree' | 'revise'} The verdict.
 */
export function parseVerdict(text: string): 'agree' | 'revise' {
  let verdict: 'agree' | 'revise' = 'revise';
  for (const line of (text ?? '').split('\n')) {
    const m = /^[\s>*_`#-]*VERDICT[\s*_`]*:[\s*_`]*(AGREE|REVISE)\b/i.exec(line);
    if (m) verdict = m[1].toUpperCase() === 'AGREE' ? 'agree' : 'revise';
  }
  return verdict;
}

/**
 * @sps relay.composeNegotiationPrompt
 * @what Build one negotiation turn: who the speaker is and who the partner
 *       is, the round number and cap, the speaker's node prompt, the parent's
 *       reply, earlier relay reports, the capped transcript so far (newest
 *       kept first), and the side's fixed instruction — the drafter always
 *       writes the COMPLETE draft; the critic must end with a VERDICT line.
 *       Both are told it is a text discussion: no file changes.
 * @params {{ self: NexusNode; peer: NexusNode; side: 'drafter' | 'critic'; parent: string; parentReply: string; prior: RelayResult[]; turns: NegotiationTurn[]; round: number; maxRounds: number }} ctx - Turn inputs.
 * @params {RelayLimits} [limits] - Resolved limit set (defaults to RELAY_LIMITS).
 * @sideEffects none
 * @returns {string} The full turn prompt.
 */
export function composeNegotiationPrompt(ctx: { self: NexusNode; peer: NexusNode; side: 'drafter' | 'critic'; parent: string; parentReply: string; prior: RelayResult[]; turns: NegotiationTurn[]; round: number; maxRounds: number }, limits?: RelayLimits): string {
  const L = limits ?? RELAY_LIMITS;
  const parts: string[] = [];
  parts.push(`You are '${ctx.self.name}'${ctx.self.role ? ` (role: ${ctx.self.role})` : ''} in a negotiation with '${ctx.peer.name}' ` +
    `(round ${ctx.round} of at most ${ctx.maxRounds}). '${ctx.parent}' asked for the work below. The app runs the rounds and routes every message; ` +
    'this is a text discussion — do not modify any files.');
  const role = (ctx.self.prompt ?? '').trim();
  if (role) parts.push(`[YOUR ROLE]\n${role}`);
  parts.push(`[FROM ${ctx.parent}]\n${capTail(ctx.parentReply, L.PARENT) || '(no reply text)'}`);
  if (ctx.prior.length) {
    parts.push(`[EARLIER IN THIS RELAY]\n${ctx.prior.map((r) => `— ${r.node} (${r.kind}, ${r.outcome}):\n${capTail(r.report, L.REPORT) || '(no report)'}`).join('\n\n')}`);
  }
  if (ctx.turns.length) {
    let budget = L.TRANSCRIPT;
    const lines: string[] = [];
    for (let i = ctx.turns.length - 1; i >= 0; i--) {
      const tr = ctx.turns[i];
      const head = `— round ${tr.round} · ${tr.speaker} (${tr.side === 'drafter' ? 'draft' : 'critique'}${tr.verdict ? ', verdict ' + tr.verdict.toUpperCase() : ''}):`;
      const body = `${head}\n${capTail(tr.text, L.TURN) || '(empty)'}`;
      if (body.length > budget) { lines.unshift(`${head} [omitted: transcript budget]`); continue; }
      lines.unshift(body);
      budget -= body.length;
    }
    parts.push(`[NEGOTIATION SO FAR]\n${lines.join('\n\n')}`);
  }
  if (ctx.side === 'drafter') {
    parts.push(ctx.turns.length
      ? `[YOUR TURN] Revise your draft to resolve ${ctx.peer.name}'s latest critique. Output the COMPLETE revised draft — it replaces the previous one, and once ${ctx.peer.name} agrees it is handed on as the final draft. You may briefly note which objections you accepted or rejected and why, before the draft.`
      : `[YOUR TURN] Write your COMPLETE first draft. ${ctx.peer.name} will critique it; once ${ctx.peer.name} agrees, it is handed on as the final draft.`);
  } else {
    parts.push(`[YOUR TURN] Critique ${ctx.peer.name}'s latest draft against your role. If it is acceptable as the final draft, end your reply with the line\nVERDICT: AGREE\n` +
      'Otherwise list the specific changes required and end your reply with the line\nVERDICT: REVISE\n' +
      `The app reads only the last VERDICT line; a reply without one counts as REVISE.` +
      (ctx.round >= ctx.maxRounds ? ' This is the LAST round: without AGREE the relay stops and nothing downstream runs.' : ''));
  }
  return parts.join('\n\n');
}

/**
 * @sps relay.negotiationReport
 * @what Summarise a finished negotiation for the relay record: the agreed
 *       final draft, or (no agreement / failure / stop) the last draft and the
 *       last critique so the parent and owner can decide.
 * @params {{ outcome: RelayResult['outcome']; rounds: number; turns: NegotiationTurn[] }} n - Negotiation outcome.
 * @params {RelayLimits} [limits] - Resolved limit set (defaults to RELAY_LIMITS).
 * @sideEffects none
 * @returns {string} The report text.
 */
export function negotiationReport(n: { outcome: RelayResult['outcome']; rounds: number; turns: NegotiationTurn[] }, limits?: RelayLimits): string {
  const L = limits ?? RELAY_LIMITS;
  const lastDraft = [...n.turns].reverse().find((x) => x.side === 'drafter');
  const lastCritique = [...n.turns].reverse().find((x) => x.side === 'critic');
  if (n.outcome === 'agreed') return lastDraft ? lastDraft.text : '';
  const parts = [`NO AGREED DRAFT (${n.outcome}) after ${n.rounds} round(s).`];
  parts.push(`Last draft${lastDraft ? ` (${lastDraft.speaker}, round ${lastDraft.round})` : ''}:\n${lastDraft ? capTail(lastDraft.text, L.REPORT) : '(none)'}`);
  parts.push(`Last critique${lastCritique ? ` (${lastCritique.speaker}, round ${lastCritique.round})` : ''}:\n${lastCritique ? capTail(lastCritique.text, L.REPORT) : '(none)'}`);
  return parts.join('\n\n');
}

/**
 * @sps relay.relayKind
 * @what Map a node's role to its delegation kind: role `reviewer` runs as a
 *       read-only review, every other role as a task (same rule as loops).
 * @params {NexusNode} node - The child node.
 * @sideEffects none
 * @returns {'task' | 'review'} The delegation kind.
 */
export function relayKind(node: NexusNode): 'task' | 'review' {
  return (node.role ?? '').trim().toLowerCase() === 'reviewer' ? 'review' : 'task';
}

/**
 * @sps relay.capTail
 * @what Keep the last `cap` characters of a text (a reply's conclusion sits at
 *       its end), marking the cut so a reader knows the head was dropped.
 * @params {string} text - The raw text.
 * @params {number} cap - Character cap.
 * @sideEffects none
 * @returns {string} The capped text.
 */
export function capTail(text: string, cap: number): string {
  const t = (text ?? '').trim();
  if (t.length <= cap) return t;
  return '[…earlier output truncated]\n' + t.slice(t.length - cap);
}

/**
 * @sps relay.capDoc
 * @what Cap a working document (a draft, plan, or analysis a later node must
 *       process) to `cap` characters, keeping the HEAD and marking the cut —
 *       unlike capTail, a document opens at its head, so the tail-keeping rule
 *       would drop the beginning the reader needs first.
 * @params {string} text - The raw document text.
 * @params {number} cap - Character cap.
 * @sideEffects none
 * @returns {string} The capped document (head kept, cut marked when trimmed).
 */
export function capDoc(text: string, cap: number): string {
  const t = (text ?? '').trim();
  if (t.length <= cap) return t;
  return t.slice(0, cap) + `\n[…document truncated at ${cap} chars…]`;
}

/**
 * @sps relay.cleanReply
 * @what Turn a session's raw stdout into the reply text that is relayed: the
 *       app's own `[nexus] …` banner/status lines are removed, the rest is
 *       trimmed.
 * @params {string} raw - Raw stdout captured for one turn or one-shot session.
 * @sideEffects none
 * @returns {string} The reply text ('' when nothing but banners remained).
 */
export function cleanReply(raw: string): string {
  return (raw ?? '')
    .split('\n')
    .filter((line) => !/^\s*\[nexus\]/.test(line))
    .join('\n')
    .trim();
}

/**
 * @sps relay.composeChildPrompt
 * @what Build the message one child receives: its own node prompt as its
 *       role, the parent's reply as the instruction, the latest agreed
 *       negotiation draft (if any) as a dedicated section to process, the
 *       most recent sibling's report as a dedicated WORKING DOCUMENT section
 *       (DOCUMENT cap, head kept — the deliverable this node must process in
 *       full), and the older siblings' capped reports around it.
 * @params {{ child: NexusNode; parent: string; parentReply: string; prior: RelayResult[] }} ctx - Relay inputs.
 * @params {RelayLimits} [limits] - Resolved limit set (defaults to RELAY_LIMITS).
 * @sideEffects none
 * @returns {string} The prompt text (delegation guardrails are added by the caller).
 */
export function composeChildPrompt(ctx: { child: NexusNode; parent: string; parentReply: string; prior: RelayResult[] }, limits?: RelayLimits): string {
  const L = limits ?? RELAY_LIMITS;
  const parts: string[] = [];
  const role = (ctx.child.prompt ?? '').trim();
  parts.push(`You are '${ctx.child.name}'${ctx.child.role ? ` (role: ${ctx.child.role})` : ''} in an agent tree. ` +
    `Your parent is '${ctx.parent}'. The app routes messages along the tree; you do not delegate yourself.`);
  if (role) parts.push(`[YOUR ROLE]\n${role}`);
  parts.push(`[FROM ${ctx.parent}]\n${capTail(ctx.parentReply, L.PARENT) || '(no reply text)'}`);
  // An agreed negotiation earlier in this relay is THE input to process.
  const agreed = [...ctx.prior].reverse().find((r) => r.kind === 'negotiate' && r.outcome === 'agreed');
  if (agreed) {
    // An agreed draft is a document too: DOCUMENT cap, head kept.
    parts.push(`[AGREED FINAL DRAFT — ${agreed.node}]\nThis draft was agreed in negotiation; process it as your input.\n${capDoc(agreed.report, L.DOCUMENT) || '(empty draft)'}`);
  }
  const others = ctx.prior.filter((r) => r !== agreed);
  if (others.length) {
    // The most recent sibling's report is this child's working document — the
    // chapter, plan, or analysis it must process in full (owner bug report
    // 2026-12-11: a story chapter reached the next node as a 3000-char tail
    // fragment). It gets the DOCUMENT cap with the head kept; older reports
    // stay at the REPORT cap within the PRIOR_TOTAL budget.
    const latest = others[others.length - 1];
    parts.push(`[WORKING DOCUMENT — from ${latest.node} (${latest.outcome})]\n` +
      `Process this document as your primary input.\n${capDoc(latest.report, L.DOCUMENT) || '(no report)'}`);
    const older = others.slice(0, -1);
    if (older.length) {
      let budget = L.PRIOR_TOTAL;
      const lines: string[] = [];
      // Most recent reports matter most to the next sibling: fill from the end.
      for (let i = older.length - 1; i >= 0; i--) {
        const r = older[i];
        const body = `— ${r.node} (${r.kind}, ${r.outcome}):\n${capTail(r.report, L.REPORT) || '(no report)'}`;
        if (body.length > budget) { lines.unshift(`— ${r.node}: [omitted: relay budget]`); continue; }
        lines.unshift(body);
        budget -= body.length;
      }
      parts.push(`[EARLIER IN THIS RELAY]\n${lines.join('\n\n')}`);
    }
  }
  return parts.join('\n\n');
}

/**
 * @sps relay.composeReportBack
 * @what Build the single message the app sends back to the relay's root node:
 *       every child's outcome and capped report in run order, then the gate
 *       results (or a note that none ran), capped as a whole.
 * @params {{ root: string; results: RelayResult[]; gates: GateResult[]; gatesNote?: string; stopped: boolean; halt?: string }} ctx - Relay
 *       outcome; halt states why the walk ended early (e.g. no agreement).
 * @params {RelayLimits} [limits] - Resolved limit set (defaults to RELAY_LIMITS).
 * @sideEffects none
 * @returns {string} The report-back text.
 */
export function composeReportBack(ctx: { root: string; results: RelayResult[]; gates: GateResult[]; gatesNote?: string; stopped: boolean; halt?: string }, limits?: RelayLimits): string {
  const L = limits ?? RELAY_LIMITS;
  const parts: string[] = [];
  parts.push(`[RELAY REPORT for ${ctx.root}] Your sub-agents ran in tree order` +
    (ctx.stopped ? ' — the relay was STOPPED by the owner before it finished.' : '.'));
  if (ctx.halt) parts.push(`[RELAY HALTED] ${ctx.halt}`);
  for (const r of ctx.results) {
    parts.push(`— ${r.node} (${r.kind}, from ${r.parent}) · ${r.outcome}\n${capTail(r.report, L.REPORT) || '(no report)'}`);
  }
  if (!ctx.results.length) parts.push('(no sub-agent ran)');
  if (ctx.gates.length) {
    const ran = ctx.gates.filter((g) => g.status !== 'skipped');
    parts.push(`[VALIDATION GATES] ${!ran.length ? 'NONE RAN' : ran.every((g) => g.status === 'pass') ? 'ALL PASS' : 'NOT ALL PASS'}`);
    for (const g of ctx.gates) {
      parts.push(`— ${g.command} → ${g.status.toUpperCase()}` + (g.tail ? `\n${capTail(g.tail, L.GATE_TAIL)}` : ''));
    }
  } else {
    parts.push(`[VALIDATION GATES] ${ctx.gatesNote ?? 'none ran'}`);
  }
  parts.push('Assess the results against your role. The owner decides whether to commit.');
  const text = parts.join('\n\n');
  if (text.length <= L.REPORT_BACK) return text;
  return text.slice(0, L.REPORT_BACK) + '\n[report truncated: budget]';
}

/**
 * @sps relay.gateAllowed
 * @what Tell whether a gate command is on the allow-list (prefix match against
 *       GATE_ALLOWLIST); shell chaining/redirection characters are refused
 *       outright so an allow-listed prefix cannot smuggle another command.
 * @params {string} cmd - The gate command text.
 * @sideEffects none
 * @returns {boolean} True when the command may run as a validation gate.
 */
export function gateAllowed(cmd: string): boolean {
  const t = (cmd ?? '').trim();
  if (!t) return false;
  if (/[;&|`$()<>]/.test(t)) return false;
  return GATE_ALLOWLIST.some((prefix) => t.startsWith(prefix));
}

/**
 * @sps relay.gateNeeds
 * @what Name what a gate command needs to run, so that a gate is skipped, not failed, while the project does not have it yet: an npm script, or the file that node runs.
 * @params {string} cmd - The gate command text.
 * @sideEffects none
 * @returns {{script?: string, file?: string}} The npm script or the workspace-relative file ({} when neither applies, or for a file pattern).
 */
export function gateNeeds(cmd: string): { script?: string; file?: string } {
  const [exe, first, second, ...rest] = (cmd ?? '').trim().split(/\s+/);
  if (exe === 'npm') return first === 'test' ? { script: 'test' } : first === 'run' && second ? { script: second } : {};
  if (exe !== 'node') return {};
  const file = [first, second, ...rest].find((p) => p && !p.startsWith('-'));
  return file && !/[*?[{]/.test(file) ? { file } : {};
}

/**
 * @sps relay.headerGates
 * @what Extract gate commands from a tree file's comment lines of the form
 *       `# gate: <command>`, in file order.
 * @params {string} fileText - The raw tree file text.
 * @sideEffects none
 * @returns {string[]} The gate commands.
 */
export function headerGates(fileText: string): string[] {
  const gates: string[] = [];
  for (const line of (fileText ?? '').split('\n')) {
    const m = /^#\s*gate:\s*(.+)$/.exec(line.trim());
    if (m && m[1].trim()) gates.push(m[1].trim());
  }
  return gates;
}
