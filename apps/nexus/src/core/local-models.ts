/**
 * local-models.ts — Finding the model servers that run on this computer (owner
 * 2026-12-25). Only this computer is asked, and only for its list of models: at
 * the ports such servers use by default, at the addresses the owner entered, and
 * at the port the Strata app wrote down when its usual one was taken.
 */
import * as fs from 'fs';
import * as path from 'path';
import { EffectiveRuntime, RUNTIMES } from './runtime-registry';

/** A server on this computer that answered with its models. */
export interface LocalServer {
  /** The runtime it is, or the id it gets when the owner chooses it. */
  id: string;
  name: string;
  baseUrl: string;
  models: string[];
}

/** Asks one address for its models; an empty list when no model server answers there. */
export type ModelQuery = (baseUrl: string) => Promise<string[]>;

/** Programs that serve models with an OpenAI-style address, and the port each uses by default. */
const USUAL_PORTS: Array<{ id: string; name: string; port: number }> = [
  { id: 'ollama-api', name: 'Ollama', port: 11434 },
  { id: 'lm-studio', name: 'LM Studio', port: 1234 },
  { id: 'llama-cpp', name: 'llama.cpp', port: 8080 },
  { id: 'vllm', name: 'vLLM', port: 8000 },
  { id: 'jan', name: 'Jan', port: 1337 },
  { id: 'koboldcpp', name: 'KoboldCpp', port: 5001 },
  { id: 'text-webui', name: 'Text Generation WebUI', port: 5000 },
  { id: 'gpt4all', name: 'GPT4All', port: 4891 },
];

/** Names of the built-in servers; port 8080 is shared by several programs. */
const BUILTIN_NAMES: Record<string, string> = { 'strata-api': 'Strata', 'maya-api': 'Server on port 8080 (Maya, llama.cpp)' };

/** How long one address may take to answer the search. */
const ANSWER_MS = 3000;

/**
 * @sps localModels.askModels
 * @what Ask one address for its models, with a short time limit.
 * @params {string} baseUrl - The server's address, ending in /v1.
 * @sideEffects Makes one HTTP request through the API client.
 * @returns {Promise<string[]>} Model ids; empty when no model server answers.
 */
export async function askModels(baseUrl: string): Promise<string[]> {
  // Lazy require: tests stand in for the client's exports.
  const client = require('./openai-client') as typeof import('./openai-client');
  return client.listModels({ baseUrl }, (url, init) => client.defaultTransport(url, { ...init, timeoutMs: ANSWER_MS }));
}

/**
 * @sps localModels.onThisComputer
 * @what Tell whether an address points to this computer itself.
 * @params {string | undefined} url - The address.
 * @sideEffects none
 * @returns {boolean} True for loopback addresses.
 */
export function onThisComputer(url: string | undefined): boolean {
  try { return /^(?:localhost|(?:.+\.)?localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(new URL(url ?? '').hostname); } catch { return false; }
}

/**
 * @sps localModels.strataPort
 * @what Read the port the Strata app moved to when its usual one was taken. The app keeps that number in the user's application data folder; nothing else is read there.
 * @params {string | undefined} [dir] - The application data folder (injectable for tests).
 * @sideEffects Reads one small file.
 * @returns {number} The port; 0 when there is none.
 */
export function strataPort(dir: string | undefined = process.env.LOCALAPPDATA): number {
  if (!dir) return 0;
  try {
    const note = JSON.parse(fs.readFileSync(path.join(dir, 'Strata', 'shell-fallback-port.json'), 'utf8')) as { port?: unknown } | null;
    const port = note?.port;
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch { return 0; }
}

/**
 * @sps localModels.findStrata
 * @what Find the address at which Strata answers on this computer: the one the owner entered comes first, then its usual one, then the port it moved to.
 * @params {string | undefined} entered - The address in the owner's settings.
 * @params {ModelQuery} [ask] - Asks one address for its models.
 * @params {number} [port] - The port the Strata app wrote down; 0 for none.
 * @sideEffects Runs the queries at the same time; reads Strata's note by default.
 * @returns {Promise<string>} The address; '' when Strata answers nowhere.
 */
export async function findStrata(entered: string | undefined, ask: ModelQuery = askModels, port: number = strataPort()): Promise<string> {
  const usual = RUNTIMES.find((r) => r.id === 'strata-api')?.baseUrl;
  const places = [...new Set([entered, usual, port ? `http://127.0.0.1:${port}/v1` : undefined])].filter((u): u is string => !!u);
  const up = await Promise.all(places.map((url) => ask(url).then((models) => models.length > 0, () => false)));
  return places[up.indexOf(true)] ?? '';
}

/**
 * @sps localModels.findLocalServers
 * @what List the servers on this computer that have a model an agent can run on. Models that only make embeddings or rank texts are left out.
 * @params {EffectiveRuntime[]} runtimes - The runtimes ODC knows; a server that is one of them keeps its id.
 * @params {ModelQuery} [ask] - Asks one address for its models.
 * @sideEffects Runs the queries at the same time.
 * @returns {Promise<LocalServer[]>} The servers that answered: known runtimes first, then the usual programs.
 */
export async function findLocalServers(runtimes: EffectiveRuntime[], ask: ModelQuery = askModels): Promise<LocalServer[]> {
  const places = new Map<string, { id: string; name: string; baseUrl: string }>();
  for (const r of runtimes) {
    if (!r.api || r.provider === 'anthropic' || !r.baseUrl || !onThisComputer(r.baseUrl)) continue;
    const url = new URL(r.baseUrl);
    if (!places.has(url.port)) places.set(url.port, { id: r.id, name: BUILTIN_NAMES[r.id] ?? r.id, baseUrl: r.baseUrl });
  }
  for (const u of USUAL_PORTS) {
    if (places.has(String(u.port))) continue;
    // A runtime of that name elsewhere, for example on another computer, stays what it is.
    const taken = runtimes.some((r) => r.id === u.id);
    places.set(String(u.port), { id: taken ? u.id + '-local' : u.id, name: u.name, baseUrl: `http://127.0.0.1:${u.port}/v1` });
  }
  const found = await Promise.all([...places.values()].map(async (p) => {
    const models = await ask(p.baseUrl).catch(() => [] as string[]);
    return { ...p, models: models.filter((m) => !/embed|rerank/i.test(m)) };
  }));
  return found.filter((s) => s.models.length > 0);
}
