'use strict';
/**
 * relay-live.cjs — dev harness (HANDOVER §6 item 12): run ONE merged-engine
 * relay round (owner Q8, FOUNDATION D15 — the same `relay-engine.runRound`
 * the chat Send and the Run loop use) against the configured strata-api
 * endpoint (loopback only), using the app's own compiled modules.
 *
 * The tree is a small ad-hoc `.nexus` with a `negotiate=` sibling pair and a
 * grandchild below the drafter (no shipped demo preset since the 2026-12-11
 * preset-library replacement), so the round exercises negotiation and depth
 * below a successful pair; the tree header's `# gate:` command then runs
 * exactly like ipc relaySend does (allow-list, no shell, stop at first
 * non-pass). It never sends traffic on its own — run it explicitly:
 *   node scripts/relay-live.cjs
 */
const path = require('path');
const { spawn } = require('child_process');
const { AgentSession } = require('../dist/main/session.js');
const { effectiveRuntime, resolveSpawnTarget } = require('../dist/core/runtime-registry.js');
const { parseNexus } = require('../dist/core/nexus-tree.js');
const { runRound } = require('../dist/core/relay-engine.js');
const { headerGates, gateAllowed, capTail, RELAY_LIMITS } = require('../dist/core/relay.js');
const { scopedChildEnv } = require('../dist/core/child-env.js');

const CWD = path.join(__dirname, '..');

// A tiny ad-hoc tree: Root coordinates; Drafter drafts and negotiates with its
// sibling Critic; Polisher (a single child) then receives the agreed draft,
// and Helper — the grandchild below Polisher — exercises the depth relay (the
// engine descends into successful single children, not into negotiate pairs).
const TREE = [
  '# gate: npm test',
  '[node Root] runtime=default role=orchestrator prompt="Coordinate the motto relay."',
  '[node Drafter] parent=Root runtime=default negotiate=Critic prompt="Draft a one-sentence motto for the project. Reply with the motto only."',
  '[node Critic] parent=Root runtime=default prompt="Critique the drafter motto: one short line, then a final line VERDICT: AGREE if it is acceptable, otherwise VERDICT: REVISE."',
  '[node Polisher] parent=Root runtime=default prompt="From the agreed motto, write one short line explaining why it fits the project."',
  '[node Helper] parent=Polisher runtime=default prompt="Turn that line into a title case slogan. Reply with the slogan only."',
].join('\n');

/** The root's own reply that starts the round (the loop's plan, in a Send). */
const ROOT_REPLY = 'Objective: one agreed motto, polished into a title. Drafter drafts, Critic judges, Helper polishes the agreed result.';

/**
 * @sps relayLive.runSession
 * @what Run one one-shot session against the configured API runtime and
 *       collect its stdout, with a hard 2-minute guard.
 * @params {object} cfg - Effective runtime config from the registry.
 * @params {string} prompt - Prompt text for the session.
 * @params {string} label - Log label for the session.
 * @sideEffects Queries the local Strata service over loopback HTTP.
 * @returns {Promise<{ code: number | null, out: string, timedOut: boolean }>} The session outcome.
 */
function runSession(cfg, prompt, label) {
  return new Promise((resolve) => {
    const s = new AgentSession(CWD);
    s.setChatOptions({ reasoning: 'off', permission: 'auto', tokenLimit: 0 });
    let out = '';
    let done = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      timedOut = true;
      console.log(`[${label}] timeout guard fired`);
      s.stop();
      resolve({ code: null, out, timedOut });
    }, 120000);
    s.start(cfg, prompt, (stream, text) => { if (stream === 'stdout') out += text; }, (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      console.log(`[${label}] exit=${code} bytes=${out.length}${timedOut ? ' (timed out)' : ''}`);
      resolve({ code, out, timedOut });
    }, undefined, true);
  });
}

/**
 * @sps relayLive.runGates
 * @what Run the tree header's `# gate:` commands exactly like ipc relaySend:
 *       allow-list check, no shell, stop at the first non-pass.
 * @params {string} treeText - The tree file text (header gates are parsed from it).
 * @sideEffects Spawns allow-listed child processes in CWD.
 * @returns {Promise<Array<{ command: string, status: string, tail: string }>} The gate results.
 */
async function runGates(treeText) {
  const cmds = headerGates(treeText);
  if (!cmds.length) { console.log('[gate] no `# gate:` lines — none ran'); return []; }
  const results = [];
  for (const cmd of cmds) {
    if (!gateAllowed(cmd)) {
      console.log(`[gate] REFUSED (not allow-listed): ${cmd}`);
      results.push({ command: cmd, status: 'refused', tail: '' });
      break;
    }
    console.log(`[gate] running: ${cmd}`);
    const r = await new Promise((res) => {
      const parts = cmd.trim().split(/\s+/);
      const target = resolveSpawnTarget(parts[0]);
      let out = '';
      let child;
      try {
        child = spawn(target.cmd, [...target.argsPrefix, ...parts.slice(1)], { cwd: CWD, shell: false, windowsHide: true, env: scopedChildEnv() });
      } catch (e) {
        res({ command: cmd, status: 'error', tail: e.message });
        return;
      }
      child.stdout?.on('data', (d) => { out = (out + d.toString()).slice(-RELAY_LIMITS.GATE_TAIL * 4); });
      child.stderr?.on('data', (d) => { out = (out + d.toString()).slice(-RELAY_LIMITS.GATE_TAIL * 4); });
      child.on('error', (err) => res({ command: cmd, status: 'error', tail: err.message }));
      child.on('close', (code) => res({ command: cmd, status: code === 0 ? 'pass' : 'fail', tail: capTail(out, RELAY_LIMITS.GATE_TAIL) }));
    });
    console.log(`[gate] ${cmd} → ${r.status.toUpperCase()}`);
    results.push(r);
    if (r.status !== 'pass') break;
  }
  return results;
}

/**
 * @sps relayLive.main
 * @what Run one merged-engine round over the ad-hoc tree against the live
 *       provider, then the header gates; print the note timeline and the
 *       honest round record.
 * @params none
 * @sideEffects Loopback HTTP to the local Strata service; runs the gate command.
 * @returns {Promise<void>} Resolves when the record is printed.
 */
async function main() {
  const parsed = parseNexus(TREE);
  if (parsed.errors.length) { console.error('tree errors:', parsed.errors); process.exit(1); }
  const cfg = effectiveRuntime('strata-api', {});
  if (!cfg) { console.error('strata-api is not configured'); process.exit(1); }
  console.log(`runtime: strata-api -> ${cfg.baseUrl} model=${cfg.model ?? '(service default)'}`);
  console.log('--- round (merged engine, one relay round) ---');
  const round = await runRound('Root', ROOT_REPLY, {
    // @sps relayLive.runHop
    // @what Run one engine hop as a real one-shot session against the provider.
    // @params {{ prompt: string; label?: string; node: { name: string } }} req - The engine hop request.
    // @sideEffects Queries the local Strata service over loopback HTTP.
    // @returns {Promise<{ code: number | null, out: string, timedOut: boolean }>} The hop outcome.
    runHop: (req) => runSession(cfg, req.prompt, req.label || req.node.name),
    // @sps relayLive.say
    // @what Print one engine status line with its structured note.
    // @params {string} text - The status line.
    // @params {object} [note] - The structured note (kind/outcome/round).
    // @sideEffects Writes to stdout.
    // @returns {void}
    say: (text, note) => console.log('[relay] ' + text + (note ? `  {${note.kind}${note.outcome ? ' ' + note.outcome : ''}${note.round !== undefined ? ' r' + note.round : ''}}` : '')),
    // @sps relayLive.stopped
    // @what The harness never stops itself.
    // @params none
    // @sideEffects none
    // @returns {boolean} False.
    stopped: () => false,
  }, {
    nodes: parsed.doc.nodes,
    paused: [],
    maxNegotiationRounds: 2,
  });
  console.log('--- results ---');
  for (const r of round.results) {
    console.log(`${r.node} (${r.kind}, ${r.outcome}): ${String(r.report || '').slice(0, 200).replace(/\s+/g, ' ')}`);
  }
  if (round.halt) console.log('HALT: ' + round.halt);
  console.log('--- gates ---');
  const gates = await runGates(TREE);
  console.log('--- record ---');
  console.log(JSON.stringify({
    results: round.results.map((r) => ({ node: r.node, kind: r.kind, outcome: r.outcome })),
    halt: round.halt ?? null,
    stopped: round.stopped,
    gates: gates.map((g) => ({ command: g.command, status: g.status })),
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });