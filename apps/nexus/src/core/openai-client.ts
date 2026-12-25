/**
 * openai-client.ts — Minimal OpenAI-compatible chat client for local and
 * remote provider endpoints (e.g. the Strata service at 127.0.0.1).
 *
 * Security (apps/nexus/SECURITY.md §3): every outbound request body passes
 * the egress chokepoint before transmission — including loopback endpoints,
 * as defense in depth. Loopback traffic never leaves the machine.
 */
import * as http from 'http';
import * as https from 'https';
import { assertSendable } from './egress';

/** One chat message in OpenAI shape. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Provider endpoint configuration. */
export interface ApiConfig {
  baseUrl: string;
  model?: string;
  /** Reasoning effort hint (e.g. low/high); omitted when undefined. */
  reasoningEffort?: string;
  /** Maximum output tokens; omitted when undefined. */
  maxTokens?: number;
}

/** Injectable transport so tests never make real requests. */
export type Transport = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string;
}) => Promise<{ code: number; body: string }>;

/** Injectable streaming transport: body chunks arrive as they are received. */
export type StreamTransport = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string;
  /** Ends the request early (Stop). */
  signal?: AbortSignal;
  /** Longest silence before giving up (default 120000 ms). */
  idleMs?: number;
}, onChunk: (text: string) => void) => Promise<{ code: number; body: string }>;

/** Real token counts as returned by the provider APIs (R4: CLI stays an estimate). */
export interface TokenUsage {
  prompt: number;
  completion: number;
  total: number;
}

/**
 * @sps openaiClient.defaultTransport
 * @what Perform an HTTP(S) request with the node stdlib and resolve status + body.
 * @params {string} url - Absolute http(s) URL.
 * @params {{method: string, headers: Record<string, string>, body?: string, timeoutMs?: number}} init - Request descriptor; it gives up after timeoutMs without an answer (two minutes by default).
 * @sideEffects Opens a network connection to the target host.
 * @returns {Promise<{code: number, body: string}>} Response status and body.
 * @throws {Error} On non-http(s) protocols.
 */
export function defaultTransport(url: string, init: {
  method: string; headers: Record<string, string>; body?: string; timeoutMs?: number;
}): Promise<{ code: number; body: string }> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : (url.startsWith('http:') ? http : null);
    if (!mod) { reject(new Error('unsupported protocol')); return; }
    const req = mod.request(url, { method: init.method, headers: init.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { body += d; });
      res.on('end', () => resolve({ code: res.statusCode ?? 0, body }));
    });
    req.on('error', (e: Error) => resolve({ code: 0, body: e.message }));
    req.setTimeout(init.timeoutMs ?? 120000, () => { req.destroy(new Error('timeout')); });
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * @sps openaiClient.endpoint
 * @what Join a base URL and path safely (single slash, no duplication).
 * @params {string} baseUrl - Provider base URL (e.g. http://127.0.0.1:47831/v1).
 * @params {string} path - Path segment (e.g. 'models').
 * @sideEffects none
 * @returns {string} Joined absolute URL.
 */
export function endpoint(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

/**
 * @sps openaiClient.listModels
 * @what Query a provider's /models endpoint and extract model ids.
 * @params {ApiConfig} config - Provider endpoint configuration.
 * @params {Transport} [transport=defaultTransport] - Transport (injectable for tests).
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<string[]>} Model ids (empty on failure).
 */
export async function listModels(config: ApiConfig, transport: Transport = defaultTransport): Promise<string[]> {
  const res = await transport(endpoint(config.baseUrl, 'models'), { method: 'GET', headers: { accept: 'application/json' } });
  if (res.code !== 200) return [];
  try {
    const parsed = JSON.parse(res.body) as { data?: Array<{ id?: string }> };
    return (parsed.data ?? []).map((m) => m.id ?? '').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * @sps openaiClient.defaultStreamTransport
 * @what Perform a streaming HTTP(S) request with the node stdlib: every body
 *       chunk is delivered to onChunk as it arrives (SSE parsing happens in
 *       chatCompletionStream) and the full body is also accumulated. An
 *       aborted or failed request resolves with code 0 and the reason.
 * @params {string} url - Absolute http(s) URL.
 * @params {{method: string, headers: Record<string, string>, body?: string, signal?: AbortSignal, idleMs?: number}} init - Request descriptor.
 * @params {(text: string) => void} onChunk - Called with each received body chunk.
 * @sideEffects Opens a network connection to the target host.
 * @returns {Promise<{code: number, body: string}>} Response status and the full body.
 * @throws {Error} On non-http(s) protocols.
 */
export function defaultStreamTransport(url: string, init: {
  method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; idleMs?: number;
}, onChunk: (text: string) => void): Promise<{ code: number; body: string }> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : (url.startsWith('http:') ? http : null);
    if (!mod) { reject(new Error('unsupported protocol')); return; }
    const req = mod.request(url, { method: init.method, headers: init.headers, signal: init.signal }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { body += d; onChunk(d); });
      res.on('end', () => resolve({ code: res.statusCode ?? 0, body }));
      // A connection lost mid-reply never reaches 'end'; the first settle wins.
      res.on('error', (e: Error) => resolve({ code: 0, body: e.message }));
    });
    req.on('error', (e: Error) => resolve({ code: 0, body: e.message }));
    req.setTimeout(init.idleMs ?? 120000, () => { req.destroy(new Error('timeout')); });
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * @sps openaiClient.extractUsage
 * @what Read real token counts from a parsed completion response (`usage`
 *       field), if the provider returned them (R4: only API sessions report
 *       real counts; CLI sessions keep estimates).
 * @params {unknown} parsed - Parsed response body.
 * @sideEffects none
 * @returns {TokenUsage | null} The counts, or null when absent/invalid.
 */
export function extractUsage(parsed: unknown): TokenUsage | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const u = (parsed as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } }).usage;
  if (!u || typeof u !== 'object') return null;
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  const total = Number(u.total_tokens) || (prompt + completion);
  if (!prompt && !completion && !total) return null;
  return { prompt, completion, total };
}

/**
 * @sps openaiClient.sseLineDelta
 * @what Extract the content delta from one SSE line of an OpenAI-style chat
 *       stream. Pure: line in, delta out — no state, no I/O.
 * @params {string} line - One raw SSE line (already stripped of trailing CR).
 * @sideEffects none
 * @returns {string | null} The delta text, or null for comments, keep-alives,
 *   `[DONE]`, non-data lines, and unparsable payloads.
 */
export function sseLineDelta(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return null;
  const data = trimmed.slice(5).trim();
  if (!data || data === '[DONE]') return null;
  try {
    const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
    const delta = parsed.choices?.[0]?.delta?.content;
    return typeof delta === 'string' && delta.length ? delta : null;
  } catch {
    return null;
  }
}

/**
 * @sps openaiClient.sseLineUsage
 * @what Read real token counts from one SSE line of an OpenAI-style stream
 *       (the final chunk carries `usage` when include_usage was requested).
 *       Pure: line in, counts out — no state, no I/O.
 * @params {string} line - One raw SSE line (already stripped of trailing CR).
 * @sideEffects none
 * @returns {TokenUsage | null} The counts, or null when this line carries none.
 */
export function sseLineUsage(line: string): TokenUsage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const data = trimmed.slice(5).trim();
  if (!data || data === '[DONE]') return null;
  try {
    return extractUsage(JSON.parse(data));
  } catch {
    return null;
  }
}

/**
 * @sps openaiClient.chatCompletion
 * @what Send a chat completion request through the egress chokepoint and return the reply text.
 * @params {ApiConfig} config - Provider endpoint configuration.
 * @params {ChatMessage[]} messages - Conversation messages.
 * @params {Transport} [transport=defaultTransport] - Transport (injectable for tests).
 * @params {(usage: TokenUsage) => void} [onUsage] - Called with real token counts when the response carries them.
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<string>} Assistant reply text ('' on failure).
 * @throws {Error} When the egress chokepoint blocks the request body.
 */
export async function chatCompletion(config: ApiConfig, messages: ChatMessage[], transport: Transport = defaultTransport, onUsage?: (usage: TokenUsage) => void): Promise<string> {
  const bodyObj: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: false,
  };
  if (config.reasoningEffort) bodyObj.reasoning_effort = config.reasoningEffort;
  if (config.maxTokens) bodyObj.max_tokens = config.maxTokens;
  const body = JSON.stringify(bodyObj);
  assertSendable(body);
  const res = await transport(endpoint(config.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body,
  });
  if (res.code !== 200) return '';
  try {
    const parsed = JSON.parse(res.body) as { choices?: Array<{ message?: { content?: string } }> };
    const usage = extractUsage(parsed);
    if (usage && onUsage) onUsage(usage);
    return parsed.choices?.[0]?.message?.content ?? '';
  } catch {
    return '';
  }
}

/**
 * @sps openaiClient.chatCompletionStream
 * @what Send a streaming chat completion request through the egress chokepoint:
 *       content deltas are delivered to onDelta as they arrive (FOUNDATION
 *       §4.2 streaming for Quick Chat). When the endpoint does not stream
 *       (non-200 or no deltas), the caller falls back to chatCompletion.
 * @params {ApiConfig} config - Provider endpoint configuration.
 * @params {ChatMessage[]} messages - Conversation messages.
 * @params {(text: string) => void} onDelta - Called with each content delta.
 * @params {StreamTransport} [transport=defaultStreamTransport] - Streaming transport (injectable for tests).
 * @params {(usage: TokenUsage) => void} [onUsage] - Called with real token counts when the final chunk carries them.
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<string>} The full reply text ('' when nothing streamed).
 * @throws {Error} When the egress chokepoint blocks the request body.
 */
export async function chatCompletionStream(config: ApiConfig, messages: ChatMessage[], onDelta: (text: string) => void, transport: StreamTransport = defaultStreamTransport, onUsage?: (usage: TokenUsage) => void): Promise<string> {
  const bodyObj: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (config.reasoningEffort) bodyObj.reasoning_effort = config.reasoningEffort;
  if (config.maxTokens) bodyObj.max_tokens = config.maxTokens;
  const body = JSON.stringify(bodyObj);
  assertSendable(body);
  let full = '';
  let lineBuf = '';
  let usageSeen = false;
  let sawAnyData = false;
  // @sps openaiClient.chatCompletionStream.handleLine
  // @what Consume one complete SSE line: emit its delta, capture its usage.
  // @params {string} line - Complete line (no trailing newline).
  // @sideEffects May append to full, call onDelta/onUsage.
  // @returns {void}
  const handleLine = (line: string): void => {
    if (line.trim().startsWith('data:')) sawAnyData = true;
    const delta = sseLineDelta(line);
    if (delta) { full += delta; onDelta(delta); }
    if (!usageSeen && onUsage) {
      const usage = sseLineUsage(line);
      if (usage) { usageSeen = true; onUsage(usage); }
    }
  };
  const res = await transport(endpoint(config.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body,
  }, (text) => {
    lineBuf += text;
    let nl = lineBuf.indexOf('\n');
    while (nl >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      nl = lineBuf.indexOf('\n');
      handleLine(line);
    }
  });
  // Any trailing line without a final newline still counts.
  if (lineBuf) handleLine(lineBuf);
  if (res.code !== 200) return '';
  if (sawAnyData) return full;
  // 200 but not an SSE stream: some endpoints answer a stream request with a
  // plain completion — parse it as one instead of failing the caller.
  try {
    const parsed = JSON.parse(res.body) as { choices?: Array<{ message?: { content?: string } }> };
    const usage = extractUsage(parsed);
    if (usage && onUsage) onUsage(usage);
    return parsed.choices?.[0]?.message?.content ?? '';
  } catch {
    return '';
  }
}

/** One tool call as the model requested it (OpenAI function format). */
export interface ToolCallMsg {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** Conversation messages of a tool-using turn. */
export type ToolChatMessage = ChatMessage
  | { role: 'assistant'; content: string | null; tool_calls: ToolCallMsg[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** One model step: its text and the tool calls it wants run (none = finished). */
export interface ToolStep { text: string; calls: ToolCallMsg[] }

/** Silence allowed in a tool step: a local model may read a long prompt for minutes before its first token. */
const TOOL_STEP_IDLE_MS = 10 * 60 * 1000;

/**
 * @sps openaiClient.payloadTexts
 * @what List every text of a tool request in the form the model reads it, for
 *       the egress filter. Scanning the encoded body instead would read the
 *       escape in ordinary code (a one-letter key before a quoted value) as a
 *       Windows drive path and block source files. A field is listed with
 *       its name, so a credential named by its field is still recognised.
 * @params {unknown} value - Request body, or a part of it.
 * @params {string[]} [out=[]] - Collected texts.
 * @sideEffects Appends to out.
 * @returns {string[]} Every string of the value, fields as `name: "text"`; tool-call arguments are decoded first when they are JSON.
 */
export function payloadTexts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) payloadTexts(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      let inner: unknown = v;
      if (k === 'arguments' && typeof v === 'string') { try { inner = JSON.parse(v); } catch { /* scanned as plain text */ } }
      if (typeof inner === 'string') out.push(`${k}: "${inner}"`);
      else { out.push(k); payloadTexts(inner, out); }
    }
  }
  return out;
}

/**
 * @sps openaiClient.errorText
 * @what Turn a failed response into one readable line.
 * @params {string} url - Request URL.
 * @params {{code: number, body: string}} res - The response (code 0 = no answer).
 * @sideEffects none
 * @returns {string} The message.
 */
export function errorText(url: string, res: { code: number; body: string }): string {
  const where = new URL(url).host;
  if (!res.code) return `no answer from ${where} (${res.body || 'connection failed'}); is the server running, and is its address right in Settings?`;
  let detail = res.body.trim().slice(0, 300);
  try {
    const err = (JSON.parse(res.body) as { error?: string | { message?: string } }).error;
    detail = (typeof err === 'string' ? err : err?.message) ?? detail;
  } catch { /* not JSON: keep the text */ }
  return `${where} answered HTTP ${res.code}: ${detail}`;
}

/**
 * @sps openaiClient.chatToolStep
 * @what Ask the model for its next step in a tool-using turn: text and tool
 *       calls stream in and are collected. The request passes the egress
 *       chokepoint (payloadTexts). Unlike the chat functions, a failure is
 *       thrown with its reason.
 * @params {ApiConfig} config - Provider endpoint configuration.
 * @params {ToolChatMessage[]} messages - Conversation so far.
 * @params {object[]} tools - Tool definitions ([] = none offered).
 * @params {(text: string) => void} onDelta - Called with each text delta.
 * @params {{signal?: AbortSignal, onUsage?: (usage: TokenUsage) => void, transport?: StreamTransport}} [opts={}] - Abort signal, usage sink, transport (injectable for tests).
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<ToolStep>} The model's text and requested calls.
 * @throws {Error} When the egress chokepoint blocks the request, the endpoint does not answer, or it answers with an error.
 */
export async function chatToolStep(config: ApiConfig, messages: ToolChatMessage[], tools: object[], onDelta: (text: string) => void, opts: { signal?: AbortSignal; onUsage?: (usage: TokenUsage) => void; transport?: StreamTransport } = {}): Promise<ToolStep> {
  const bodyObj: Record<string, unknown> = { model: config.model, messages, stream: true, stream_options: { include_usage: true } };
  if (tools.length) bodyObj.tools = tools;
  if (config.reasoningEffort) bodyObj.reasoning_effort = config.reasoningEffort;
  if (config.maxTokens) bodyObj.max_tokens = config.maxTokens;
  assertSendable(payloadTexts(bodyObj));
  const step: ToolStep = { text: '', calls: [] };
  const byIndex = new Map<number, ToolCallMsg>();
  let buf = '';
  let streamed = false;
  let failure = '';
  // @sps openaiClient.chatToolStep.take
  // @what Merge one message or delta into the step (tool calls arrive in pieces, keyed by index).
  // @params {any} part - The delta, or a whole message.
  // @sideEffects Mutates step and byIndex; calls onDelta.
  // @returns {void}
  const take = (part: any): void => {
    if (typeof part?.content === 'string' && part.content) { step.text += part.content; onDelta(part.content); }
    (Array.isArray(part?.tool_calls) ? part.tool_calls : []).forEach((t: any, i: number) => {
      const at = typeof t.index === 'number' ? t.index : i;
      let c = byIndex.get(at);
      if (!c) { c = { id: `call_${messages.length}_${at}`, type: 'function', function: { name: '', arguments: '' } }; byIndex.set(at, c); step.calls.push(c); }
      if (t.id) c.id = String(t.id);
      if (t.function?.name) c.function.name = String(t.function.name);
      if (t.function?.arguments) c.function.arguments += typeof t.function.arguments === 'string' ? t.function.arguments : JSON.stringify(t.function.arguments);
    });
  };
  // @sps openaiClient.chatToolStep.line
  // @what Handle one server-sent line.
  // @params {string} raw - The line.
  // @sideEffects Mutates step; may call onUsage; records a mid-stream error.
  // @returns {void}
  const line = (raw: string): void => {
    const t = raw.trim();
    if (!t.startsWith('data:')) return;
    streamed = true;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j: any;
    try { j = JSON.parse(data); } catch { return; }
    if (j.error) { failure = typeof j.error === 'string' ? j.error : String(j.error.message ?? 'the server reported an error'); return; }
    const usage = extractUsage(j);
    if (usage && opts.onUsage) opts.onUsage(usage);
    take(j.choices?.[0]?.delta);
  };
  const url = endpoint(config.baseUrl, 'chat/completions');
  const res = await (opts.transport ?? defaultStreamTransport)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(bodyObj),
    signal: opts.signal,
    idleMs: TOOL_STEP_IDLE_MS,
  }, (text) => {
    buf += text;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const l of lines) line(l);
  });
  line(buf);
  if (res.code !== 200) throw new Error(errorText(url, res));
  if (failure) throw new Error(failure);
  if (!streamed) {
    // Some endpoints answer a stream request with one plain completion.
    let j: any;
    try { j = JSON.parse(res.body); } catch { throw new Error(`${new URL(url).host} sent a reply ODC could not read`); }
    const usage = extractUsage(j);
    if (usage && opts.onUsage) opts.onUsage(usage);
    take(j.choices?.[0]?.message);
  }
  return step;
}

/**
 * @sps openaiClient.modelContext
 * @what Read the context window (tokens) the endpoint reports for a model, so a tool-using turn can keep its history inside it.
 * @params {ApiConfig} config - Provider endpoint configuration (no model = the first listed).
 * @params {Transport} [transport=defaultTransport] - Transport (injectable for tests).
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<number>} The window, or 0 when the endpoint does not say.
 */
export async function modelContext(config: ApiConfig, transport: Transport = defaultTransport): Promise<number> {
  const res = await transport(endpoint(config.baseUrl, 'models'), { method: 'GET', headers: { accept: 'application/json' } });
  if (res.code !== 200) return 0;
  try {
    const rows = (JSON.parse(res.body) as { data?: Array<{ id?: string; context_length?: number; max_model_len?: number; meta?: { n_ctx?: number } }> }).data ?? [];
    const m = rows.find((r) => r.id === config.model) ?? rows[0];
    return Number(m?.context_length ?? m?.max_model_len ?? m?.meta?.n_ctx) || 0;
  } catch {
    return 0;
  }
}
