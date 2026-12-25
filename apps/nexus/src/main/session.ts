/**
 * session.ts — Agent session manager. Drives CLI agents (spawned without a
 * shell, optionally via a launch-args template such as Claude Code's
 * `claude -p "<prompt>"` print mode) or API runtimes (OpenAI-compatible or
 * Anthropic Messages). A chat with the Strata app talks to Strata's own agent,
 * which works with its tools (core/strata-agent). CLI agents' own traffic is not filtered by Nexus
 * (FOUNDATION.MD D6); API request bodies pass the egress chokepoint.
 */
import { spawn, ChildProcess } from 'child_process';
import { EffectiveRuntime, resolveSpawnTarget } from '../core/runtime-registry';
import { scopedChildEnv } from '../core/child-env';
import { chatCompletion, chatCompletionStream, ChatMessage, TokenUsage } from '../core/openai-client';
import { anthropicMessages, anthropicMessagesStream } from '../core/anthropic-client';
import { agentAbilities, ToolDriver } from '../core/loop-tools';
import { ToolEvent } from '../core/agent-events';
import { plainError } from '../core/egress';
import { newConversation } from '../core/strata-agent';
import { safeForModel } from '../core/workspace-tools';
import { AskOwner, startToolTurn, stopStrata, ToolTurn } from './tool-turns';
import { killProcessTree } from './kill-tree';

export { killProcessTree, winTreeKillArgs } from './kill-tree';

/** G14: cap on conversation messages kept in an API session's history — an
 *  unbounded history eventually exceeds the model's context window. */
const HISTORY_CAP = 40;

/** Per-chat reasoning/permission/token options (set from the renderer). */
export interface ChatOpts { reasoning: string; permission: string; tokenLimit: number }

/** Fires once when one interactive turn ends: exit code (0 = reply landed) and the turn's stdout. */
export type TurnEnd = (code: number | null, reply: string) => void;

/** Who hears what an agent does with its tools in a chat, and answers what it asks. */
export interface AgentWork {
  onTool: (e: ToolEvent) => void;
  /** Absent when nobody is there to answer. */
  ask?: AskOwner;
}

/** How a session may use tools in its single turn, and who hears about it. */
export interface ToolUse extends AgentWork {
  driver: ToolDriver;
  access: 'read' | 'write';
  /** Name of the turn (shown as the Codex thread's name). */
  title: string;
  /** Receives the agent's final message once, before the exit callback. */
  onReply: (text: string) => void;
}

/**
 * @sps session.permissionGuard
 * @what Build the system-guardrail text for a permission mode ('' for auto).
 * @params {string} mode - Permission mode (chat/ask/read/auto).
 * @sideEffects none
 * @returns {string} Guardrail instruction text.
 */
export function permissionGuard(mode: string): string {
  switch (mode) {
    case 'chat': return 'Conversation only: answer from the conversation; do not request or include file contents.';
    case 'ask': return 'If a task requires reading files or running commands, state what you need and ask before proceeding.';
    case 'read': return 'You may read and analyse, but must not perform or propose changes that modify files.';
    default: return '';
  }
}

/**
 * @sps session.AgentSession
 * @what Manage one allow-listed agent session: CLI process or API endpoint.
 */
export class AgentSession {
  private proc: ChildProcess | null = null;
  private apiMode = false;
  private cfg: EffectiveRuntime | null = null;
  private history: ChatMessage[] = [];
  private anthropicAuth: { apiKey?: string } = {};
  private contextText = '';
  private chatOpts: ChatOpts = { reasoning: 'off', permission: 'auto', tokenLimit: 0 };
  private onExitCb: ((code: number | null) => void) | null = null;
  private onOutputCb: ((stream: string, text: string) => void) | null = null;
  /** One-shot sessions (loop/delegate) end as soon as their single turn completes. */
  private oneShot = false;
  /** Interactive CLI sessions: spawned children are pipes, never a TTY, so a
   *  persistent interactive CLI dies (empty stdin → print mode → exit 1).
   *  Instead each Send runs one headless turn; the session stays alive. */
  private cliPending = false;
  private cliTurnBusy = false;
  /** Queued headless turns; a relay turn carries its turn-end callback. */
  private cliQueue: Array<{ line: string; onEnd?: TurnEnd }> = [];
  private cliResume: string[] = [];
  /** The running tool-using turn, if any. */
  private toolTurn: ToolTurn | null = null;
  /** A chat with Strata's agent: its conversation there ('' = none yet), whether the agent has the chat's context, the end of the last turn, and who hears about its work. */
  private agentChat = '';
  private agentBriefed = false;
  private agentDone: Promise<void> = Promise.resolve();
  private agentWork: AgentWork | null = null;
  /** Increments per spawned CLI turn; late events from an older turn's child never touch current state. */
  private turnSeq = 0;
  /** Increments on stop(): an API reply still streaming for a stopped session is dropped, not shown. */
  private apiEpoch = 0;
  /** Interactive turns in progress, and who hears when the session starts or stops working on one. */
  private turns = 0;
  private turnReporter: ((busy: boolean) => void) | null = null;
  /** Set when the app is quitting (ipc.stopAllSessions): no new session may start. */
  static closing = false;
  /** G14: real token counts from API responses are reported here (CLI stays an estimate, R4). */
  private usageReporter: ((usage: TokenUsage) => void) | null = null;

  /**
   * @sps session.AgentSession.constructor
   * @what Bind the session to a workspace directory.
   * @params {string} cwd - Working directory for the agent process.
   * @sideEffects none
   */
  constructor(private cwd: string) { }

  /**
   * @sps session.AgentSession.cwdPath
   * @what The workspace directory this session was bound to.
   * @params none
   * @sideEffects none
   * @returns {string} The session cwd.
   */
  cwdPath(): string {
    return this.cwd;
  }

  /**
   * @sps session.AgentSession.setAnthropicAuth
   * @what Provide the Anthropic API key (encrypted at rest in the credential store) for API-mode sends.
   * @params {{apiKey?: string}} auth - Auth material ('' when unset).
   * @sideEffects none
   * @returns {void}
   */
  setAnthropicAuth(auth: { apiKey?: string }): void {
    this.anthropicAuth = auth;
  }

  /**
   * @sps session.AgentSession.setContext
   * @what Set extra system context (e.g. enabled skills) prepended to
   *       API-mode chat turns. CLI sessions receive context via their
   *       initial prompt instead (advisory there).
   * @params {string} text - Context block ('' clears).
   * @sideEffects none
   * @returns {void}
   */
  setContext(text: string): void {
    this.contextText = text ?? '';
  }

  /**
   * @sps session.AgentSession.setChatOptions
   * @what Store per-chat reasoning/permission/token options for subsequent sends.
   * @params {ChatOpts} opts - Reasoning effort, permission mode, token limit.
   * @sideEffects none
   * @returns {void}
   */
  setChatOptions(opts: ChatOpts): void {
    this.chatOpts = opts;
  }

  /**
   * @sps session.AgentSession.setUsageReporter
   * @what Provide the callback that receives real token counts from API
   *       responses (G14). CLI sessions never report (estimates only, R4).
   * @params {((usage: TokenUsage) => void) | null} cb - Reporter ('' clears).
   * @sideEffects none
   * @returns {void}
   */
  setUsageReporter(cb: ((usage: TokenUsage) => void) | null): void {
    this.usageReporter = cb;
  }

  /**
   * @sps session.AgentSession.setAgentWork
   * @what Provide who hears about an agent's tools in this chat and answers its questions.
   * @params {AgentWork} work - The callbacks.
   * @sideEffects none
   * @returns {void}
   */
  setAgentWork(work: AgentWork): void {
    this.agentWork = work;
  }

  /**
   * @sps session.AgentSession.setTurnReporter
   * @what Provide the callback that hears when an interactive session starts working on a message and when it is done, so
   *       that an open session that waits for the owner is not shown as one at work.
   * @params {((busy: boolean) => void) | null} cb - Reporter (null clears).
   * @sideEffects none
   * @returns {void}
   */
  setTurnReporter(cb: ((busy: boolean) => void) | null): void {
    this.turnReporter = cb;
  }

  /**
   * @sps session.AgentSession.countTurn
   * @what Count one interactive turn in or out and report when the session starts or stops working. One-shot sessions are
   *       not counted: they work from start to end.
   * @params {1 | -1} d - 1 when a turn starts, -1 when it ends.
   * @sideEffects Mutates the turn count; may call the turn reporter.
   * @returns {void}
   */
  private countTurn(d: 1 | -1): void {
    if (this.oneShot) return;
    const was = this.turns > 0;
    this.turns = Math.max(0, this.turns + d);
    if (this.turnReporter && was !== this.turns > 0) this.turnReporter(!was);
  }

  /**
   * @sps session.AgentSession.start
   * @what Start the session for an effective runtime: spawn the CLI (optionally
   *       via a launch-args template with {prompt}) or open an API session.
   * @params {EffectiveRuntime} cfg - Merged runtime definition.
   * @params {string} initialPrompt - First prompt (sent via template, stdin, or API).
   * @params {(stream: string, text: string) => void} onOutput - Output chunks.
   * @params {(code: number | null) => void} [onExit] - Exit callback.
   * @params {string[]} [resumeArgs] - CLI resume args (from session-capabilities) spliced
   *       before the launch template so the CLI continues a prior session. Passing them
   *       never sends traffic by itself — only a non-empty initialPrompt does.
   * @params {boolean} [oneShot=false] - One-shot mode (loop/delegate sessions): API
   *       sessions fire onExit(0) after their reply (onExit(1) on error) and CLI
   *       sessions without a launch template close stdin after the prompt, so the
   *       session always ends instead of hanging open.
   * @sideEffects Spawns the runtime executable or prepares an API session.
   * @returns {boolean} True when the session started; false while the app is quitting.
   * @throws {Error} When a session is already running.
   */
  start(cfg: EffectiveRuntime, initialPrompt: string, onOutput: (stream: string, text: string) => void, onExit?: (code: number | null) => void, resumeArgs?: string[], oneShot = false): boolean {
    if (this.proc || this.apiMode) throw new Error('session already running');
    // App quit in progress: exit callbacks of stopped sessions (loops, relays)
    // must not launch fresh children that would outlive the app.
    if (AgentSession.closing) return false;
    this.cfg = cfg;
    this.oneShot = oneShot;
    this.onOutputCb = onOutput;
    this.onExitCb = onExit ?? null;

    if (cfg.api) {
      this.apiMode = true;
      onOutput('stdout', cfg.provider === 'anthropic'
        ? `[nexus] Anthropic Messages API session (model ${cfg.model ?? 'provider default'})\n`
        : cfg.agentTools && !oneShot ? `[nexus] ${cfg.id} is ready. It can ${agentAbilities(cfg.agentTools)}, with Strata's own tools.\n`
          : `[nexus] OpenAI-compatible API session on ${cfg.baseUrl}\n`);
      // Only an explicit, non-empty prompt triggers traffic — starting a
      // session never talks to the provider API on its own (owner directive).
      if (initialPrompt.trim()) {
        // One-shot API sessions end with their single turn (G5): the exit
        // callback fires when the reply lands, never from stop() alone.
        if (oneShot) this.apiTurn(initialPrompt, (code) => this.finishExit(code));
        else this.send(initialPrompt);
      } else if (oneShot) {
        // A one-shot session with nothing to do ends immediately.
        this.finishExit(0);
      }
      return true;
    }

    // CLI mode: launch-args template (e.g. claude -p "{prompt}") for headless one-shots,
    // otherwise interactive stdin. Skill context (setContext) is prepended to
    // the CLI prompt — but only when there is an actual prompt to attach it to,
    // so starting with an empty prompt never sends context-only traffic.
    // Resume args (e.g. claude --resume <id>) are spliced before the launch
    // template so the CLI continues a prior session; they never send traffic on
    // their own — only a non-empty prompt does. Per-turn spawning (below)
    // rebuilds the template per prompt via spawnCliTurn.
    if (this.chatOpts.permission !== 'auto') {
      // Owner Q1 (G8): each CLI manages its own permissions — Nexus does not
      // map the selector to CLI flags, and says so plainly.
      onOutput('stdout', `[nexus] permission '${this.chatOpts.permission}' is advisory for CLI runtimes; configure permissions inside the CLI itself (Claude Code's permission modes, Codex's sandbox/approvals, or that runtime's own mechanism).\n`);
    }
    // Owner report (2026-12-09): on this platform a spawned CLI gets pipes,
    // never a TTY — CLIs like claude wait on stdin, then fall into print mode
    // with empty input and die (exit 1) even though no Send ever happened.
    // Interactive CLI sessions therefore defer spawning: the first Send (and
    // each later one) runs one headless turn; the session itself stays alive.
    if (!oneShot) {
      this.cliPending = true;
      this.cliResume = [...(resumeArgs ?? [])];
      onOutput('stdout', resumeArgs?.length
        ? `[nexus] ${cfg.id} is ready and goes on with the earlier session.\n`
        : `[nexus] ${cfg.id} is ready. Every message starts a new conversation that knows only that message.\n`);
      return true;
    }
    this.spawnCliTurn(initialPrompt, this.templatedFor(initialPrompt), onOutput);
    return true;
  }

  /**
   * @sps session.AgentSession.startTools
   * @what Start the session as one tool-using turn (loops with tools on, and
   *       tasks given to Strata's agent): the runtime works in the workspace,
   *       its tool calls are reported as they happen, and its final message
   *       arrives through tools.onReply. The session ends with the turn:
   *       0 = finished, null = stopped, else failed.
   * @params {EffectiveRuntime} cfg - Merged runtime definition.
   * @params {string} prompt - The turn's prompt.
   * @params {ToolUse} tools - Driver, access level, and callbacks.
   * @params {(stream: string, text: string) => void} onOutput - Text the agent writes along the way.
   * @params {(code: number | null) => void} onExit - Exit callback.
   * @sideEffects Starts the runtime; it may read and change workspace files.
   * @returns {boolean} True when the session started; false while the app is quitting.
   * @throws {Error} When a session is already running.
   */
  startTools(cfg: EffectiveRuntime, prompt: string, tools: ToolUse, onOutput: (stream: string, text: string) => void, onExit: (code: number | null) => void): boolean {
    if (this.proc || this.apiMode || this.toolTurn) throw new Error('session already running');
    if (AgentSession.closing) return false;
    this.onExitCb = onExit;
    const turn = startToolTurn({
      cfg, driver: tools.driver, cwd: this.cwd, prompt, access: tools.access, title: tools.title,
      context: [tools.driver === 'api' ? permissionGuard(this.chatOpts.permission) : '', this.contextText].filter(Boolean).join('\n\n'),
      reasoning: this.chatOpts.reasoning !== 'off' ? this.chatOpts.reasoning : undefined,
      maxTokens: this.chatOpts.tokenLimit || undefined,
      onTool: tools.onTool,
      ask: tools.ask, askAll: this.chatOpts.permission === 'ask',
      // @sps session.AgentSession.startTools.onText
      // @what Show text the agent writes along the way; a CLI agent's message gets the line break its stream leaves out.
      // @params {string} text - The text.
      // @sideEffects Calls onOutput.
      // @returns {void}
      onText: (text) => onOutput('stdout', cfg.api ? text : text + '\n'),
      // @sps session.AgentSession.startTools.onNote
      // @what Show a driver's note (a failure and its reason, a mode difference) as an app message.
      // @params {string} text - The note.
      // @sideEffects Calls onOutput.
      // @returns {void}
      onNote: (text) => onOutput('stderr', `[nexus] ${text}\n`),
      // @sps session.AgentSession.startTools.onUsage
      // @what Pass token counts on to the session's usage reporter, when one is set.
      // @params {object} u - Token counts of one request or turn.
      // @sideEffects Calls the usage reporter.
      // @returns {void}
      onUsage: (u) => this.usageReporter?.(u),
    });
    this.toolTurn = turn;
    void turn.done.then(({ code, text }) => {
      this.toolTurn = null;
      if (code !== null) tools.onReply(text);
      this.finishExit(code);
    });
    return true;
  }

  /**
   * @sps session.AgentSession.spawnCliTurn
   * @what Spawn one headless CLI turn: launch template args (the prompt goes
   *       in the args when the template has {prompt}, otherwise on stdin),
   *       preceded by the chat's explicit resume args, if any (none for a
   *       fresh chat: every Send is a new CLI conversation with only its own
   *       prompt — no earlier context is carried). stdin is always closed. A synchronous spawn failure
   *       is reported like a failed start. One-shot children end the session;
   *       interactive children end the turn and drain the queued turns, if any.
   *       Events from an older turn's child never touch the current turn.
   * @params {string} prompt - The turn's prompt text (may be empty).
   * @params {boolean} templated - Whether the launch template produced args.
   * @params {(stream: string, text: string) => void} onOutput - Output reporter.
   * @params {TurnEnd} [onEnd] - Interactive turns only: fires once when this
   *       turn ends with its exit code and captured stdout (-1 and '' when the
   *       runtime could not start).
   * @sideEffects Spawns a child process; writes the prompt to its stdin; mutates proc/turn state.
   * @returns {void}
   */
  private spawnCliTurn(prompt: string, templated: boolean, onOutput: (stream: string, text: string) => void, onEnd?: TurnEnd): void {
    const cfg = this.cfg;
    if (!cfg) { if (onEnd) onEnd(-1, ''); return; }
    const target = resolveSpawnTarget(cfg.exe);
    const hasPrompt = !!prompt.trim();
    const cliPrompt = hasPrompt && this.contextText ? this.contextText + '\n\n' + prompt : prompt;
    const launchArgs = templated ? (cfg.launchArgs ?? []) : [];
    // A template with '{prompt}' carries the prompt as an argument; one
    // without it (e.g. `claude -p`) gets the prompt on stdin.
    const promptInArgs = launchArgs.some((a) => a.includes('{prompt}'));
    const templateArgs = launchArgs.map((a) => a.split('{prompt}').join(cliPrompt));
    const args = [...this.cliResume, ...templateArgs];
    const turn = ++this.turnSeq;
    this.countTurn(1);
    // Relay turns need the turn's reply: capture stdout (bounded) for onEnd.
    let captured = '';
    let ended = false;
    let settled = false;
    // @sps session.AgentSession.spawnCliTurn.endTurn
    // @what Fire the turn-end callback at most once (error and close can both arrive).
    // @params {number | null} code - Exit code to report.
    // @sideEffects Fires onEnd.
    // @returns {void}
    const endTurn = (code: number | null): void => {
      if (ended || !onEnd) return;
      ended = true;
      onEnd(code, captured);
    };
    // @sps session.AgentSession.spawnCliTurn.settle
    // @what Finish this turn exactly once (a failed start fires 'error' then
    // 'close'): report its own end, and — only while it is still the current
    // turn — clear the child handle, end
    // a one-shot session, or free the turn slot and drain the queue. A late
    // event from an older turn never clobbers a newer turn's state.
    // @params {number | null} code - Exit code (-1 when the runtime could not start).
    // @sideEffects Mutates proc/turn state; may fire the exit callback or spawn the next queued turn.
    // @returns {void}
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (turn !== this.turnSeq) { this.countTurn(-1); endTurn(code); return; }
      this.proc = null;
      if (this.oneShot) { this.finishExit(code); return; }
      // Interactive CLI: the turn ended; the session lives for the next Send.
      this.cliTurnBusy = false;
      endTurn(code);
      this.drainQueue(onOutput);
      this.countTurn(-1);
    };
    // G7 (sub-policy §3.2): CLI children get the allow-listed environment,
    // never the app's full environment (provider keys/tokens stay behind).
    // CLIs keep their own official logins via APPDATA/LOCALAPPDATA.
    let proc: ChildProcess;
    try {
      proc = spawn(target.cmd, [...target.argsPrefix, ...args], { cwd: this.cwd, shell: false, windowsHide: true, env: scopedChildEnv() });
    } catch (err) {
      // Spawning can throw synchronously (invalid argument, EINVAL for a
      // .cmd target): report it like a failed start instead of leaving the
      // turn slot busy forever.
      onOutput('stderr', `[nexus] runtime '${cfg.id}' failed to start: ${(err as Error).message}\n`);
      settle(-1);
      return;
    }
    this.proc = proc;
    proc.stdout?.on('data', (d: Buffer) => {
      const s = d.toString();
      if (onEnd) captured = (captured + s).slice(-200000);
      onOutput('stdout', s);
    });
    proc.stderr?.on('data', (d: Buffer) => onOutput('stderr', d.toString()));
    // Graceful degradation (D8): a missing/unrunnable CLI must not crash main.
    proc.on('error', (err: Error) => {
      onOutput('stderr', `[nexus] runtime '${cfg.id}' failed to start: ${err.message}\n`);
      settle(-1);
    });
    proc.on('close', (code) => settle(code));
    // A write after a failed start raises EPIPE on the stream; the 'error'
    // handler above already reports the failure.
    proc.stdin?.on('error', () => { /* reported via the process 'error' event */ });
    if (cliPrompt && !promptInArgs) proc.stdin?.write(cliPrompt + '\n');
    // Headless turns always close stdin: the turn is exactly one prompt, and
    // CLIs such as `claude -p` otherwise wait for more input (G5).
    proc.stdin?.end();
  }

  /**
   * @sps session.AgentSession.drainQueue
   * @what Start the next queued headless turn, if any and none is in flight.
   * @params {(stream: string, text: string) => void} onOutput - Output reporter.
   * @sideEffects May spawn the next turn; mutates queue/turn state.
   * @returns {void}
   */
  private drainQueue(onOutput: (stream: string, text: string) => void): void {
    if (this.cliTurnBusy || !this.cliPending) return;
    const next = this.cliQueue.shift();
    if (next === undefined) return;
    this.cliTurnBusy = true;
    this.spawnCliTurn(next.line, this.templatedFor(next.line), onOutput, next.onEnd);
  }

  /**
   * @sps session.AgentSession.templatedFor
   * @what Tell whether the launch template applies to a prompt (template
   *       present and prompt non-empty) — mirrors start()'s rule per turn.
   * @params {string} prompt - The turn's prompt text.
   * @sideEffects none
   * @returns {boolean} True when the launch template will be used.
   */
  private templatedFor(prompt: string): boolean {
    const cfg = this.cfg;
    return !!cfg && !!cfg.launchArgs?.length && !!prompt.trim();
  }

  /**
   * @sps session.AgentSession.finishExit
   * @what Fire the exit callback exactly once (one-shot sessions, close, and
   *       stop all funnel through here).
   * @params {number | null} code - Exit code to report (null when killed).
   * @sideEffects Fires and clears the stored exit callback.
   * @returns {void}
   */
  private finishExit(code: number | null): void {
    const cb = this.onExitCb;
    this.onExitCb = null;
    if (cb) cb(code);
  }

  /**
   * @sps session.AgentSession.send
   * @what Deliver one input line: a headless single-session CLI turn (spawned
   *       per Send, queued when one is in flight — owner 2026-12-09: no
   *       persistent CLI), stdin for legacy CLI children, or an API chat turn.
   *       Empty/whitespace-only lines are refused — no empty messages ever reach
   *       a provider API (owner directive: only the chat Send button communicates).
   * @params {string} line - Text line.
   * @sideEffects Writes to stdin, or sends an API chat completion.
   * @returns {boolean} True when delivered.
   */
  send(line: string): boolean {
    if (!line || !line.trim()) return false;
    if (this.apiMode && this.cfg) return this.apiTurn(line);
    // Owner directive (2026-12-09): no persistent CLI. Interactive CLI
    // sessions spawn one headless single-session turn per Send; a Send while a
    // turn is in flight queues behind it. The child dies with its turn — no
    // CLI connection is ever held open.
    if (this.cliPending) {
      if (this.cliTurnBusy) { this.cliQueue.push({ line }); return true; }
      const onOutput = this.onOutputCb;
      if (!onOutput) return false;
      this.cliTurnBusy = true;
      this.spawnCliTurn(line, this.templatedFor(line), onOutput);
      return true;
    }
    if (!this.proc || !this.proc.stdin) return false;
    this.proc.stdin.write(line + '\n');
    return true;
  }

  /**
   * @sps session.AgentSession.sendTurn
   * @what Deliver one input line as a turn whose end is observable (the relay
   *       needs the reply): an API chat turn or a headless CLI turn (queued
   *       behind an in-flight one). onEnd fires exactly once with the exit
   *       code (0 = reply landed) and the turn's stdout. Legacy stdin CLI
   *       children have no turn boundary and are refused. Empty lines are
   *       refused like send().
   * @params {string} line - Text line.
   * @params {TurnEnd} onEnd - Turn-end callback.
   * @sideEffects Sends an API chat completion or spawns/queues a CLI turn.
   * @returns {boolean} True when the turn was started or queued (onEnd will fire).
   */
  sendTurn(line: string, onEnd: TurnEnd): boolean {
    if (!line || !line.trim()) return false;
    if (this.apiMode && this.cfg) return this.apiTurn(line, undefined, onEnd);
    if (this.cliPending) {
      if (this.cliTurnBusy) { this.cliQueue.push({ line, onEnd }); return true; }
      const onOutput = this.onOutputCb;
      if (!onOutput) return false;
      this.cliTurnBusy = true;
      this.spawnCliTurn(line, this.templatedFor(line), onOutput, onEnd);
      return true;
    }
    return false;
  }

  /**
   * @sps session.AgentSession.apiTurn
   * @what Send one API chat turn: build the system guardrails + context, call
   *       the provider client, record the reply in history, and report output.
   *       G14: the reply streams (deltas are reported as they arrive, FOUNDATION
   *       §4.2); history is capped so long chats cannot exceed the context
   *       window; a failed turn rolls its user message back out of history;
   *       real token counts (when the API returns them) go to the usage
   *       reporter. Endpoints that do not stream fall back to one plain
   *       request — only when the streaming request produced nothing usable,
   *       so traffic is never duplicated. A chat with Strata goes to Strata's
   *       agent instead (agentTurn), unless Permissions says "Chat only".
   * @params {string} line - User text (must be non-empty).
   * @params {(code: number | null) => void} [onDone] - Runs when the turn resolves:
   *       0 when a reply landed, 1 on an empty/failed response or error. One-shot
   *       sessions use it to fire the exit callback with the honest outcome; the
   *       session is then closed so a later stop() cannot double-fire.
   * @params {TurnEnd} [onTurnEnd] - Interactive relay turns: fires once with 0
   *       and the reply when one landed, 1 and '' on failure; the session stays open.
   * @sideEffects Sends an API chat completion; mutates history.
   * @returns {boolean} True when the request was started.
   */
  private apiTurn(line: string, onDone?: (code: number | null) => void, onTurnEnd?: TurnEnd): boolean {
    const cfg = this.cfg;
    if (!cfg) return false;
    if (cfg.agentTools && !this.oneShot && this.chatOpts.permission !== 'chat') return this.agentTurn(cfg, line, onTurnEnd);
    const history = this.history;
    const onOutput = this.onOutputCb;
    const onUsage = this.usageReporter ?? undefined;
    const epoch = this.apiEpoch;
    this.countTurn(1);
    // @sps session.AgentSession.apiTurn.live
    // @what Tell whether this turn still belongs to a running session (stop() bumps the epoch).
    // @params none
    // @sideEffects none
    // @returns {boolean} False once the session was stopped after this turn began.
    const live = (): boolean => epoch === this.apiEpoch;
    // G14: cap the history; a failed turn must not leave the user message in
    // history (the next request would carry two user turns in a row).
    if (history.length >= HISTORY_CAP) history.splice(0, history.length - HISTORY_CAP + 1);
    // Providers (Anthropic in particular) reject a conversation that does
    // not start with a user message: trimming must not leave an assistant
    // reply at the front.
    while (history.length && history[0].role !== 'user') history.shift();
    const historyIdx = history.length;
    history.push({ role: 'user', content: line });
    const guard = permissionGuard(this.chatOpts.permission);
    const sys: ChatMessage[] = [];
    if (guard) sys.push({ role: 'system', content: guard });
    if (this.contextText) sys.push({ role: 'system', content: this.contextText });
    const msgs: ChatMessage[] = [...sys, ...history];
    const apiConfig = {
      baseUrl: cfg.baseUrl ?? '',
      model: cfg.model,
      reasoningEffort: this.chatOpts.reasoning !== 'off' ? this.chatOpts.reasoning : undefined,
      maxTokens: this.chatOpts.tokenLimit || undefined,
    };
    const anthropicConfig = {
      apiKey: this.anthropicAuth.apiKey ?? '',
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      maxTokens: this.chatOpts.tokenLimit || undefined,
    };
    // @sps session.AgentSession.apiTurn.onDelta
    // @what Forward one streamed content delta to the session output (dropped once the session was stopped).
    // @params {string} d - The delta text.
    // @sideEffects Forwards to the output callback when set.
    // @returns {void}
    const onDelta = (d: string): void => { if (onOutput && live()) onOutput('stdout', d); };
    // @sps session.AgentSession.apiTurn.finishTurn
    // @what Record a finished turn: the reply goes to history + output, a
    //       failed reply rolls the user message back out; one-shot sessions
    //       close here so a later stop() cannot double-fire. A turn whose
    //       session was stopped meanwhile only reports failure to onTurnEnd.
    // @params {string} reply - The reply text ('' = failure).
    // @sideEffects Mutates history; fires onDone; closes the session on failure paths.
    // @returns {void}
    const finishTurn = (reply: string): void => {
      this.countTurn(-1);
      if (!live()) {
        // Stopped mid-request: the reply is not shown or kept; a relay still
        // waiting on this turn learns it did not complete.
        if (onTurnEnd) onTurnEnd(1, '');
        return;
      }
      if (reply) {
        history.push({ role: 'assistant', content: reply });
        if (onOutput) onOutput('stdout', '\n');
      } else {
        history.length = historyIdx;
        if (onOutput) onOutput('stderr', '[nexus] empty or failed API response\n');
      }
      if (onTurnEnd) onTurnEnd(reply ? 0 : 1, reply ?? '');
      if (onDone) {
        const code = reply ? 0 : 1;
        this.apiMode = false;
        onDone(code);
      }
    };
    // @sps session.AgentSession.apiTurn.failTurn
    // @what Roll a failed turn back out of history and report the error (a stopped session's turn only reports failure to onTurnEnd).
    // @params {Error} e - The request error.
    // @sideEffects Mutates history; fires onDone; closes the session.
    // @returns {void}
    const failTurn = (e: Error): void => {
      this.countTurn(-1);
      if (!live()) { if (onTurnEnd) onTurnEnd(1, ''); return; }
      history.length = historyIdx;
      if (onOutput) onOutput('stderr', `[nexus] ${plainError(e.message, 'API error: ')}\n`);
      if (onTurnEnd) onTurnEnd(1, '');
      if (onDone) {
        this.apiMode = false;
        onDone(1);
      }
    };
    const streamRequest = cfg.provider === 'anthropic'
      ? anthropicMessagesStream(anthropicConfig, msgs, onDelta, undefined, onUsage)
      : chatCompletionStream(apiConfig, msgs, onDelta, undefined, onUsage);
    streamRequest
      .then((reply) => {
        if (reply) { finishTurn(reply); return; }
        // The stream produced nothing usable: retry once as a plain request
        // (endpoints that reject streaming answer non-200 here).
        const single = cfg.provider === 'anthropic'
          ? anthropicMessages(anthropicConfig, msgs, undefined, onUsage)
          : chatCompletion(apiConfig, msgs, undefined, onUsage);
        single.then(finishTurn).catch(failTurn);
      })
      .catch(failTurn);
    return true;
  }

  /**
   * @sps session.AgentSession.agentTurn
   * @what Send one message of a chat to Strata's own agent, which works with its tools in the workspace until it has an
   *       answer. The conversation goes on while the session is open. "Read only" lets it look but not change anything,
   *       "Ask first" puts every request to the owner, and with "Auto" only what ODC does not allow by itself
   *       (strata-agent requestProblem). Messages are answered one after another. A finished exchange is kept in the
   *       chat's history like any other, so that a change to "Chat only" goes on with the same conversation.
   * @params {EffectiveRuntime} cfg - The runtime.
   * @params {string} line - The message.
   * @params {TurnEnd} [onTurnEnd] - Fires once with 0 and the agent's report, or 1 and '' when the turn failed.
   * @sideEffects Starts Strata's agent, which may read and change files, run commands, and use the web; mutates history.
   * @returns {boolean} True: the turn was started, or waits for the one before it.
   */
  private agentTurn(cfg: EffectiveRuntime, line: string, onTurnEnd?: TurnEnd): boolean {
    const epoch = this.apiEpoch;
    const opts = this.chatOpts;
    this.agentChat ||= newConversation();
    this.countTurn(1);
    // @sps session.AgentSession.agentTurn.say
    // @what Show text in the chat, unless the session was stopped meanwhile.
    // @params {string} stream - 'stdout' or 'stderr'.
    // @params {string} text - The text.
    // @sideEffects Calls the output callback.
    // @returns {void}
    const say = (stream: string, text: string): void => { if (epoch === this.apiEpoch) this.onOutputCb?.(stream, text); };
    // @sps session.AgentSession.agentTurn.run
    // @what Run the turn and keep what was said.
    // @params none
    // @sideEffects As agentTurn.
    // @returns {Promise<string>} The agent's report, without local paths or secrets because it may travel on; '' when there is none.
    const run = async (): Promise<string> => {
      if (epoch !== this.apiEpoch) return '';
      const turn = startToolTurn({
        cfg, driver: 'strata', cwd: this.cwd, prompt: line, title: '', conversation: this.agentChat, history: [...this.history],
        context: this.agentBriefed ? '' : this.contextText,
        access: opts.permission === 'read' ? 'read' : 'write',
        askAll: opts.permission === 'ask', ask: this.agentWork?.ask,
        reasoning: opts.reasoning !== 'off' ? opts.reasoning : undefined,
        // @sps session.AgentSession.agentTurn.onTool
        // @what Pass a tool event on to the chat.
        // @params {ToolEvent} e - The event.
        // @sideEffects Calls the chat's callback.
        // @returns {void}
        onTool: (e) => this.agentWork?.onTool(e),
        // @sps session.AgentSession.agentTurn.onText
        // @what Show what the agent writes.
        // @params {string} text - The text.
        // @sideEffects Calls the output callback.
        // @returns {void}
        onText: (text) => say('stdout', text),
        // @sps session.AgentSession.agentTurn.onNote
        // @what Show a note about the turn as an app message.
        // @params {string} text - The note.
        // @sideEffects Calls the output callback.
        // @returns {void}
        onNote: (text) => say('stderr', `[nexus] ${text}\n`),
        // @sps session.AgentSession.agentTurn.onUsage
        // @what Pass the turn's token counts on to the usage reporter, when one is set.
        // @params {object} u - Token counts.
        // @sideEffects Calls the usage reporter.
        // @returns {void}
        onUsage: (u) => this.usageReporter?.(u),
      });
      this.toolTurn = turn;
      const { code, text } = await turn.done;
      this.toolTurn = null;
      if (code !== 0 || epoch !== this.apiEpoch) return '';
      this.agentBriefed = true;
      if (!text) { say('stderr', '[nexus] the agent finished without an answer\n'); return ''; }
      say('stdout', '\n');
      const report = safeForModel(text, this.cwd);
      this.history.push({ role: 'user', content: line }, { role: 'assistant', content: report });
      if (this.history.length > HISTORY_CAP) this.history.splice(0, this.history.length - HISTORY_CAP);
      return report;
    };
    this.agentDone = this.agentDone.then(run).then((report) => {
      this.countTurn(-1);
      if (onTurnEnd) onTurnEnd(report ? 0 : 1, report);
    });
    return true;
  }

  /**
   * @sps session.AgentSession.stop
   * @params none
   * @what End the session: close the API session, end an interactive CLI
   *       session (kill any in-flight turn, drop queued turns — a dropped
   *       relay turn's callback fires with -1 and ''), stop a tool-using turn
   *       (its request, commands, and process tree), or kill a one-shot CLI child.
   *       A chat's conversation with Strata's agent is stopped and dropped there.
   * @sideEffects Kills the child process; tells Strata; fires the exit callback and dropped turns' callbacks.
   * @returns {boolean} True when a session was terminated.
   */
  stop(): boolean {
    if (this.toolTurn && !this.apiMode) {
      this.toolTurn.stop();
      return true;
    }
    if (this.apiMode) {
      this.apiMode = false;
      this.apiEpoch += 1;
      // A turn at work ends its conversation itself.
      if (this.toolTurn) this.toolTurn.stop();
      else if (this.agentChat) stopStrata(this.cfg?.baseUrl ?? '', this.agentChat);
      this.cfg = null;
      this.history = [];
      this.onOutputCb = null;
      this.finishExit(0);
      return true;
    }
    // Owner directive (2026-12-09): stopping an interactive CLI session ends
    // it outright — kill any in-flight turn, drop queued turns, fire exit once.
    if (this.cliPending) {
      this.cliPending = false;
      const dropped = this.cliQueue;
      this.cliQueue = [];
      this.cliTurnBusy = false;
      const proc = this.proc;
      this.proc = null;
      if (proc) killProcessTree(proc);
      this.onOutputCb = null;
      this.finishExit(0);
      // Queued relay turns never ran: tell their callers so a relay waiting
      // on a report-back turn finishes instead of hanging.
      for (const q of dropped) if (q.onEnd) q.onEnd(-1, '');
      return true;
    }
    if (!this.proc) return false;
    killProcessTree(this.proc);
    this.proc = null;
    return true;
  }
}
