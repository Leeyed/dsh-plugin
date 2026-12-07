# AGENTS.md — `dsh-direct-chat`

## Core Principles

1. **Stay close to DSH native UX**: Match native DSH layout, visual tokens, and interactions (composer chrome, sidebar rows, provisional blank sessions, minimal header). Avoid duplicating controls or adding non-native visual flourishes.
2. **Minimize host intrusion**: Prefer official DSH slots, CSS variables, and public APIs over patching host source files. Keep `replaceExact` patches in `ui/build.mjs` minimal, and migrate back to host slots whenever DSH exposes them.
3. **Avoid hardcoding**: For provider/model routing, prefer dynamic catalog derivation, `nativeEndpoints` config, and generic protocol discovery over hardcoded URLs, model allowlists, or provider-specific branches.
4. **Keep state and UI decoupled**: Do not couple DirectChat's composer or state stores to DSH's internal Lexical/input state machines; keep clear boundaries so host upgrades stay painless.
5. **Broadcast every live status change**: Any mutation to session running/attention/unread state in `index.mjs` must trigger `broadcastGlobalStatus()` so sidebar and workspace indicators never go stale.

## Commands

```bash
# Required after ANY change under ui/ (commit rebuilt ui/client.js together)
npm run build:ui

# Run relevant tests (or all tests)
node --test test/dsh-native-route.test.mjs test/dsh-native-catalog.test.mjs test/host.test.mjs
```

## Repo Map

- `index.mjs` — Host plugin entry, HTTP/SSE routes, session lifecycle & status.
- `engines/` — CLI adapters (`claude`, `codex`, `agy`).
- `server/` — DSH gateway/routing, cross-agent handoff, native history/sync, diff/worktree.
- `ui/` — React web client & `build.mjs` (`→ ui/client.js`).
- `test/` — `node --test` suites.
- `docs/known-issues.md` — Intentional trade-offs, host patch rationale, and known limits.
