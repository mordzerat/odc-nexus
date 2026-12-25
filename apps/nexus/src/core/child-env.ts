/**
 * child-env.ts — Scoped environment for spawned children (G4/G7).
 * Sub-policy §3.2: a child process must not inherit the app's whole
 * environment (provider keys and tokens set as environment variables are
 * secrets). Children get an explicit allow-list instead. This is the single
 * builder shared by every spawn point in the app (agent sessions, test runs,
 * git commands).
 */

/** Environment variables every CLI runtime legitimately needs (official logins included). */
export const CHILD_ENV_ALLOWLIST: string[] = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'LANG',
  'TERM',
  'COMSPEC',
  'windir',
];

/**
 * @sps childEnv.scopedChildEnv
 * @what Build the child environment from the allow-list plus explicitly
 *       requested extras. Anything not named (API keys, tokens, any credential
 *       held as an environment variable) is dropped.
 * @params {Record<string, string>} [extras={}] - Variables the caller explicitly adds (e.g. ELECTRON_RUN_AS_NODE, or a runtime's named variables).
 * @sideEffects none
 * @returns {NodeJS.ProcessEnv} Environment map for spawn.
 */
export function scopedChildEnv(extras: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    // Windows environment variable names are case-insensitive; match the
    // process env key by name so a differently-cased OS key is still found.
    const key = Object.keys(process.env).find((k) => k.toUpperCase() === name.toUpperCase());
    if (key !== undefined && process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [k, v] of Object.entries(extras)) env[k] = v;
  return env;
}