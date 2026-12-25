/**
 * strata-agent.ts — Strata's own agent, used from ODC (owner 2026-12-25:
 * "Strata can do everything including web search use tools, use the pc").
 * The Strata app offers programs on this computer the agent its own chats use,
 * at the address of its models: it searches the web, opens pages, reads and
 * changes files, and runs commands, with the tools the owner switched on in
 * Strata (Settings, Tools).
 *
 * ODC never uses Strata's full-access mode. Strata asks before anything that
 * changes things or goes out, and ODC answers: requestProblem decides what
 * needs the owner. Everything ODC sends stays on this computer; what the agent
 * then looks up on the web is Strata's own traffic and is not filtered by ODC.
 * Addresses and frames verified against Strata 0.2.41 on 2026-12-25.
 */
import * as path from 'path';
import { randomUUID } from 'crypto';
import { AgentResult, AgentSinks, ToolState, relativizeRoot, tidyDetail } from './agent-events';
import { assertSendable } from './egress';
import type { ChatMessage } from './openai-client';
import { onThisComputer } from './local-models';
import { holdsSecrets, resolveInside } from './workspace-tools';

/** Something Strata's agent wants to do. */
export interface StrataCard {
  id: string;
  /** Strata's name of the tool. */
  name: string;
  args: Record<string, unknown>;
  /** What it acts on: the command, file, page, or search words. */
  target: string;
  /** Strata's sentence about it. */
  why: string;
}

/** Questions of the agent to the person it works for. */
export interface StrataQuestions {
  callId: string;
  items: Array<{ id: string; question: string; detail: string; options: string[] }>;
}

/** Who hears what a turn does. */
export interface StrataSinks extends AgentSinks {
  /** Strata waits for a yes or no to this. */
  onRequest: (card: StrataCard) => void;
  /** The agent waits for answers. */
  onQuestions: (q: StrataQuestions) => void;
  /** This turn runs without the agent and its tools; the reason in Strata's words. */
  onWithoutTools: (why: string) => void;
}

/** How long Strata may take to say what its agent can do. */
const ANSWER_MS = 3000;
/** Strata sends a sign of life every few seconds, also while it waits for an answer. */
const SILENCE_MS = 5 * 60 * 1000;

/** Strata's own tool servers. Every other connected tool is one the owner added there. */
const OWN_SERVERS = /^mcp__(?:strata-(?:visual-browser|memory|instructions)|browser)__/;

/** What a tool is called in the timeline. */
const TOOL_WORDS: Record<string, string> = { web_search: 'web search', web_fetch: 'web page', pwsh: 'command', bash: 'command', todo_write: 'to-do list' };

/** Commands that need the owner's yes, wherever they work. */
const NEEDS_OWNER: Array<[RegExp, string]> = [
  [/\b(?:format-volume|clear-disk|initialize-disk|remove-partition|diskpart|bcdedit|vssadmin|wbadmin)\b|\bformat(?:\.com)?\s+[a-z]:/i, 'it changes a whole drive'],
  [/\b(?:shutdown|restart-computer|stop-computer|logoff)\b/i, 'it shuts this computer down'],
  [/\breg(?:\.exe)?\s+(?:add|delete|import|restore)\b|\b(?:new|set|remove|rename|clear)-item(?:property)?\b[^\n]*\b(?:hklm|hkcu|registry::)|\b(?:schtasks|netsh|icacls|takeown|sc\.exe|set-executionpolicy|set-mppreference|(?:register|unregister)-scheduledtask|(?:new|set|remove)-service)\b/i, 'it changes settings of this computer'],
  [/\b(?:net(?:\.exe)?\s+(?:user|localgroup)|(?:new|set|remove|disable|enable)-localuser|add-localgroupmember)\b/i, 'it changes user accounts'],
  [/-verb\s+['"]?runas\b|\b(?:sudo|runas)\s/i, 'it wants administrator rights'],
  [/\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)\b|\b(?:npm|pnpm|yarn)\b[^\n;|&]*\s(?:-g|--global)\b|\b(?:install|update|uninstall)-(?:module|package)\b|\bmsiexec\b/i, 'it installs or removes software on this computer'],
  [/\btaskkill\b[^\n]*\/im\b|\b(?:stop-process|kill)\b[^\n]*\s-n(?:ame)?\b|\bget-process\b[^\n]*\|\s*(?:stop-process|kill)\b|\b(?:pkill|killall)\b/i, 'it closes programs by their name'],
  [/\bgit\b[^\n;|&]*\spush\b|\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+(?:pr|release|repo|issue|gist)\s+(?:create|edit|delete|merge|comment)\b|\bsend-mailmessage\b/i, 'it publishes or sends something'],
  [/^(?![\s\S]*\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))[\s\S]*\b(?:curl|wget|irm|iwr|invoke-(?:webrequest|restmethod))\b[^\n]*\s(?:-X\s*['"]?(?:post|put|patch|delete)|-method\s+['"]?(?:post|put|patch|delete)|--request|-d|--data[\w-]*|-F|--form|-T|--upload-file|-body|-infile)\b/i, 'it sends data to the web'],
  [/\b(?:iex|invoke-expression)\b|\s-e(?:nc|ncodedcommand)\s|\b(?:curl|wget|irm|iwr|invoke-(?:webrequest|restmethod))\b[^\n]*\|\s*(?:(?:ba|da|z)?sh|pwsh|powershell|cmd|python3?|node|perl|ruby)\b(?=\s*(?:$|[-;|&\n"']))/i, 'it runs code that cannot be seen here'],
];
/** Commands that delete, move, or write. */
const CHANGES = /(?:^|[\s;|&({"'])(?:(?:rm|del|erase|rd|rmdir|ri|remove-item|mv|move|mi|move-item|ren|rename-item|cp|copy|cpi|copy-item|robocopy|xcopy|ni|new-item|mkdir|md|sc|set-content|ac|add-content|clear-content|out-file|tee-object|tee)(?=\s|$)|git\s+(?:-C\b|reset|clean|checkout|switch|restore|rm|commit|merge|rebase|pull|init|clone))|::(?:write|append|delete|move|copy|create)\w*\(|(?<![=\d])>{1,2}(?!\s*(?:\$null|nul|\/dev\/null|&\d))/i;
/** Spellings of a place outside the project, once the project's own path is gone from the text. The folder for temporary files is no such place. */
const ELSEWHERE = /(?:^|[\s"'`(=,>])(?:[a-z]:[\\/]|\\\\|~(?=[\\/\s]|$)|\/(?:[a-z]|home|root|users|etc|usr|var|mnt|media|opt|srv|run|boot)\/)|\$(?:\{?env:(?!te?mp\b)\w|home\b)|%(?!te?mp%)\w+%|(?:^|[\s"'`(=,>\\/])\.\.(?=[\\/\s"'`]|$)|\[(?:system\.)?environment\]::/i;

/**
 * @sps strataAgent.address
 * @what Build an address of the Strata app from the address of its models. ODC uses the app's own functions on this computer only.
 * @params {string} baseUrl - The models' address, ending in /v1.
 * @params {string} route - The path below the app's address.
 * @sideEffects none
 * @returns {string} The full address.
 * @throws {Error} When the address belongs to another computer.
 */
function address(baseUrl: string, route: string): string {
  if (!onThisComputer(baseUrl)) throw new Error("Strata's own agent can only be used on the computer it runs on");
  return new URL(baseUrl).origin + route;
}

/**
 * @sps strataAgent.client
 * @params none
 * @what Load the API client when it is needed, so that tests can stand in for its functions.
 * @sideEffects none
 * @returns {object} The client module.
 */
function client(): typeof import('./openai-client') {
  return require('./openai-client') as typeof import('./openai-client');
}

/**
 * @sps strataAgent.agentTools
 * @what Ask Strata whether its agent can be used and which of its tool groups the owner switched on there.
 * @params {string} baseUrl - The models' address.
 * @sideEffects Asks the Strata app on this computer twice.
 * @returns {Promise<string[] | undefined>} The groups' ids (shell, files, search, fetch, …), none when there is no agent to use; undefined when Strata did not answer in time.
 */
export async function agentTools(baseUrl: string): Promise<string[] | undefined> {
  try {
    const [status, tools] = await Promise.all(['status', 'tools'].map((what) => client().defaultTransport(address(baseUrl, '/api/agent/' + what),
      { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: ANSWER_MS })));
    if (!status.code || !tools.code) return undefined;
    if (status.code !== 200 || tools.code !== 200) return [];
    const state = JSON.parse(status.body)?.state;
    if (typeof state !== 'string' || state === 'unavailable') return [];
    const groups = JSON.parse(tools.body)?.groups;
    return (Array.isArray(groups) ? groups : []).filter((g: any) => g?.enabled === true).map((g: any) => String(g.id));
  } catch { return undefined; }
}

/**
 * @sps strataAgent.newConversation
 * @params none
 * @what Make a name for a new conversation with Strata's agent.
 * @sideEffects none
 * @returns {string} The name.
 */
export function newConversation(): string {
  return 'odc-' + randomUUID();
}

/**
 * @sps strataAgent.post
 * @what Send one small request to the Strata app.
 * @params {string} baseUrl - The models' address.
 * @params {string} route - What to do.
 * @params {object} body - The request.
 * @sideEffects Makes one HTTP request on this computer.
 * @returns {Promise<string>} What went wrong, in Strata's words; '' when it worked.
 */
async function post(baseUrl: string, route: string, body: object): Promise<string> {
  const r = await client().defaultTransport(address(baseUrl, route), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.code === 200 ? '' : client().errorText(baseUrl, r);
}

/**
 * @sps strataAgent.useFolder
 * @what Tell Strata in which folder a conversation works. This is the only request that carries a local path; it never leaves this computer (address).
 * @params {string} baseUrl - The models' address.
 * @params {string} conversation - The conversation.
 * @params {string} dir - Absolute folder.
 * @sideEffects Strata keeps the folder for the conversation.
 * @returns {Promise<void>} Resolves when Strata uses the folder.
 * @throws {Error} When Strata cannot work in it.
 */
export async function useFolder(baseUrl: string, conversation: string, dir: string): Promise<void> {
  const problem = await post(baseUrl, '/api/chat/folder', { sessionId: conversation, path: dir });
  if (problem) throw new Error('Strata cannot work in this folder: ' + problem);
}

/**
 * @sps strataAgent.answerRequest
 * @what Say yes or no to something the agent wants to do. An answer that comes too late is ignored.
 * @params {string} baseUrl - The models' address.
 * @params {string} conversation - The conversation.
 * @params {string} id - The tool call.
 * @params {boolean} yes - The answer.
 * @sideEffects Lets the agent do it, or not.
 * @returns {Promise<void>} Resolves when Strata has the answer.
 */
export async function answerRequest(baseUrl: string, conversation: string, id: string, yes: boolean): Promise<void> {
  await post(baseUrl, '/api/chat/approval', { sessionId: conversation, toolId: id, decision: yes ? 'approve' : 'deny' });
}

/**
 * @sps strataAgent.answerQuestions
 * @what Send the answers to the agent's questions; without answers the questions are skipped.
 * @params {string} baseUrl - The models' address.
 * @params {string} conversation - The conversation.
 * @params {StrataQuestions} q - The questions.
 * @params {string[]} answers - One answer each: an offered option or own words; '' skips all of them.
 * @sideEffects Lets the agent go on.
 * @returns {Promise<void>} Resolves when Strata has the answers.
 */
export async function answerQuestions(baseUrl: string, conversation: string, q: StrataQuestions, answers: string[]): Promise<void> {
  const body = { sessionId: conversation, callId: q.callId, skip: answers.some((a) => !a),
    answers: q.items.map((x, i) => (x.options.includes(answers[i]) ? { id: x.id, selected: [answers[i]] } : { id: x.id, selected: [], custom: answers[i] })) };
  assertSendable(client().payloadTexts(body));
  await post(baseUrl, '/api/chat/answer', body);
}

/**
 * @sps strataAgent.stopTurn
 * @what Stop what the agent is doing in a conversation. Closing the connection alone would let it go on.
 * @params {string} baseUrl - The models' address.
 * @params {string} conversation - The conversation.
 * @sideEffects Ends the turn in Strata.
 * @returns {Promise<void>} Resolves when the turn has ended.
 */
export async function stopTurn(baseUrl: string, conversation: string): Promise<void> {
  await post(baseUrl, '/api/chat/stop', { sessionId: conversation });
}

/**
 * @sps strataAgent.forget
 * @what Let Strata drop a conversation ODC no longer needs, with its folder.
 * @params {string} baseUrl - The models' address.
 * @params {string} conversation - The conversation.
 * @sideEffects Removes the conversation from Strata's lists.
 * @returns {Promise<void>} Resolves when it is gone.
 */
export async function forget(baseUrl: string, conversation: string): Promise<void> {
  await post(baseUrl, '/api/agent/chat/forget', { chatId: conversation });
  await post(baseUrl, '/api/chat/folder', { sessionId: conversation, path: null });
}

/**
 * @sps strataAgent.runTurn
 * @what Send one message to Strata's agent and receive what it does, as it happens.
 * @params {string} baseUrl - The models' address.
 * @params {{sessionId: string, message: string, mode: 'plan' | 'manual', thinking?: string, history?: ChatMessage[]}} body - The message; 'plan' changes nothing, 'manual' asks before every change. Strata reads the history only when it does not know the conversation.
 * @params {(chunk: string) => void} onChunk - Receives the stream (StrataStream.push).
 * @params {AbortSignal} signal - Closes the connection; the turn itself ends only with stopTurn.
 * @sideEffects Starts the agent, which works on its own from here.
 * @returns {Promise<string>} Why the stream ended early; '' when it ended normally.
 * @throws {Error} When the message contains a secret or a local path (egress filter).
 */
export async function runTurn(baseUrl: string, body: { sessionId: string; message: string; mode: 'plan' | 'manual'; thinking?: string; history?: ChatMessage[] }, onChunk: (chunk: string) => void, signal: AbortSignal): Promise<string> {
  assertSendable(client().payloadTexts(body));
  const r = await client().defaultStreamTransport(address(baseUrl, '/api/chat/stream'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal, idleMs: SILENCE_MS }, onChunk);
  return r.code === 200 ? '' : client().errorText(baseUrl, r);
}

/**
 * @sps strataAgent.requestProblem
 * @what Decide whether something the agent wants to do needs the owner's yes, and say why. Inside the project it works freely,
 *       also on the web; deleting, moving, or writing elsewhere, publishing, administrator rights, and changes to the
 *       computer itself need the owner, and so does a tool the owner connected in Strata, because Nexus cannot tell what it
 *       does. This catches mistakes; it is not a sandbox: a command runs with the owner's rights and can hide what it does.
 * @params {StrataCard} card - What it wants to do.
 * @params {string} root - Absolute project folder.
 * @sideEffects Reads link targets from the filesystem.
 * @returns {string} The reason, as the end of a sentence; '' when ODC may say yes.
 */
export function requestProblem(card: StrataCard, root: string): string {
  if (card.name === 'write' || card.name === 'edit') {
    const file = String(card.args.file_path ?? card.args.path ?? '');
    const rel = path.relative(root, path.resolve(root, file));
    if (!file || path.isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel)) return 'the file is outside the project';
    if (/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(rel)) return "it changes the project's version history";
    try { return holdsSecrets(resolveInside(root, rel).rel) ? 'the file usually holds credentials' : ''; } catch { return 'the file is outside the project'; }
  }
  if (card.name === 'pwsh' || card.name === 'bash') {
    const command = relativizeRoot(String(card.args.command ?? card.target), root);
    const rule = NEEDS_OWNER.find(([re]) => re.test(command));
    if (rule) return rule[1];
    if (!CHANGES.test(command)) return '';
    if (/(?:^|[\s"'`\\/])\.git(?=[\\/\s"'`]|$)/i.test(command)) return "it changes the project's version history";
    if (/(?:^|[\s"'`\\/=>])\.env(?:\.(?!example\b|sample\b|template\b)\w+)?(?=[\s"'`;|&)]|$)/i.test(command)) return 'the file usually holds credentials';
    return ELSEWHERE.test(command) ? 'it may change something outside the project' : '';
  }
  if (/administrator/i.test(card.name)) return 'it wants administrator rights';
  if (/upload/i.test(card.name)) return 'it sends a file from this computer to a web page';
  if (card.name.startsWith('mcp__') && !OWN_SERVERS.test(card.name)) return 'it is a tool you connected in Strata, and Nexus cannot tell what it does';
  return '';
}

/**
 * @sps strataAgent.requestText
 * @what Write out what the owner is asked to allow: the whole command, the file with the text that goes in or out, else what the tool acts on.
 * @params {StrataCard} card - What the agent wants to do.
 * @params {string} root - Absolute project folder (paths are shown relative to it).
 * @sideEffects none
 * @returns {string} The text; a very long one ends with a note that it was shortened.
 */
export function requestText(card: StrataCard, root: string): string {
  const a = card.args;
  // @sps strataAgent.requestText.lines
  // @what Mark every line of a file's text as added or removed.
  // @params {unknown} text - The text.
  // @params {string} mark - The mark in front of a line.
  // @sideEffects none
  // @returns {string[]} The lines ([] without text).
  const lines = (text: unknown, mark: string): string[] => (typeof text === 'string' && text ? text.split('\n').map((l) => mark + l) : []);
  const text = typeof a.command === 'string' ? a.command
    : typeof a.file_path === 'string' ? [a.file_path, ...lines(a.old_string, '- '), ...lines(a.new_string, '+ '), ...lines(a.content, '+ ')].join('\n')
      : card.target;
  const shown = relativizeRoot(text, root);
  return shown.length > 8000 ? shown.slice(0, 8000) + `\n… (${shown.length - 8000} more characters)` : shown;
}

/**
 * @sps strataAgent.toolWord
 * @what Name a tool of Strata for the timeline.
 * @params {string} name - Strata's name.
 * @sideEffects none
 * @returns {string} The word.
 */
function toolWord(name: string): string {
  return TOOL_WORDS[name] ?? name.split('__').pop()!.replace(/_/g, ' ');
}

/**
 * @sps strataAgent.StrataStream
 * @what Read the frames of one turn: text, tool calls, requests, questions, and how it ended. Frames it does not know are ignored.
 */
export class StrataStream {
  /** How the turn ended; null while it runs, or when the stream ended without saying so. */
  result: AgentResult | null = null;
  /** True when somebody stopped the turn in Strata. */
  stopped = false;
  private buf = '';
  /** The text since the last tool call: at the end of the turn, the report. */
  private text = '';
  private before = '';
  private parted = false;
  private states = new Map<string, ToolState>();
  private asked = new Set<string>();
  private refused = new Map<string, string>();

  /**
   * @sps strataAgent.StrataStream.constructor
   * @what Bind the reader to its callbacks.
   * @params {StrataSinks} sinks - Where events go.
   * @params {string} root - Absolute project folder (details are shown relative to it).
   * @sideEffects none
   */
  constructor(private sinks: StrataSinks, private root: string) { }

  /**
   * @sps strataAgent.StrataStream.push
   * @what Read one chunk; an unfinished last line waits for more.
   * @params {string} chunk - Raw text.
   * @sideEffects Calls the sinks; may set result.
   * @returns {void}
   */
  push(chunk: string): void {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    for (const l of lines) this.line(l);
  }

  /**
   * @sps strataAgent.StrataStream.refuse
   * @what Keep why a request was refused, for the timeline.
   * @params {string} id - The tool call.
   * @params {string} why - The reason.
   * @sideEffects Mutates the reasons.
   * @returns {void}
   */
  refuse(id: string, why: string): void {
    this.refused.set(id, why);
  }

  /**
   * @sps strataAgent.StrataStream.line
   * @what Handle one frame.
   * @params {string} raw - One line of JSON.
   * @sideEffects Calls the sinks; mutates the reader's state; may set result.
   * @returns {void}
   */
  private line(raw: string): void {
    let f: any;
    try { f = JSON.parse(raw); } catch { return; }
    if (!f || typeof f !== 'object') return;
    if (f.type === 'delta' && typeof f.text === 'string') {
      // Lines the app itself adds, for example that it shortened a long chat.
      if (f.own) { if (f.text.trim()) this.sinks.onNote(f.text.trim()); return; }
      if (this.parted) {
        this.parted = false;
        if (this.text.trim()) { this.before = this.text; this.sinks.onText('\n\n'); }
        this.text = '';
      }
      this.text += f.text;
      this.sinks.onText(f.text);
    } else if (f.type === 'agent-tool' && f.tool?.id) this.tool(f.tool);
    else if (f.type === 'agent-question' && Array.isArray(f.questions) && f.questions.length) {
      this.sinks.onQuestions({ callId: String(f.callId ?? ''), items: f.questions.map((q: any) => ({
        id: String(q?.id ?? ''), question: String(q?.question ?? ''), detail: String(q?.detail ?? ''),
        options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => String(o?.label ?? '')).filter(Boolean),
      })) });
    } else if (f.type === 'notice' && /^agent-(?:skipped|unavailable)$/.test(String(f.code))) this.sinks.onWithoutTools(String(f.message ?? ''));
    else if (f.type === 'notice' && f.message) this.sinks.onNote(String(f.message));
    else if (f.type === 'error') this.end(false, String(f.message ?? 'the turn failed'), f);
    else if (f.type === 'done') {
      this.stopped = f.cancelled === true;
      if (f.finishReason === 'length') this.sinks.onNote('Strata stopped at its length limit, so the answer may be cut short.');
      this.end(!this.stopped, this.stopped ? 'stopped' : '', f);
    }
  }

  /**
   * @sps strataAgent.StrataStream.end
   * @what Keep how the turn ended.
   * @params {boolean} ok - Whether it finished.
   * @params {string} error - Why it did not.
   * @params {any} f - The last frame, with the token counts.
   * @sideEffects Sets result.
   * @returns {void}
   */
  private end(ok: boolean, error: string, f: any): void {
    const prompt = Number(f.tokensIn) || 0;
    const completion = Number(f.tokensOut) || 0;
    this.result = { text: (this.text.trim() ? this.text : this.before).trim(), ok, error, usage: prompt || completion ? { prompt, completion, total: prompt + completion } : null };
  }

  /**
   * @sps strataAgent.StrataStream.tool
   * @what Handle one tool card: Strata sends it again whenever something about it changes.
   * @params {any} t - The card.
   * @sideEffects Calls onTool when its state is new, and onRequest once when Strata waits for an answer.
   * @returns {void}
   */
  private tool(t: any): void {
    const card: StrataCard = { id: String(t.id), name: String(t.name ?? 'tool'), args: t.args && typeof t.args === 'object' ? t.args : {}, target: String(t.target ?? ''), why: String(t.effect ?? '') };
    const states: Record<string, ToolState> = { running: 'running', proposed: 'running', done: 'ok', error: 'failed', denied: 'denied' };
    const now = states[String(t.state)];
    if (!now) return;
    this.parted = true;
    const was = this.states.get(card.id);
    if (now !== was && !(now === 'running' && was)) {
      this.states.set(card.id, now);
      const what = tidyDetail(typeof card.args.command === 'string' ? card.args.command : card.target, this.root);
      const why = now === 'denied' ? this.refused.get(card.id) : '';
      this.sinks.onTool({ id: card.id, tool: toolWord(card.name), detail: what + (why ? ` (refused: ${why})` : ''), state: now });
    }
    if (t.state === 'proposed' && !this.asked.has(card.id)) {
      this.asked.add(card.id);
      this.sinks.onRequest(card);
    }
  }
}
