/**
 * concurrency.ts — Per-agent concurrency limits (FOUNDATION.MD D7 / Constraint 8): counting live sessions and keeping
 * the configured ceilings in bounds. The defaults, 2 operations and 1 subagent per agent, live in core/settings.ts.
 */

/**
 * @sps concurrency.countActive
 * @what Count bindings in a session-binding map whose session id is still live.
 * @params {Map<number, string>} map - Session bindings (sid → node or source node).
 * @params {string} key - Node/source key to count.
 * @params {(id: number) => boolean} live - Liveness test for a session id.
 * @sideEffects none
 * @returns {number} How many live sessions are bound to key.
 */
export function countActive(map: Map<number, string>, key: string, live: (id: number) => boolean): number {
  let n = 0;
  for (const [sid, bound] of map) if (bound === key && live(sid)) n++;
  return n;
}

/**
 * @sps concurrency.clampCeiling
 * @what Coerce a configured ceiling to a sane integer within [min, max].
 * @params {unknown} value - Raw configured value.
 * @params {number} fallback - Value to use when invalid.
 * @params {number} [min=1] - Lower bound.
 * @params {number} [max=8] - Upper bound.
 * @sideEffects none
 * @returns {number} Integer within [min, max], else fallback.
 */
export function clampCeiling(value: unknown, fallback: number, min = 1, max = 8): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value;
  return fallback;
}