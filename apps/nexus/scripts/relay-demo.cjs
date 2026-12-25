'use strict';
/**
 * relay-demo.cjs — dev harness: run ONE live relay-cycle pass against the
 * configured strata-api endpoint (loopback only) using the app's own compiled
 * modules (main/session + core/pipeline + core/delegation). Not part of the
 * shipped app; it never sends traffic on its own — run it explicitly:
 *   node scripts/relay-demo.cjs
 * Mirrors the loop driver's pass order: plan -> engines in tree order (relay)
 * -> synthesis with state versioning. Prints the honest cycle record.
 */
const path = require('path');
const { AgentSession } = require('../dist/main/session.js');
const { effectiveRuntime } = require('../dist/core/runtime-registry.js');
const { composePrompt } = require('../dist/core/delegation.js');
const {
  parseContract, composeRelayPackage, composeSynthPrompt, applySynthesis,
  emptyPipelineState, retrieveSlice, RELAY_CAPS,
} = require('../dist/core/pipeline.js');

const CWD = path.join(__dirname, '..');
const DRIVER = { name: 'Orchestrator', prompt: 'Decide what needs to happen this cycle.' };
// A tiny editable pipeline — nodes are data, not code (owner: modularity).
const ENGINES = [
  { name: 'God', prompt: 'Check the big picture: state one story rule this cycle must respect.' },
  { name: 'World', prompt: 'Update the world: state one short event that respects the rule.' },
  { name: 'Writing', prompt: 'Turn the event into a two-sentence chapter beat.' },
];

/**
 * @sps relayDemo.runSession
 * @what Run one one-shot session against the configured API runtime and
 *       collect its stdout, with a hard 2-minute guard.
 * @params {object} cfg - Effective runtime config from the registry.
 * @params {string} prompt - Prompt text for the session.
 * @params {string} label - Log label for the session.
 * @sideEffects Queries the local Strata service over loopback HTTP.
 * @returns {Promise<string>} The session's stdout.
 */
function runSession(cfg, prompt, label) {
  return new Promise((resolve) => {
    const s = new AgentSession(CWD);
    s.setChatOptions({ reasoning: 'off', permission: 'auto', tokenLimit: 0 });
    let out = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      console.log(`[${label}] timeout guard fired`);
      s.stop();
      resolve(out);
    }, 120000);
    s.start(cfg, prompt, (stream, text) => { if (stream === 'stdout') out += text; }, (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      console.log(`[${label}] exit=${code} bytes=${out.length}`);
      resolve(out);
    }, undefined, true);
  });
}

/**
 * @sps relayDemo.main
 * @what Run one relay cycle: plan, then each engine in order with budgeted
 *       relay context, then synthesis with versioned state and decisions.
 * @params none
 * @sideEffects Loopback HTTP to the local Strata service.
 * @returns {Promise<void>} Resolves when the cycle record is printed.
 */
async function main() {
  const cfg = effectiveRuntime('strata-api', {});
  if (!cfg) { console.error('strata-api is not configured'); process.exit(1); }
  console.log(`runtime: strata-api -> ${cfg.baseUrl} model=${cfg.model ?? '(service default)'}`);
  const plan = await runSession(cfg, `${DRIVER.prompt} Return three short bullets.`, 'plan');
  console.log('--- PLAN ---\n' + plan.slice(0, 600));
  let state = emptyPipelineState();
  const items = [];
  for (const e of ENGINES) {
    const pkg = composeRelayPackage({
      instructions: e.prompt,
      plan: plan.slice(0, RELAY_CAPS.PLAN),
      state: state.text,
      prior: items,
      retrieval: retrieveSlice([], `${e.name} ${e.prompt}`, RELAY_CAPS.RETRIEVAL),
    });
    const out = await runSession(cfg, composePrompt(pkg, 'task', DRIVER.name), e.name);
    const block = parseContract(e.name, out);
    items.push({ node: e.name, block });
    console.log(`--- ${e.name}: status=${block.status} truncated=${block.truncated}`);
    console.log('SUMMARY: ' + block.summary.slice(0, 300));
    if (block.data) console.log('DATA: ' + block.data.slice(0, 200));
    if (block.stateChanges) console.log('STATE_CHANGES: ' + block.stateChanges.slice(0, 200));
  }
  const proposals = items
    .filter((i) => i.block.stateChanges.trim())
    .map((i) => ({ node: i.node, changes: i.block.stateChanges }));
  const synthOut = await runSession(cfg, composeSynthPrompt(state, items, plan), 'synth');
  state = applySynthesis(state, 'c1', synthOut, proposals);
  console.log('--- SYNTH STATE v' + state.version + ' ---\n' + state.text.slice(0, 500));
  const log = state.log[state.log.length - 1];
  console.log(`DECISIONS: +${log.accepted.length} ~${log.modified.length} -${log.rejected.length}`);
  for (const r of [...log.accepted, ...log.modified, ...log.rejected]) console.log('  ' + r);
}

main().catch((e) => { console.error(e); process.exit(1); });