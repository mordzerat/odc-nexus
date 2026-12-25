/**
 * strata-fake.cjs — a stand-in for the Strata app: it answers the addresses core/strata-agent uses and plays a script
 * instead of an agent, so that no test talks to a Strata that runs on this computer. Not a test file itself.
 */
const openai = require('../dist/core/openai-client.js');

/** What is switched on in the fake's settings. */
const GROUPS = ['shell', 'files', 'search', 'fetch'].map((id) => ({ id, enabled: true })).concat({ id: 'browser', enabled: false });

/**
 * @sps test.fakeStrata
 * @what Replace the transports of the API client by a fake Strata.
 * @params {string} [state='idle'] - What it says about its agent; '' = it does not answer at all.
 * @sideEffects Replaces openai.defaultTransport and openai.defaultStreamTransport for the rest of the process.
 * @returns {{sent: Array<{route: string, body: object}>, plays: Function[], of: Function}} What was sent, the scripts of the next turns, and a filter by route.
 */
function fakeStrata(state = 'idle') {
  const sent = [];
  const plays = [];
  // The answers of the app, each kept until the script asks for it, because one can come before that.
  const answers = new Map();
  // @sps test.fakeStrata.answer
  // @what Look up the place for one answer.
  // @params {string} id - Tool call, question, or 'stop'.
  // @sideEffects Mutates the answers.
  // @returns {{promise: Promise<object>, resolve: Function}} The place.
  const answer = (id) => { if (!answers.has(id)) answers.set(id, Promise.withResolvers()); return answers.get(id); };
  // @sps test.fakeStrata.wait
  // @what Wait for the app's answer to a request or question.
  // @params {string} id - Tool call or question.
  // @sideEffects Mutates the answers.
  // @returns {Promise<object>} The answer's body.
  const wait = async (id) => { const body = await answer(id).promise; answers.delete(id); return body; };
  // @sps test.fakeStrata.request
  // @what Answer one small request and keep it.
  // @params {string} url - The address.
  // @params {{body?: string}} init - The request.
  // @sideEffects Appends to sent; passes answers on to the script.
  // @returns {Promise<{code: number, body: string}>} What Strata would answer.
  openai.defaultTransport = async (url, init) => {
    const route = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (body) sent.push({ route, body });
    if (!state) return { code: 0, body: 'refused' };
    if (route === '/api/agent/status') return { code: 200, body: JSON.stringify({ state }) };
    if (route === '/api/agent/tools') return { code: 200, body: JSON.stringify({ groups: GROUPS }) };
    if (route === '/api/chat/approval') answer(body.toolId).resolve(body);
    if (route === '/api/chat/answer') answer(body.callId).resolve(body);
    if (route === '/api/chat/stop') answer('stop').resolve(body);
    return { code: 200, body: '{}' };
  };
  // @sps test.fakeStrata.stream
  // @what Play the next script as one turn of the agent.
  // @params {string} url - The address.
  // @params {{body: string}} init - The request.
  // @params {(chunk: string) => void} onChunk - The app's reader.
  // @sideEffects Appends to sent; runs the script.
  // @returns {Promise<{code: number, body: string}>} The end of the stream.
  openai.defaultStreamTransport = async (url, init, onChunk) => {
    sent.push({ route: new URL(url).pathname, body: JSON.parse(init.body) });
    // @sps test.fakeStrata.frame
    // @what Send one frame, cut in two, as a connection may deliver it.
    // @params {object} f - The frame.
    // @sideEffects Calls the app's reader.
    // @returns {void}
    const frame = (f) => { const line = JSON.stringify(f) + '\n'; onChunk(line.slice(0, 9)); onChunk(line.slice(9)); };
    await plays.shift()({
      frame, wait,
      // @sps test.fakeStrata.say
      // @what Send text of the agent.
      // @params {string} text - The text.
      // @sideEffects As frame.
      // @returns {void}
      say: (text) => frame({ type: 'delta', text }),
      // @sps test.fakeStrata.tool
      // @what Send one state of a tool card.
      // @params {string} id - The call.
      // @params {string} name - The tool.
      // @params {string} status - Its state.
      // @params {object} args - Its arguments.
      // @sideEffects As frame.
      // @returns {void}
      tool: (id, name, status, args) => frame({ type: 'agent-tool', tool: { id, name, state: status, args, target: args.command ?? args.url ?? args.file_path ?? '', effect: 'Does ' + name } }),
      // @sps test.fakeStrata.done
      // @what End the turn as Strata does.
      // @params {object} [more] - Fields of the last frame.
      // @sideEffects As frame.
      // @returns {void}
      done: (more = {}) => frame({ type: 'done', finishReason: 'stop', tokensIn: 100, tokensOut: 20, ...more }),
    });
    return { code: 200, body: '' };
  };
  // @sps test.fakeStrata.of
  // @what Read what was sent to one address.
  // @params {string} route - The end of the address.
  // @sideEffects none
  // @returns {object[]} The bodies in order.
  const of = (route) => sent.filter((s) => s.route.endsWith(route)).map((s) => s.body);
  return { sent, plays, of };
}

module.exports = { fakeStrata, openai };
