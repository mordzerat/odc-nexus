/**
 * limits-presets.ts — Named limit presets for the Relay & pipeline limits
 * (owner 2026-12-11, refined to context-sized tiers): low / medium / high /
 * ultra / mega. Each preset is sized so the worst-case relayed prompt FITS a
 * target model context window: low fits 32k, medium 128k, high 512k, ultra
 * 1M, mega 2M tokens. Sizing rule (owner-approved): ~4 characters per token,
 * 60% of the target window reserved for carried text (the rest stays for the
 * model's own system prompt, node prompts, and output), which yields the
 * multipliers 1x / 8x / 32x / 64x / 128x over the built-in defaults.
 * LOW is exactly the built-in default set (RELAY_LIMITS + SECTION_CAPS +
 * RELAY_CAPS) — its worst-case child prompt (~41k chars ≈ 10k tokens) fits
 * 32k with room to spare. Presets are starting points — every value stays
 * individually editable in Settings, and the store clamps whatever is saved.
 * Pure functions; no I/O, no state.
 */
import { RELAY_LIMITS, RelayLimits, RELAY_LIMIT_KEYS } from './relay';
import { SECTION_CAPS, RELAY_CAPS, PipelineCaps, PIPELINE_SECTION_KEYS, PIPELINE_RELAY_KEYS } from './pipeline';

/** The preset names, in ascending order. */
export type LimitPresetName = 'low' | 'medium' | 'high' | 'ultra' | 'mega';

/** Every preset name (the settings UI iterates this list). */
export const LIMIT_PRESET_NAMES: LimitPresetName[] = ['low', 'medium', 'high', 'ultra', 'mega'];

/**
 * The context window each preset is sized for, in tokens. A preset's caps are
 * chosen so the worst-case carried text fits this window under the sizing
 * rule (4 chars/token, 60% reservation); the UI labels each preset with it.
 */
export const LIMIT_PRESET_CONTEXT: Record<LimitPresetName, number> = {
  low: 32000, medium: 128000, high: 512000, ultra: 1000000, mega: 2000000,
};

/** Character-cap multiplier per preset (low = the built-in defaults, 1x). */
const PRESET_MULTIPLIERS: Record<LimitPresetName, number> = { low: 1, medium: 8, high: 32, ultra: 64, mega: 128 };

/** Relay-depth bound per preset (MAX_DEPTH is a count, not a character cap). */
const PRESET_DEPTH: Record<LimitPresetName, number> = { low: RELAY_LIMITS.MAX_DEPTH, medium: 12, high: 20, ultra: 32, mega: 48 };

/** One full preset: the relay limit set and the pipeline cap set. */
export interface LimitPreset {
  relay: RelayLimits;
  pipeline: PipelineCaps;
}

/**
 * @sps limitsPresets.limitPreset
 * @what Build one named preset: the built-in defaults scaled by the preset's
 *       context-sized multiplier (MAX_DEPTH uses its own per-preset bound).
 *       Deterministic; low is exactly the default set by construction
 *       (multiplier 1).
 * @params {LimitPresetName} name - The preset name.
 * @sideEffects none
 * @returns {LimitPreset} The preset's relay limits and pipeline caps.
 */
export function limitPreset(name: LimitPresetName): LimitPreset {
  const mult = PRESET_MULTIPLIERS[name] ?? 1;
  const relay = { ...RELAY_LIMITS, MAX_DEPTH: PRESET_DEPTH[name] ?? RELAY_LIMITS.MAX_DEPTH } as RelayLimits;
  for (const key of RELAY_LIMIT_KEYS) {
    if (key === 'MAX_DEPTH') continue;
    relay[key] = RELAY_LIMITS[key] * mult;
  }
  const sections = { SUMMARY: SECTION_CAPS.SUMMARY, DATA: SECTION_CAPS.DATA, STATE_CHANGES: SECTION_CAPS.STATE_CHANGES } as PipelineCaps['sections'];
  for (const key of PIPELINE_SECTION_KEYS) sections[key] = SECTION_CAPS[key] * mult;
  const pkg = {
    INSTRUCTIONS: RELAY_CAPS.INSTRUCTIONS, PLAN: RELAY_CAPS.PLAN, STATE: RELAY_CAPS.STATE,
    RELAY: RELAY_CAPS.RELAY, RETRIEVAL: RELAY_CAPS.RETRIEVAL, PACKAGE: RELAY_CAPS.PACKAGE,
  } as PipelineCaps['relay'];
  for (const key of PIPELINE_RELAY_KEYS) pkg[key] = RELAY_CAPS[key] * mult;
  return { relay, pipeline: { sections, relay: pkg } };
}

/**
 * @sps limitsPresets.allLimitPresets
 * @what Build every preset (low, medium, high, ultra, mega) in one
 *       deterministic map.
 * @params none
 * @sideEffects none
 * @returns {Record<LimitPresetName, LimitPreset>} The preset map.
 */
export function allLimitPresets(): Record<LimitPresetName, LimitPreset> {
  const out = {} as Record<LimitPresetName, LimitPreset>;
  for (const name of LIMIT_PRESET_NAMES) out[name] = limitPreset(name);
  return out;
}
