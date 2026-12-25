/**
 * relay-engine.ts — The one orchestration engine (owner Q8, 2026-12-11,
 * FOUNDATION D15): one relay ROUND walks a node's subtree in tree (file)
 * order — single children and negotiate= pairs, paused nodes skipped, stop
 * and halt honoured, depth bounded — and returns the ordered results. Both
 * drivers use it:
 *   - chat Send (ipc relaySend): one round after the node's own turn, then the
 *     header gates and one report back to the node;
 *   - Run loop (ipc loop passes): one round per pass after the plan session,
 *     with D13 relay packages and contract parsing, then gates and synthesis.
 * The engine is pure orchestration: sessions, gates, and persistence are the
 * caller's, injected as hooks, so the walk itself is unit-testable without
 * spawning anything.
 */
import { NexusNode } from './nexus-tree';
import { RelayLimits, RelayResult, NegotiationTurn, childrenOf, planSteps, relayKind,
  mergeRelayLimits, composeChildPrompt, composeNegotiationPrompt, negotiationReport, parseVerdict, cleanReply,
} from './relay';

/** One hop's outcome as the caller's session layer reports it. */
export interface HopResult {
  code: number | null;
  out: string;
  timedOut: boolean;
  /** Set when the session could not start (refused spawn, missing runtime). */
  error?: string;
}

/** What the engine asks the caller to run for one hop. */
export interface HopRequest {
  /** Forwarding node (the parent, or the pair's parent for negotiation turns). */
  from: string;
  node: NexusNode;
  prompt: string;
  kind: 'task' | 'review';
  /** Short ledger note. */
  note: string;
  /** Negotiation turns: the prompt is complete as-is (no extra framing). */
  raw?: boolean;
  /** Renderer label (negotiation round/side). */
  label?: string;
  /** True for negotiation draft/critique turns. */
  negotiation?: boolean;
}

/**
 * Structured form of one status line, so the chat can render the round as a
 * readable timeline (owner 2026-12-11: plain relay/negotiation lines were hard
 * to read). The text line is always sent too; the note only shapes display.
 *   hop       — a child session starts (outcome absent = running)
 *   result    — that hop ended (updates the hop's row)
 *   skip      — a paused child was skipped
 *   neg-start — a negotiate= pair begins (pair, maxRounds)
 *   neg-turn  — one draft/critique turn ended (round, side, verdict, excerpt)
 *   neg-end   — the pair ended (outcome, round = rounds used)
 *   halt      — later siblings will not run (detail)
 *   depth     — depth cap reached (detail)
 *   gate      — a validation gate (detail = command; outcome absent = running)
 *   info      — anything else (detail)
 *   work      — a session that uses tools (session, node, runtime, access; outcome absent = running)
 *   tool      — one tool call of that session (session, callId, tool, detail; outcome absent = running);
 *               without a 'work' note before it, it belongs to a chat
 */
export interface RelayNote {
  kind: 'hop' | 'result' | 'skip' | 'neg-start' | 'neg-turn' | 'neg-end' | 'halt' | 'depth' | 'gate' | 'info' | 'work' | 'tool';
  node?: string;
  from?: string;
  task?: 'task' | 'review';
  outcome?: string;
  depth?: number;
  pair?: string;
  round?: number;
  maxRounds?: number;
  side?: 'draft' | 'critique';
  verdict?: string;
  excerpt?: string;
  detail?: string;
  session?: number;
  runtime?: string;
  access?: 'read' | 'write';
  tool?: string;
  callId?: string;
}

/** Longest negotiation-turn excerpt carried in a note (characters). */
export const NOTE_EXCERPT = 600;

/** Caller-supplied behaviour for one round. */
export interface EngineHooks {
  /** Run one session and resolve when it ends. */
  runHop(req: HopRequest): Promise<HopResult>;
  /** Post one status line (the root chat or the loop log), with its structured form. */
  say(text: string, note?: RelayNote): void;
  /** True once the round must stop (owner Stop). */
  stopped(): boolean;
  /** Build a single child's prompt (default: relay composeChildPrompt). */
  composeChild?(ctx: { child: NexusNode; parent: string; parentReply: string; prior: RelayResult[] }): string;
  /** Turn a finished child's raw stdout into its relayed report (default: cleanReply). */
  toReport?(node: NexusNode, out: string): string;
}

/** Fixed inputs of one round. */
export interface RoundOptions {
  /** All tree nodes, file order. */
  nodes: NexusNode[];
  /** Node names whose dispatch gate is closed. */
  paused: string[];
  /** Negotiation round cap (owner setting). */
  maxNegotiationRounds: number;
  /** Deepest level below the root (default RELAY_LIMITS.MAX_DEPTH). */
  maxDepth?: number;
  /** User-configured relay limits (Settings → relay limits); merged over the
   *  built-in defaults and used for every cap in the round. */
  limits?: Partial<RelayLimits>;
}

/** A finished round. */
export interface RoundOutcome {
  results: RelayResult[];
  /** Why the walk ended early (no agreement, paused pair), if it did. */
  halt?: string;
  stopped: boolean;
}

/**
 * @sps relayEngine.runRound
 * @what Run one relay round below `root`: each level's steps in tree order
 *       (planSteps) — a single child gets its prompt (hooks.composeChild) and,
 *       when it succeeds and has children, relays its report further down; a
 *       negotiate= pair runs draft/critique turns until the critic's last
 *       VERDICT line is AGREE or the round cap is hit. Paused singles are
 *       skipped and the next step runs; a paused pair member, a negotiation
 *       without agreement, or a failed turn halts the walk (later steps do not
 *       run); a stop ends it; depth is bounded.
 * @params {string} root - The node whose reply starts the round.
 * @params {string} rootReply - That node's reply (the plan, for loops).
 * @params {EngineHooks} hooks - Session runner, reporter, stop flag, prompt/report shaping.
 * @params {RoundOptions} opts - Tree snapshot, paused nodes, caps.
 * @sideEffects Calls hooks (which spawn sessions and post status lines).
 * @returns {Promise<RoundOutcome>} Results in the order they finished, plus halt/stop.
 */
export async function runRound(root: string, rootReply: string, hooks: EngineHooks, opts: RoundOptions): Promise<RoundOutcome> {
  const results: RelayResult[] = [];
  const state: { halt?: string } = {};
  // User-configurable caps (Settings): merged over the built-in defaults once
  // per round so every hop in this round uses the same resolved limit set.
  const L = mergeRelayLimits(opts.limits);
  const maxDepth = opts.maxDepth ?? L.MAX_DEPTH;
  const compose = hooks.composeChild ?? ((c: Parameters<typeof composeChildPrompt>[0]) => composeChildPrompt(c, L));
  // @sps relayEngine.runRound.report
  // @what Shape a finished child's raw output into its relayed report.
  // @params {NexusNode} node - The child.
  // @params {string} out - Raw stdout.
  // @sideEffects none
  // @returns {string} The report text.
  const report = (node: NexusNode, out: string): string => (hooks.toReport ? hooks.toReport(node, out) : cleanReply(out));

  // @sps relayEngine.runRound.negotiate
  // @what Run one negotiate= pair and append its single result; sets the halt
  //       reason when it ends without agreement (stop excepted).
  // @params {string} parent - The pair's parent.
  // @params {string} parentReply - The parent's reply.
  // @params {NexusNode} drafter - The node with negotiate=.
  // @params {NexusNode} critic - Its partner.
  // @params {RelayResult[]} prior - Earlier results at this level.
  // @params {number} depth - Depth of the pair below the root (for display).
  // @sideEffects Calls hooks; mutates results and state.
  // @returns {Promise<void>} Resolves when the negotiation ended.
  const negotiate = async (parent: string, parentReply: string, drafter: NexusNode, critic: NexusNode, prior: RelayResult[], depth: number): Promise<void> => {
    const maxRounds = Math.max(1, opts.maxNegotiationRounds);
    const pairName = `${drafter.name} ⇄ ${critic.name}`;
    const turns: NegotiationTurn[] = [];
    let outcome: RelayResult['outcome'] = 'no agreement';
    let rounds = 0;
    hooks.say(`[relay] ${parent} → negotiation ${pairName} (max ${maxRounds} round(s); ends when ${critic.name} replies VERDICT: AGREE)`,
      { kind: 'neg-start', from: parent, pair: pairName, node: critic.name, maxRounds, depth });
    for (let round = 1; round <= maxRounds; round++) {
      rounds = round;
      for (const side of ['drafter', 'critic'] as const) {
        if (hooks.stopped()) { outcome = 'stopped'; break; }
        const self = side === 'drafter' ? drafter : critic;
        const peer = side === 'drafter' ? critic : drafter;
        const prompt = composeNegotiationPrompt({ self, peer, side, parent, parentReply, prior, turns, round, maxRounds }, L);
        const label = `round ${round}/${maxRounds} · ${side === 'drafter' ? 'draft' : 'critique'}`;
        const r = await hooks.runHop({ from: parent, node: self, prompt, kind: side === 'drafter' ? 'task' : 'review', note: `negotiation ${pairName} ${label}`, raw: true, label, negotiation: true });
        if (hooks.stopped()) { outcome = 'stopped'; break; }
        const text = r.error ? '' : cleanReply(r.out);
        if (r.error || r.timedOut || r.code !== 0 || !text) {
          outcome = r.timedOut ? 'timeout' : 'failed';
          hooks.say(`[relay] ${self.name} ${label} → ${r.error ? 'not started: ' + r.error : (r.timedOut ? 'timeout' : 'failed or empty')}`,
            { kind: 'neg-turn', node: self.name, pair: pairName, round, maxRounds, side: side === 'drafter' ? 'draft' : 'critique', outcome, detail: r.error ? 'not started: ' + r.error : (r.timedOut ? 'timed out' : 'failed or empty'), depth });
          break;
        }
        const turn: NegotiationTurn = { round, speaker: self.name, side, text };
        if (side === 'critic') turn.verdict = parseVerdict(text);
        turns.push(turn);
        hooks.say(`[relay] ${self.name} ${label}` + (turn.verdict ? ` → VERDICT ${turn.verdict.toUpperCase()}` : ' → done'),
          { kind: 'neg-turn', node: self.name, pair: pairName, round, maxRounds, side: side === 'drafter' ? 'draft' : 'critique', outcome: 'ok', verdict: turn.verdict, excerpt: text.slice(0, NOTE_EXCERPT), depth });
        if (turn.verdict === 'agree') outcome = 'agreed';
      }
      if (outcome !== 'no agreement') break;
    }
    results.push({ node: pairName, parent, kind: 'negotiate', outcome, report: negotiationReport({ outcome, rounds, turns }, L) });
    if (outcome === 'agreed') {
      hooks.say(`[relay] ${pairName} → AGREED after ${rounds} round(s); the final draft goes to the next sibling`,
        { kind: 'neg-end', pair: pairName, outcome: 'agreed', round: rounds, maxRounds, depth });
    } else if (outcome !== 'stopped') {
      state.halt = `${pairName} ended without agreement (${outcome}, ${rounds} round(s)) — later siblings did not run`;
      hooks.say(`[relay] ${pairName} → ${outcome.toUpperCase()} after ${rounds} round(s)`, { kind: 'neg-end', pair: pairName, outcome, round: rounds, maxRounds, depth });
      hooks.say(`[relay] ${state.halt}`, { kind: 'halt', detail: state.halt, depth });
    }
  };

  // @sps relayEngine.runRound.down
  // @what Relay a parent's reply to its children in tree order, recursing
  //       into successful children that have children (depth-bounded).
  // @params {string} parent - The parent node.
  // @params {string} parentReply - The parent's reply/report.
  // @params {number} depth - Depth below the root (root's children = 1).
  // @sideEffects Calls hooks; mutates results and state.
  // @returns {Promise<void>} Resolves when the subtree finished, stopped, or halted.
  const down = async (parent: string, parentReply: string, depth: number): Promise<void> => {
    if (depth > maxDepth) { hooks.say(`[relay] depth limit (${maxDepth}) reached below ${parent} — not descending further`, { kind: 'depth', from: parent, detail: `depth limit (${maxDepth}) reached below ${parent} — not descending further`, depth }); return; }
    const steps = planSteps(childrenOf(opts.nodes, parent));
    const startIdx = results.length;
    for (const step of steps) {
      if (hooks.stopped() || state.halt) return;
      const prior = results.slice(startIdx);
      if (step.type === 'negotiate') {
        const p = [step.drafter.name, step.critic.name].find((n) => opts.paused.includes(n));
        if (p) {
          results.push({ node: `${step.drafter.name} ⇄ ${step.critic.name}`, parent, kind: 'negotiate', outcome: 'skipped', report: `skipped: ${p} is paused` });
          state.halt = `negotiation ${step.drafter.name} ⇄ ${step.critic.name} skipped (${p} is paused) — later siblings did not run`;
          hooks.say(`[relay] ${state.halt}`, { kind: 'halt', detail: state.halt, depth });
          return;
        }
        await negotiate(parent, parentReply, step.drafter, step.critic, prior, depth);
        continue;
      }
      const child = step.node;
      const kind = relayKind(child);
      if (opts.paused.includes(child.name)) {
        results.push({ node: child.name, parent, kind, outcome: 'skipped', report: 'skipped: node paused' });
        hooks.say(`[relay] ${child.name} is paused — skipped`, { kind: 'skip', from: parent, node: child.name, task: kind, outcome: 'skipped', depth });
        continue;
      }
      const prompt = compose({ child, parent, parentReply, prior });
      hooks.say(`[relay] ${parent} → ${child.name} (${kind})`, { kind: 'hop', from: parent, node: child.name, task: kind, depth });
      const r = await hooks.runHop({ from: parent, node: child, prompt, kind, note: `relay from ${parent}: ${parentReply.slice(0, 300)}` });
      const outcome: RelayResult['outcome'] = hooks.stopped() ? 'stopped'
        : r.timedOut ? 'timeout' : (r.code === 0 && !r.error ? 'ok' : 'failed');
      const rep = r.error ? `not started: ${r.error}` : report(child, r.out);
      results.push({ node: child.name, parent, kind, outcome, report: rep });
      hooks.say(`[relay] ${child.name} → ${outcome}`, { kind: 'result', from: parent, node: child.name, task: kind, outcome, detail: r.error ? `not started: ${r.error}` : undefined, depth });
      if (outcome === 'ok' && childrenOf(opts.nodes, child.name).length) {
        await down(child.name, rep, depth + 1);
      }
    }
  };

  await down(root, rootReply, 1);
  return { results, halt: state.halt, stopped: hooks.stopped() };
}
