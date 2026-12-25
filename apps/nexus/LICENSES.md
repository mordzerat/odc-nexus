# LICENSES.md — Third-party CLI license verification record

**Status: PENDING — the portable-full package tier must not be distributed
until every entry below is reviewed and marked VERIFIED (FOUNDATION.MD R2/D8).**

The `scripts/package.cjs --tier portable-full` gate requires this file to
exist AND the explicit `--allow-bundled-cli` flag. Passing the flag asserts
that verification below is complete.

| CLI | Upstream | License | Redistribution rights | Status |
|---|---|---|---|---|
| strata | (owner-managed) | — | — | PENDING |
| claude (Claude Code) | Anthropic | Anthropic Commercial Terms of Service | Verify before bundling | PENDING |
| codex (OpenAI Codex CLI) | OpenAI | Apache-2.0 (verify current) | Verify before bundling | PENDING |
| ollama | Ollama | MIT (verify current) | Verify before bundling | PENDING |
| opencode | opencode.ai | Verify current | Verify before bundling | PENDING |

Standard packages never bundle CLIs: they detect system installs and offer
the official download pages in-app (D8).