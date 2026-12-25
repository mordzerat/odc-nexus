# AGENTS.md — Agent Instructions

## Mandatory: Security & Portability Policy

This repository enforces the policy in [`SECURITY.md`](./SECURITY.md). Binding rules:

1. **No secrets, ever** — none committed, none in generated outputs, none in docs.
2. **All outbound traffic is filtered** — every network egress must go through the single chokepoint `lib/egress.cjs`, which filters payloads for secrets and local paths before transmission. Direct `fetch`/`http`/`https`/`net`/`dns`/`WebSocket` usage (and launching network tools via `child_process`) outside that file is prohibited. Traffic from separate programs (e.g. third-party CLI agents) does not pass through the chokepoint — never claim otherwise.
3. **No local file disclosure** — no absolute local paths in source, documentation, or generated artifacts; use repository-relative paths.
4. **Portable and fully relocatable** — Node.js standard library only, cross-platform, runs from any folder, writes nothing outside the repository.
5. Work is not complete until the policy check passes: `node scripts/policy-check.cjs` (exit code 0).

The policy checker (`scripts/policy-check.cjs`) — not the agent — is the authority on structural policy compliance.

## Mandatory: SPS Standard

This repository enforces the **Structured Programming Specification (SPS)** standard.

Read [`SPS_STANDARD.md`](./SPS_STANDARD.md) before writing or modifying any code. Summary of the binding rules:

1. Every in-scope function, method, and callable declaration must carry an SPS block with `@sps`, `@what`, `@params`, and `@sideEffects` (plus conditional `@returns`, `@pre`, `@post`, `@throws`, `@invariants` where applicable).
2. Review existing SPS before modifying any function; update SPS whenever behavior or its contract changes.
3. Specifications must describe actual implementation behavior — never assumed or intended behavior.
4. Respect generated files and excluded directories.
5. Work is not complete until SPS validation passes:
   - Incremental (changed files): `node scripts/sps-validate.cjs --incremental`
   - Full repository: `node scripts/sps-validate.cjs --full`
6. The function inventory in `REPO_MAP.md` / `scripts/repo-map.json` is the source of truth for what is in scope; regenerate with `node scripts/repo-map.cjs` after adding, moving, or changing functions; `node scripts/repo-map.cjs --check` must pass.

The validator (`scripts/sps-validate.cjs`) — not the agent — is the authority on structural SPS compliance.