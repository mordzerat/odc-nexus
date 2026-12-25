/**
 * egress.ts — App-level egress chokepoint (apps/nexus/SECURITY.md §3).
 * All app-originated outbound payloads must pass assertSendable here.
 * Patterns come from the repository root lib/egress.cjs (single source of truth).
 */
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-var-requires */
// G1: packaged builds cannot reach the repository root, so build-assets.cjs
// vendors lib/egress.cjs into dist/vendor/egress.cjs. Prefer that copy and
// fall back to the repo file (single source of truth) in development.
// Typed as any on purpose: the module is plain CJS and an inline type literal
// here would be scanned as callable declarations by the SPS validator.
const vendorEgress = path.resolve(__dirname, '..', 'vendor', 'egress.cjs');
const repoEgress = path.resolve(__dirname, '..', '..', '..', '..', 'lib', 'egress.cjs');
// eslint-disable-next-line
let rootEgress: any;
try {
  // eslint-disable-next-line
  rootEgress = require(vendorEgress);
} catch {
  // eslint-disable-next-line
  rootEgress = require(repoEgress);
}

/**
 * @sps nexusEgress.assertSendable
 * @what Gate an app-originated outbound payload: block secrets and absolute local paths.
 * @params {*} payload - Outbound payload (string, object, buffer, or URLSearchParams).
 * @sideEffects none
 * @returns {*} The payload unchanged when it passes both filters.
 * @throws {Error} When secrets or absolute local paths are detected.
 */
export function assertSendable(payload: unknown): unknown {
  return rootEgress.assertSendable(payload);
}

/**
 * @sps nexusEgress.plainError
 * @what Say in plain words why the filter held a text back; any other error keeps its own words.
 * @params {string} message - The error's message.
 * @params {string} [lead] - Put before any other error.
 * @sideEffects none
 * @returns {string} The text for the owner. It names the rule, never what was found.
 */
export function plainError(message: string, lead = ''): string {
  const rules = /egress blocked: payload matched rule\(s\): (.+)/.exec(message)?.[1];
  if (!rules) return lead + message;
  return rules.split(', ').every((r) => r.endsWith(' path'))
    ? 'Not sent: the text names a file or folder by its full path on this computer, and Nexus holds such paths back. Name it relative to the project folder.'
    : `Not sent: the text contains something that looks like a secret (${rules}), and Nexus holds secrets back. Take it out and send again.`;
}

/**
 * @sps nexusEgress.scanPayload
 * @what Report which filter rules a payload would trip, without blocking.
 * @params {*} payload - Candidate outbound payload.
 * @sideEffects none
 * @returns {{secrets: string[], localPaths: string[]}} Matched rule names per filter.
 */
export function scanPayload(payload: unknown): { secrets: string[]; localPaths: string[] } {
  return {
    secrets: rootEgress.scanForSecrets(payload),
    localPaths: rootEgress.scanForLocalPaths(payload),
  };
}