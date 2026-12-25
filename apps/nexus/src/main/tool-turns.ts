/**
 * tool-turns.ts — One tool-using turn on a runtime, reported back to ODC
 * (owner request 2026-12-24: loops send work to Claude Code, Codex, and local
 * Strata, which use their tools and report back). Four drivers, one contract:
 *   - claude: `claude -p` with a JSON event stream; Claude Code runs its tools;
 *   - codex:  Codex's own app-server, so the run is a normal, named Codex
 *             thread the desktop app lists; Codex runs its tools in its sandbox;
 *   - strata: Strata's own agent (core/strata-agent) with its tools, also the
 *             web; it asks before every change and ODC answers;
 *   - api:    any other OpenAI-compatible model; ODC runs the tools
 *             (core/workspace-tools) and returns the results to the model.
 * Every turn is a new conversation with only its own prompt, except in a chat
 * with Strata, which goes on while its session is open.
 */
import { spawn, ChildProcess } from 'child_process';
import { EffectiveRuntime, resolveSpawnTarget } from '../core/runtime-registry';
import { scopedChildEnv } from '../core/child-env';
import { ToolDriver, claudeToolArgs, codexSandbox } from '../core/loop-tools';
import { AgentSinks, ClaudeStream, codexToolEvent, tidyDetail } from '../core/agent-events';
import { plainError } from '../core/egress';
import { ChatMessage, chatToolStep, modelContext, TokenUsage, ToolCallMsg, ToolChatMessage } from '../core/openai-client';
import { runWorkspaceTool, safeForModel, workspaceToolDefs } from '../core/workspace-tools';
import { answerQuestions, answerRequest, forget, newConversation, requestProblem, requestText, runTurn, StrataCard, StrataQuestions, StrataStream, stopTurn, useFolder } from '../core/strata-agent';
import { killProcessTree } from './kill-tree';

/** What to run, where, and who to tell. */
export interface ToolTurnRequest extends AgentSinks {
  cfg: EffectiveRuntime;
  driver: ToolDriver;
  /** Absolute workspace root; also the root of ODC's own tools. */
  cwd: string;
  prompt: string;
  /** Skill context and guardrail text placed before the prompt ('' = none). */
  context: string;
  access: 'read' | 'write';
  /** Human-readable name of the turn (the Codex thread's name). */
  title: string;
  /** API runtimes: reasoning effort and output token limit. */
  reasoning?: string;
  maxTokens?: number;
  onUsage: (usage: TokenUsage) => void;
  /** Strata: the chat this turn belongs to; without one the turn is a conversation of its own that is dropped at its end. */
  conversation?: string;
  /** Strata: what was said before in the chat. */
  history?: ChatMessage[];
  /** Strata: puts a question to the owner; absent when nobody is there to answer. */
  ask?: AskOwner;
  /** Strata: every request goes to the owner, also those ODC would allow ("Ask first"). */
  askAll?: boolean;
}

/** A question of an agent to the owner. */
export interface AgentAsk {
  /** What the agent wants or asks, in one sentence. */
  title: string;
  /** The command, file, or page it is about ('' = nothing more to show). */
  detail: string;
  /** Why ODC did not decide this itself ('' when the owner wants to be asked). */
  reason: string;
  /** The answers to choose from. */
  options: string[];
  /** True when the owner may answer in own words. */
  free: boolean;
}

/** Puts one question to the owner and resolves with the answer; '' when none came. */
export type AskOwner = (q: AgentAsk) => Promise<string>;

/** The answer that lets an agent do what it asked for. */
export const ALLOW = 'Allow';

/** What an agent in a loop hears when it asks something. */
const NOBODY_THERE = 'Nobody can answer during this run. Decide it yourself, say in your report what you assumed, and go on.';

/** Requests to stop Strata that are on their way; the app waits for them when it quits. */
export const stopping = new Set<Promise<void>>();

/** A running turn. `done` never rejects: code 0 = finished, null = stopped, anything else = failed. */
export interface ToolTurn {
  done: Promise<{ code: number | null; text: string }>;
  stop: () => void;
}

/** Most model steps in one API turn; the last one is reserved for the report. */
export const API_TOOL_STEPS = 60;

/** Working rules for a model that uses ODC's tools. */
const API_TOOL_RULES = 'You work in a project folder through tools. Look at the real files before you conclude anything, and do the work with the tools instead of describing it. ' +
  'Paths are relative to the workspace root. A tool result that starts with "not done:" means ODC refused that call: find another way, do not repeat it. ' +
  'Never claim a change or a test result that no tool result shows. You have no web access: name the source that is missing instead of making one up. Delete helper scripts that only you needed before you finish. When the work is finished, reply without a tool call: that reply is your report, and it is the only text passed on.';

/**
 * @sps toolTurns.settleOnce
 * @what Build a turn's promise together with a finisher that only counts once (a stop, an exit, and an error can all arrive).
 * @params none
 * @sideEffects none
 * @returns {{done: ToolTurn['done'], finish: (code: number | null, text: string) => void, over: () => boolean}} Promise, finisher, and whether the turn is over.
 */
function settleOnce(): { done: ToolTurn['done']; finish: (code: number | null, text: string) => void; over: () => boolean } {
  let over = false;
  let resolve: (r: { code: number | null; text: string }) => void = () => { /* set below */ };
  const done = new Promise<{ code: number | null; text: string }>((r) => { resolve = r; });
  return { done, finish: (code, text) => { if (!over) { over = true; resolve({ code, text }); } }, over: () => over };
}

/**
 * @sps toolTurns.spawnAgent
 * @what Start a CLI agent for one turn: no shell, scoped environment, text decoded across chunk borders, stderr kept for a failure message.
 * @params {ToolTurnRequest} req - The turn.
 * @params {string[]} args - CLI arguments.
 * @params {(text: string) => void} onStdout - Receives stdout text.
 * @params {(code: number | null, stderr: string) => void} onClose - Called when the process has ended or could not start (code -1).
 * @sideEffects Spawns the runtime.
 * @returns {ChildProcess | null} The child, or null when starting it threw.
 */
function spawnAgent(req: ToolTurnRequest, args: string[], onStdout: (text: string) => void, onClose: (code: number | null, stderr: string) => void): ChildProcess | null {
  const target = resolveSpawnTarget(req.cfg.exe);
  let err = '';
  let child: ChildProcess;
  try {
    child = spawn(target.cmd, [...target.argsPrefix, ...args], { cwd: req.cwd, shell: false, windowsHide: true, env: scopedChildEnv() });
  } catch (e) {
    onClose(-1, (e as Error).message);
    return null;
  }
  child.stdout?.setEncoding?.('utf8');
  child.stderr?.setEncoding?.('utf8');
  child.stdout?.on('data', (d: string | Buffer) => onStdout(d.toString()));
  child.stderr?.on('data', (d: string | Buffer) => { err = (err + d.toString()).slice(-2000); });
  child.on('error', (e: Error) => onClose(-1, e.message));
  child.on('close', (code) => onClose(code, err.trim()));
  // A write after a failed start raises EPIPE here; 'error' above reports it.
  child.stdin?.on('error', () => { /* reported via the process 'error' event */ });
  return child;
}

/**
 * @sps toolTurns.claudeTurn
 * @what Run one Claude Code turn in print mode and read its event stream.
 * @params {ToolTurnRequest} req - The turn.
 * @sideEffects Spawns Claude Code; calls the request's sinks.
 * @returns {ToolTurn} The running turn.
 */
function claudeTurn(req: ToolTurnRequest): ToolTurn {
  const t = settleOnce();
  const args = claudeToolArgs(req.access, req.cfg.launchArgs);
  const stream = new ClaudeStream(req, req.cwd, args[args.indexOf('--permission-mode') + 1]);
  const child = spawnAgent(req, args, (text) => { if (!t.over()) stream.push(text); }, (code, stderr) => {
    if (t.over()) return;
    stream.end();
    const r = stream.result;
    if (r?.usage) req.onUsage(r.usage);
    if (!r) req.onNote(`Claude Code ended without a result (exit code ${code})${stderr ? ': ' + stderr : ''}`);
    else if (!r.ok) req.onNote(`Claude Code reported an error: ${r.error}`);
    t.finish(r?.ok ? 0 : (code || 1), r?.text ?? '');
  });
  child?.stdin?.end((req.context ? req.context + '\n\n' : '') + req.prompt + '\n');
  return { done: t.done, stop: () => { t.finish(null, ''); if (child) killProcessTree(child); } };
}

/**
 * @sps toolTurns.codexTurn
 * @what Run one Codex turn through `codex app-server`: a new named thread in
 *       the workspace with Codex's own sandbox and no approval prompts (what
 *       the sandbox does not allow fails and is reported). The thread stays in
 *       Codex's own list, where the desktop app can open it.
 * @params {ToolTurnRequest} req - The turn.
 * @sideEffects Spawns Codex; creates a Codex thread; calls the request's sinks.
 * @returns {ToolTurn} The running turn.
 */
function codexTurn(req: ToolTurnRequest): ToolTurn {
  const t = settleOnce();
  const waiting = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let buf = '';
  let threadId = '';
  let last = '';
  let final = '';
  let problem = '';
  let usage: TokenUsage | null = null;
  // Declared first: a spawn that fails at once calls close() before returning.
  let child: ChildProcess | null = null;
  // @sps toolTurns.codexTurn.close
  // @what End the turn and let Codex shut down: closing its input asks it to exit; it is killed if it lingers.
  // @params {number | null} code - Turn outcome.
  // @sideEffects Settles the turn; ends or kills the child.
  // @returns {void}
  const close = (code: number | null): void => {
    if (t.over()) return;
    if (usage) req.onUsage(usage);
    if (code) req.onNote(`Codex: ${problem || 'the turn failed'}`);
    t.finish(code, final || last);
    child?.stdin?.end();
    const c = child;
    if (c) setTimeout(() => { if (c.exitCode === null && c.signalCode === null) killProcessTree(c); }, 2000).unref();
  };
  // @sps toolTurns.codexTurn.send
  // @what Write one protocol message.
  // @params {object} m - The message.
  // @sideEffects Writes to the child's stdin.
  // @returns {void}
  const send = (m: object): void => { child?.stdin?.write(JSON.stringify(m) + '\n'); };
  // @sps toolTurns.codexTurn.call
  // @what Send one request and wait for its answer.
  // @params {string} method - Protocol method.
  // @params {object} params - Its parameters.
  // @sideEffects Writes to the child's stdin.
  // @returns {Promise<any>} The result; rejects with Codex's error.
  const call = (method: string, params: object): Promise<any> => new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { method, resolve, reject });
    send({ id, method, params });
  });
  // @sps toolTurns.codexTurn.handle
  // @what Handle one message from Codex: an answer, a request (approvals are declined), or a notification.
  // @params {any} m - The message.
  // @sideEffects Settles requests; calls the sinks; may end the turn.
  // @returns {void}
  const handle = (m: any): void => {
    const p = m.params ?? {};
    if (m.id !== undefined && m.method) {
      if (/requestApproval$/.test(m.method)) send({ id: m.id, result: { decision: 'decline' } });
      else if (/^(?:execCommand|applyPatch)Approval$/.test(m.method)) send({ id: m.id, result: { decision: 'denied' } });
      else send({ id: m.id, error: { code: -32601, message: 'not supported in an ODC loop' } });
      return;
    }
    if (m.id !== undefined) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w && m.error) w.reject(new Error(`${w.method} failed: ${m.error.message ?? 'unknown error'}`));
      else w?.resolve(m.result);
      return;
    }
    const tool = codexToolEvent(m.method, p.item, req.cwd);
    if (tool) req.onTool(tool);
    // Sub-agents run in threads of their own: only this thread's text and end count.
    if (p.threadId !== threadId) return;
    if (m.method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) {
      last = String(p.item.text);
      if (p.item.phase === 'final_answer') final = last;
      req.onText(last);
    } else if (m.method === 'thread/tokenUsage/updated') {
      const u = p.tokenUsage?.total ?? {};
      usage = { prompt: Number(u.inputTokens) || 0, completion: Number(u.outputTokens) || 0, total: Number(u.totalTokens) || 0 };
    } else if (m.method === 'error') {
      problem = String(p.error?.message ?? problem);
    } else if (m.method === 'turn/completed') {
      if (p.turn?.error?.message) problem = String(p.turn.error.message);
      close(p.turn?.status === 'completed' ? 0 : 1);
    }
  };
  child = spawnAgent(req, ['app-server'], (text) => {
    buf += text;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const l of lines) {
      let m: any;
      try { m = JSON.parse(l); } catch { continue; }
      if (!t.over() && m && typeof m === 'object') handle(m);
    }
  }, (code, stderr) => {
    problem = problem || `it ended before the turn finished (exit code ${code})${stderr ? ': ' + stderr : ''}`;
    close(1);
  });
  void (async () => {
    await call('initialize', { clientInfo: { name: 'odc_nexus', title: 'ODC Nexus', version: '0.1.0' } });
    send({ method: 'initialized' });
    const started = await call('thread/start', { cwd: req.cwd, approvalPolicy: 'never', sandbox: codexSandbox(req.access), ...(req.cfg.model ? { model: req.cfg.model } : {}) });
    threadId = String(started?.thread?.id ?? '');
    // The name only helps the owner find the thread; an older Codex may not know the call.
    await call('thread/name/set', { threadId, name: req.title }).catch(() => undefined);
    await call('turn/start', { threadId, input: [{ type: 'text', text: (req.context ? req.context + '\n\n' : '') + req.prompt }] });
  })().catch((e: Error) => { problem = e.message; close(1); });
  return { done: t.done, stop: () => { t.finish(null, ''); if (child) killProcessTree(child); } };
}

/**
 * @sps toolTurns.historyCall
 * @what The copy of a model's tool call that is sent back with the history: local paths and secrets in its arguments are removed like in any other text, and unreadable arguments become {}.
 * @params {ToolCallMsg} c - The call as the model sent it.
 * @params {string} root - Absolute workspace root.
 * @sideEffects none
 * @returns {ToolCallMsg} The safe copy.
 */
function historyCall(c: ToolCallMsg, root: string): ToolCallMsg {
  let args = '{}';
  try { args = JSON.stringify(JSON.parse(c.function.arguments || '{}', (_k, v) => (typeof v === 'string' ? safeForModel(v, root) : v))); } catch { /* unreadable: {} */ }
  return { id: c.id, type: 'function', function: { name: c.function.name, arguments: args } };
}

/**
 * @sps toolTurns.trimHistory
 * @what Keep a tool conversation inside the model's context: once its text passes the budget, the oldest tool results are blanked until 60% is left (in one go, so the server's prompt cache is not invalidated on every step).
 * @params {ToolChatMessage[]} messages - The conversation.
 * @params {number} budget - Character budget.
 * @sideEffects Mutates old tool messages.
 * @returns {void}
 */
export function trimHistory(messages: ToolChatMessage[], budget: number): void {
  let size = JSON.stringify(messages).length;
  if (size <= budget) return;
  for (const m of messages.slice(0, -4)) {
    if (size <= budget * 0.6) return;
    if (m.role !== 'tool' || m.content.length < 200) continue;
    size -= m.content.length;
    m.content = '[older result removed to save space; run the tool again if you need it]';
  }
}

/**
 * @sps toolTurns.apiTurn
 * @what Run one turn on an OpenAI-compatible model: the model asks for tools,
 *       ODC runs them in the workspace and returns the results, until the
 *       model replies without a tool call or its steps are used up (then it is
 *       asked for its report). Stop aborts the request and any running command.
 * @params {ToolTurnRequest} req - The turn.
 * @sideEffects Sends API requests; reads or writes workspace files; may run commands; calls the request's sinks.
 * @returns {ToolTurn} The running turn.
 */
function apiTurn(req: ToolTurnRequest): ToolTurn {
  const t = settleOnce();
  const abort = new AbortController();
  let child: ChildProcess | null = null;
  const cfg = { baseUrl: req.cfg.baseUrl ?? '', model: req.cfg.model, reasoningEffort: req.reasoning, maxTokens: req.maxTokens };
  void (async () => {
    const window = await modelContext(cfg).catch(() => 0);
    const budget = Math.min(200000, Math.max(12000, Math.floor((window || 32768) * 1.8)));
    const ctx = { root: req.cwd, access: req.access, made: new Set<string>(), onChild: (c: ChildProcess | null) => { child = c; }, kill: killProcessTree };
    const messages: ToolChatMessage[] = [
      { role: 'system', content: [API_TOOL_RULES, req.context].filter(Boolean).join('\n\n') },
      { role: 'user', content: req.prompt },
    ];
    let lastCall = '';
    let repeats = 0;
    let nudged = false;
    for (let step = 1; !t.over(); step++) {
      const wrapUp = step >= API_TOOL_STEPS;
      if (wrapUp) messages.push({ role: 'user', content: 'Your tool steps are used up. Write your final report now from what the tool results show.' });
      trimHistory(messages, budget);
      const r = await chatToolStep(cfg, messages, wrapUp ? [] : workspaceToolDefs(req.access), (d) => { if (!t.over()) req.onText(d); }, { signal: abort.signal, onUsage: req.onUsage });
      if (t.over()) return;
      if (r.text) req.onText('\n');
      if (!r.calls.length || wrapUp) {
        if (r.text.trim()) { t.finish(0, r.text); return; }
        if (nudged || wrapUp) throw new Error('the model ended without a report');
        nudged = true;
        messages.push({ role: 'user', content: 'Continue: call a tool, or write your final report.' });
        continue;
      }
      messages.push({ role: 'assistant', content: r.text ? safeForModel(r.text, req.cwd) : null, tool_calls: r.calls.map((c) => historyCall(c, req.cwd)) });
      for (const c of r.calls) {
        const sig = c.function.name + c.function.arguments;
        repeats = sig === lastCall ? repeats + 1 : 0;
        lastCall = sig;
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.function.arguments || '{}') ?? {}; } catch { /* runWorkspaceTool reports it */ }
        const ev = { id: `${step}:${c.id}`, tool: c.function.name || 'tool', detail: tidyDetail([args.command, args.query, args.path].filter((v) => typeof v === 'string' && v).join(' in ') || '.', req.cwd) };
        req.onTool({ ...ev, state: 'running' });
        const out = repeats >= 3
          ? { state: 'denied' as const, text: 'not done: this exact call was just made several times; use the result you have, try something else, or write your report' }
          : await runWorkspaceTool(ctx, c.function.name, c.function.arguments);
        if (t.over()) return;
        req.onTool({ ...ev, state: out.state });
        const cap = Math.floor(budget / 3);
        messages.push({ role: 'tool', tool_call_id: c.id, content: out.text.length > cap ? out.text.slice(0, cap) + '\n[cut to fit your context]' : out.text });
      }
    }
  })().catch((e: Error) => { if (!t.over()) { req.onNote(plainError(e.message)); t.finish(1, ''); } });
  return { done: t.done, stop: () => { t.finish(null, ''); abort.abort(); if (child) killProcessTree(child); } };
}

/**
 * @sps toolTurns.stopStrata
 * @what End a conversation with Strata's agent: stop what it is doing there, and drop the conversation.
 * @params {string} baseUrl - Where Strata answers.
 * @params {string} conversation - The conversation.
 * @sideEffects Sends requests to the Strata app; tracks them in `stopping`.
 * @returns {void}
 */
export function stopStrata(baseUrl: string, conversation: string): void {
  const p: Promise<void> = stopTurn(baseUrl, conversation).then(() => forget(baseUrl, conversation))
    .catch(() => { /* Strata is gone, and its agent with it */ }).finally(() => { stopping.delete(p); });
  stopping.add(p);
}

/**
 * @sps toolTurns.strataTurn
 * @what Run one turn on Strata's own agent in the project folder. For read access Strata's own Plan mode is used, in which
 *       nothing can change; otherwise it asks before every change: ODC says yes to work inside the project and to the web,
 *       and leaves the rest to the owner, or refuses it when nobody is there. When Strata cannot use its agent, a loop's
 *       turn goes on with the tools ODC runs, and a chat gets Strata's plain answer.
 * @params {ToolTurnRequest} req - The turn.
 * @sideEffects Starts Strata's agent, which may read and change files, run commands, and use the web; calls the request's sinks.
 * @returns {ToolTurn} The running turn.
 */
function strataTurn(req: ToolTurnRequest): ToolTurn {
  const t = settleOnce();
  const abort = new AbortController();
  const base = req.cfg.baseUrl ?? '';
  const conversation = req.conversation ?? newConversation();
  let instead: ToolTurn | null = null;
  // @sps toolTurns.strataTurn.decide
  // @what Answer one request of the agent. One that may only look never gets a yes; Strata's Plan mode does not even ask.
  // @params {StrataCard} card - What it wants to do.
  // @sideEffects May ask the owner; answers Strata.
  // @returns {Promise<void>} Resolves when Strata has the answer.
  const decide = async (card: StrataCard): Promise<void> => {
    const looks = req.access === 'read';
    const problem = looks ? 'this agent may only look' : requestProblem(card, req.cwd);
    let yes = !problem && !req.askAll;
    if (!yes && !looks && req.ask) yes = (await req.ask({ title: card.why, detail: requestText(card, req.cwd), reason: problem, options: [ALLOW, 'Do not allow'], free: false })) === ALLOW;
    if (t.over()) return;
    if (!yes) stream.refuse(card.id, req.ask && !looks ? 'you did not allow it' : problem);
    await answerRequest(base, conversation, card.id, yes);
  };
  // @sps toolTurns.strataTurn.reply
  // @what Answer the agent's own questions, one after the other; in a loop it is told to decide itself.
  // @params {StrataQuestions} q - The questions.
  // @sideEffects May ask the owner; answers Strata.
  // @returns {Promise<void>} Resolves when Strata has the answers.
  const reply = async (q: StrataQuestions): Promise<void> => {
    const answers: string[] = [];
    for (const x of q.items) {
      answers.push(req.ask ? (await req.ask({ title: x.question, detail: x.detail, reason: '', options: x.options, free: true })).trim() : NOBODY_THERE);
      if (t.over()) return;
      if (!answers[answers.length - 1]) break;
    }
    await answerQuestions(base, conversation, q, q.items.map((_x, i) => answers[i] ?? ''));
  };
  // @sps toolTurns.strataTurn.lost
  // @what Say that an answer did not reach the agent.
  // @params {Error} e - Why.
  // @sideEffects Calls onNote while the turn runs.
  // @returns {void}
  const lost = (e: Error): void => { if (!t.over()) req.onNote(plainError(e.message)); };
  const stream = new StrataStream({
    onTool: req.onTool, onText: req.onText, onNote: req.onNote,
    // @sps toolTurns.strataTurn.onRequest
    // @what Have a request answered.
    // @params {StrataCard} card - The request.
    // @sideEffects As decide.
    // @returns {void}
    onRequest: (card) => { void decide(card).catch(lost); },
    // @sps toolTurns.strataTurn.onQuestions
    // @what Have questions answered.
    // @params {StrataQuestions} q - The questions.
    // @sideEffects As reply.
    // @returns {void}
    onQuestions: (q) => { void reply(q).catch(lost); },
    // @sps toolTurns.strataTurn.onWithoutTools
    // @what Go on without Strata's agent: a loop's turn with the tools ODC runs, a chat with what Strata answers.
    // @params {string} why - Strata's reason.
    // @sideEffects May end this request and start another one; calls onNote.
    // @returns {void}
    onWithoutTools: (why) => {
      req.onNote(`Strata answers without its own tools: ${why}`);
      if (req.conversation) return;
      abort.abort();
      instead = apiTurn(req);
      void instead.done.then((r) => t.finish(r.code, r.text));
    },
  }, req.cwd);
  void (async () => {
    await useFolder(base, conversation, req.cwd);
    if (t.over()) return;
    const broken = await runTurn(base, {
      sessionId: conversation, message: (req.context ? req.context + '\n\n' : '') + req.prompt,
      mode: req.access === 'read' ? 'plan' : 'manual', ...(req.reasoning ? { thinking: req.reasoning } : {}), ...(req.history?.length ? { history: req.history } : {}),
    }, (chunk) => { if (!t.over() && !instead) stream.push(chunk); }, abort.signal);
    if (instead) { await forget(base, conversation); return; }
    if (t.over()) return;
    const r = stream.result;
    if (r?.usage) req.onUsage(r.usage);
    if (!r?.ok && !stream.stopped) req.onNote(`Strata: ${r?.error || broken || 'the connection ended before the answer was finished'}`);
    t.finish(stream.stopped ? null : r?.ok ? 0 : 1, r?.text ?? '');
    if (!req.conversation) await forget(base, conversation);
  })().catch((e: Error) => { if (!t.over() && !instead) { req.onNote(plainError(e.message)); t.finish(1, ''); } });
  // @sps toolTurns.strataTurn.stop
  // @what Stop the agent. A chat ends with its stopped turn, so the conversation is dropped in any case.
  // @params none
  // @sideEffects Settles the turn; sends requests to Strata.
  // @returns {void}
  const stop = (): void => {
    if (t.over()) return;
    t.finish(null, '');
    if (instead) { instead.stop(); return; }
    stopStrata(base, conversation);
    abort.abort();
  };
  return { done: t.done, stop };
}

/**
 * @sps toolTurns.startToolTurn
 * @what Start one tool-using turn on the runtime's driver.
 * @params {ToolTurnRequest} req - The turn.
 * @sideEffects Starts the runtime (see the drivers).
 * @returns {ToolTurn} The running turn.
 */
export function startToolTurn(req: ToolTurnRequest): ToolTurn {
  return { claude: claudeTurn, codex: codexTurn, strata: strataTurn, api: apiTurn }[req.driver](req);
}
