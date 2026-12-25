/**
 * anthropic-client.ts — Anthropic Messages API client (the way opencode and
 * the Claude Code harness talk to Claude: POST /v1/messages with x-api-key
 * and anthropic-version headers). Request bodies pass the egress chokepoint;
 * the API key lives only in request headers and is never logged.
 */
import { ChatMessage, Transport, defaultTransport, StreamTransport, defaultStreamTransport, TokenUsage } from './openai-client';
import { assertSendable } from './egress';

/** Anthropic endpoint configuration. Auth is an API key only (owner policy: no subscription-token reuse). */
export interface AnthropicConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
}

const DEFAULT_BASE = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';

/**
 * @sps anthropicClient.anthropicMessages
 * @what Send a chat request to the Anthropic Messages API with API-key auth and return the reply text.
 * @params {AnthropicConfig} config - API key, optional base URL/model, max tokens.
 * @params {ChatMessage[]} messages - Conversation messages (system messages are lifted to `system`).
 * @params {Transport} [transport=defaultTransport] - Transport (injectable for tests).
 * @params {(usage: TokenUsage) => void} [onUsage] - Called with real token counts when the response carries them.
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<string>} Assistant reply text ('' on failure).
 * @throws {Error} When the egress chokepoint blocks the request body.
 */
export async function anthropicMessages(config: AnthropicConfig, messages: ChatMessage[], transport: Transport = defaultTransport, onUsage?: (usage: TokenUsage) => void): Promise<string> {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  const convo = messages.filter((m) => m.role !== 'system');
  const body = JSON.stringify({
    model: config.model,
    max_tokens: config.maxTokens ?? 4096,
    ...(system ? { system } : {}),
    messages: convo,
  });
  assertSendable(body);
  const url = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '') + '/v1/messages';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': API_VERSION,
    'x-api-key': config.apiKey,
  };
  const res = await transport(url, { method: 'POST', headers, body });
  if (res.code !== 200) return '';
  try {
    const parsed = JSON.parse(res.body) as { content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
    if (onUsage && parsed.usage) {
      const prompt = Number(parsed.usage.input_tokens) || 0;
      const completion = Number(parsed.usage.output_tokens) || 0;
      if (prompt || completion) onUsage({ prompt, completion, total: prompt + completion });
    }
    return (parsed.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  } catch {
    return '';
  }
}

/**
 * @sps anthropicClient.anthropicSseLineDelta
 * @what Extract the text delta from one SSE line of an Anthropic Messages
 *       stream (`content_block_delta` events). Pure: line in, delta out.
 * @params {string} line - One raw SSE line (already stripped of trailing CR).
 * @sideEffects none
 * @returns {string | null} The delta text, or null for non-data/other lines.
 */
export function anthropicSseLineDelta(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const data = trimmed.slice(5).trim();
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as { type?: string; delta?: { text?: string } };
    if (parsed.type === 'content_block_delta' && typeof parsed.delta?.text === 'string' && parsed.delta.text.length) {
      return parsed.delta.text;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * @sps anthropicClient.anthropicSseLineUsage
 * @what Read real token counts from one SSE line of an Anthropic Messages
 *       stream (usage rides on `message_start` and `message_delta` events).
 *       Pure: line in, counts out.
 * @params {string} line - One raw SSE line (already stripped of trailing CR).
 * @sideEffects none
 * @returns {TokenUsage | null} The counts, or null when this line carries none.
 */
export function anthropicSseLineUsage(line: string): TokenUsage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const data = trimmed.slice(5).trim();
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as { usage?: { input_tokens?: number; output_tokens?: number } };
    if (!parsed.usage) return null;
    const prompt = Number(parsed.usage.input_tokens) || 0;
    const completion = Number(parsed.usage.output_tokens) || 0;
    if (!prompt && !completion) return null;
    return { prompt, completion, total: prompt + completion };
  } catch {
    return null;
  }
}

/**
 * @sps anthropicClient.anthropicMessagesStream
 * @what Send a streaming chat request to the Anthropic Messages API: content
 *       deltas are delivered to onDelta as they arrive (FOUNDATION §4.2).
 * @params {AnthropicConfig} config - API key, optional base URL/model, max tokens.
 * @params {ChatMessage[]} messages - Conversation messages (system messages are lifted to `system`).
 * @params {(text: string) => void} onDelta - Called with each content delta.
 * @params {StreamTransport} [transport=defaultStreamTransport] - Streaming transport (injectable for tests).
 * @params {(usage: TokenUsage) => void} [onUsage] - Called with real token counts when the stream carries them.
 * @sideEffects Runs the transport (network request by default).
 * @returns {Promise<string>} The full reply text ('' when nothing streamed).
 * @throws {Error} When the egress chokepoint blocks the request body.
 */
export async function anthropicMessagesStream(config: AnthropicConfig, messages: ChatMessage[], onDelta: (text: string) => void, transport: StreamTransport = defaultStreamTransport, onUsage?: (usage: TokenUsage) => void): Promise<string> {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  const convo = messages.filter((m) => m.role !== 'system');
  const body = JSON.stringify({
    model: config.model,
    max_tokens: config.maxTokens ?? 4096,
    stream: true,
    ...(system ? { system } : {}),
    messages: convo,
  });
  assertSendable(body);
  const url = (config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '') + '/v1/messages';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': API_VERSION,
    'x-api-key': config.apiKey,
    accept: 'text/event-stream',
  };
  let full = '';
  let lineBuf = '';
  let usageSeen = false;
  let sawAnyData = false;
  // @sps anthropicClient.anthropicMessagesStream.handleLine
  // @what Consume one complete SSE line: emit its delta, capture its usage.
  // @params {string} line - Complete line (no trailing newline).
  // @sideEffects May append to full, call onDelta/onUsage.
  // @returns {void}
  const handleLine = (line: string): void => {
    if (line.trim().startsWith('data:')) sawAnyData = true;
    const delta = anthropicSseLineDelta(line);
    if (delta) { full += delta; onDelta(delta); }
    if (!usageSeen && onUsage) {
      const usage = anthropicSseLineUsage(line);
      if (usage) { usageSeen = true; onUsage(usage); }
    }
  };
  const res = await transport(url, { method: 'POST', headers, body }, (text) => {
    lineBuf += text;
    let nl = lineBuf.indexOf('\n');
    while (nl >= 0) {
      const line = lineBuf.slice(0, nl);
      lineBuf = lineBuf.slice(nl + 1);
      nl = lineBuf.indexOf('\n');
      handleLine(line);
    }
  });
  if (lineBuf) handleLine(lineBuf);
  if (res.code !== 200) return '';
  if (sawAnyData) return full;
  // 200 but not an SSE stream: parse the body as a plain Messages response.
  try {
    const parsed = JSON.parse(res.body) as { content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
    if (onUsage && parsed.usage) {
      const prompt = Number(parsed.usage.input_tokens) || 0;
      const completion = Number(parsed.usage.output_tokens) || 0;
      if (prompt || completion) onUsage({ prompt, completion, total: prompt + completion });
    }
    return (parsed.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  } catch {
    return '';
  }
}