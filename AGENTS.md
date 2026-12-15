# AGENTS.md — `dsh-direct-chat`

## Core Principles

1. **Stay close to DSH native UX**: Match native DSH layout, visual tokens, and interactions (composer chrome, sidebar rows, provisional blank sessions, minimal header). Avoid duplicating controls or adding non-native visual flourishes.
2. **Minimize host intrusion**: Prefer official DSH slots, CSS variables, and public APIs over patching host source files. Keep `replaceExact` patches in `ui/build.mts` and its helpers minimal, and migrate back to host slots whenever DSH exposes them.
3. **Avoid hardcoding**: For provider/model routing, prefer dynamic catalog derivation, `nativeEndpoints` config, and generic protocol discovery over hardcoded URLs, model allowlists, or provider-specific branches.
4. **Keep state and UI decoupled**: Do not couple DirectChat's composer or state stores to DSH's internal Lexical/input state machines; keep clear boundaries so host upgrades stay painless.
5. **Broadcast every live status change**: Any mutation to session running/attention/unread state must trigger `broadcastGlobalStatus()` so sidebar and workspace indicators never go stale.
6. **Keep engines pluggable**: An external `engineModules` adapter using the documented `start`/`prompt` contract should inherit ordinary chat and message delivery without edits to the UI or router. Add optional capabilities only for genuinely engine-specific behavior. DSH native sessions belong to the host; do not register them as CLI engines.
7. **Resolve capabilities at the execution boundary**: Callers request an operation. Compose the engine's semantics with the platform where the CLI actually runs, not the browser OS. Specialize only where behavior differs; do not silently change credentials or session identity to compensate for missing support. Track unfinished work and platform verification in [the architecture backlog](docs/project-review.zh-CN.md).
8. **Prefer functional composition**: Treat engine, connection source, selected configuration, and execution environment as independent inputs. Give an operation only the functions it needs. Separate pure compatibility/planning decisions from credential access, process and persistence effects; avoid a subclass per combination or an all-purpose adapter.
9. **Keep wire protocols independent**: Map each protocol directly to the DSH contract. Share protocol-neutral operations such as attachment admission, not another adapter's request shapes, stream events, or finish rules.
10. **Keep long histories usable across engines**: Check initial and repeated snapshots, action responses, streaming updates and deep history navigation separately. Preserve absolute message indices, full activity on demand, pending interactions, background jobs and native history. Never truncate stored history to meet a UI budget. Use synthetic records, not real conversations, for benchmarks.
11. **Keep terminal viewers independent of the shell**: Bound pending output separately from scrollback. A slow or disconnected viewer must not terminate the shell or stall other viewers. Confirm shutdown before removing a terminal tab; test retry and reattachment.
12. **Protect session writes and background work**: Stream checkpoints must yield and never overwrite a later transaction or revive a deleted session. Test cancellation, write failure and unload while writing. A background launch receipt is not completion; correlate terminal updates with their owner. Never use a different turn's cancel action to stop a detached job.
13. **Separate observation from control**: Native child views share status evidence with the parent list. `observedAgentStatus` never grants turn controls or changes `busy`. Test child-only viewing, reconnect, late updates and missing evidence; do not infer idle from silence or relax writer guards for presentation.
14. **Keep handoffs bound to their export**: Verify historical formats against the original exporter, not just today's serializer. Never fill missing history from a live session. Preserve explicit omissions, reject conflicting sources, and test restart with the original session removed.
15. **Keep prompt acceptance atomic**: Yield while preparing large histories, recheck cancellation and writability, and commit the current queue and accepted input before dispatch. Invalidate prepared rows on intervening writes. Test external CLI appends and replacements even when the index timestamp is unchanged.
16. **Respect skin ownership**: Match native DSH overlay placement. Do not reposition, resize, or hide other plugins' HUDs to clear the Direct Chat composer.
17. **Keep recovery and completion ordered**: Gate requests and history upgrades on complete startup recovery. Rebuild adapter fields from current state after yielding. Keep the turn busy until the final commit, including late tool events and queued input. Unload must wait for that commit. Measure event-loop stalls, elapsed time and bytes written separately.
18. **Separate live inputs from history**: Never persist or replay secret answers. Apply the same safe question projection to imported and restored messages before publication or copying. Minimize handoff actions before summary or export; roll back only unclaimed exports. Keep every write path on the same lossless message codec. See [session data ownership](docs/session-data-ownership.zh-CN.md).
19. **Keep one session writer**: SQLite owns plugin conversations. Load cold messages explicitly before use; use directory facts for global operations. Commit changed positions, tail truncation and the queue together. Never dual-write legacy JSON. Verify the source and every decoded row on a separate connection before retiring a legacy file; preserve conflicts. Exercise remount, rollback and interrupted migration with synthetic data only.
20. **Protect resident histories**: Load messages through the request's scoped loader. Never evict active, dirty or uncommitted history. Share only immutable decoded rows or matching settled snapshots after acceptance. Never freeze adapter objects. Replace affected fields or rows on repair. Test late events, overlapping readers and deferred activity after sharing or eviction.
21. **Keep idle cleanup tied to the current owner**: Include GET-only imports and standalone adapter requests. Recheck readers, background work and ownership after awaits. Keep the session reachable through writer shutdown. A queued import can already have a committed web copy. Test concurrent initial views, stale imports and reopen during close.
22. **Measure previews separately from live engines**: Small text slices can pin full tool results. Check retained heap and external strings, temporary allocations and streaming cost separately. Exercise disconnect during cold import and reconnect during inspection. Cancel viewer-only probes after the last subscriber leaves, never the conversation writer.
23. **Keep browsing cold and native continuations live**: An indexed transcript subscription must not start a writer, CLI inspection or live quota probe. Allow a declared replay for missing history. Protect queued, waiting and running work from idle cleanup and native sync. Accept a verified native wake on its original adapter without sending another prompt. Test disconnect, completion near expiry, overlapping commits, binding changes and configuration failures. A control response must not clear an active turn or publish an unconfirmed selection.

24. **Keep sign-in terminals private**: Use the engine's declared login mode. Never parse login-terminal output for links or codes, log I/O, reconnect, or reuse the shared shell's scrollback. Cancel the one-client PTY on disconnect or unload. Test with a fake CLI and isolated HOME, never real credentials.
25. **Separate mention, read and send**: Append CLI candidates without intercepting DSH's native snapshot references. Show Agent, group, cross-workspace path and age in both pickers; insert only the Agent label and exact ID. Only current owner markers (up to three distinct IDs) scope `read_session`. Status must not load history. Return bounded, untrusted plain text; never expand tools, thoughts, attachments, queues or relays. Reading never grants delivery. Require explicit destination ID for multiple markers and fresh approval after consultation or with multiple markers.
26. **Keep side questions independent**: Advertise `/btw` only for adapters with an independent operation. Never fall back to a prompt, steering, queueing or a durable fork. Test cancellation and a concurrent main turn, including the next turn's context.
27. **Respect workspace removal**: DSH owns workspace registration. Discover unambiguous project roots only on owner sidebar refresh, never on history reads. Remember registrations across restarts; do not recreate removed workspaces or virtual folders. Preserve explicit groups and native resume paths in the single Ungrouped list.

## TypeScript Policy

- The full migration passed its acceptance checks on 2026-12-12. Keep all handwritten plugin code, engine adapters, UI, tests, and build scripts in strict TypeScript. Use `.mts` for Node ESM and `.ts`/`.tsx` for UI. Do not silence errors with blanket `any` or `@ts-ignore`. Preserve published JS entry points and package exports; do not modify the DSH host.
- **Freeze new features if migration regresses.** Restore the checks below before adding features. Completion of the migration does not approve backlog items such as changing an existing session's named configuration.
- Report design problems or suspected bugs when discovered, not just at final handoff. Give the trigger, evidence (observed vs. inferred), user impact, and a recommendation: fix now, defer, or keep intentionally. Track unresolved findings in `docs/project-review.zh-CN.md`. Agree on changes to behavior, data handling, or public contracts before implementing them; continue independent work while a decision is pending.
- This major release includes approved inline session mentions, scoped status/context reads and single-target sends, collapsed DSH providers, a single folder creation action for conversations, and capability-gated `/btw`. Keep other new features in `docs/project-review.zh-CN.md`; a review finding is not feature approval.
- Preserve public contracts, not obsolete private helpers. When all callers are owned by this repo, migrate them (including smoke tests) and delete the old entry rather than adding a compatibility wrapper.
- Do not maintain compatibility with unreleased intermediate builds. Update both ends of an internal protocol together. Treat frontend/backend version skew as a deployment issue, not a business logic fallback. Migrate persisted data directly to the target format when necessary, with the recovery and verification safeguards above.
- Keep plugin entry points focused on wiring. Put shared decisions in ordinary functions, engine-specific I/O in adapters, and presentation in the UI. For message delivery, busy-target and retry rules are shared; locating the original message and confirming delivery belong to the adapter. A draft is not a delivery receipt.
- The migration is complete only when the handwritten JS inventory is empty, strict type checking, build, and the full test suite pass, and isolated smoke tests verify plugin loading, session resume, and existing CLI message delivery.
- Keep `scripts/legacy-js.txt` empty. `npm run check` checks the inventory, generated server ESM and strict Node, browser smoke and UI TypeScript projects. Rebuild `ui/client.js` separately; generated host patch strings need browser smoke coverage.

## Commands

For every plugin release (including previews), keep the plugin version independent of the host. Pin `engines.dsh` to the exact tested DSH build, align DSH dev dependencies and the lockfile, and append a row to [the compatibility matrix](docs/compatibility.zh-CN.md). Verify the packed archive on that host. Do not infer support for adjacent RCs or untested platforms.

```bash
# Required after ANY change under ui/ (commit rebuilt ui/client.js together)
npm run build:ui

# Regenerate runtime ESM after changing index.mts, registry.mts, engines/*.mts, server/*.mts, or shared/*.mts
npm run build:server

# Run all tests and migration/contract checks, or just a focused suite
npm test
# Compare the inventory to a PR base after changes have been committed
npm run check:migration -- --base <base-commit>
node --test test/dsh-native-route.test.mts test/dsh-native-catalog.test.mts test/host.test.mts
# In the same isolated loopback environment, with Playwright Chromium available:
# --release includes untracked runtime files for rehearsal. Append --require-clean to browser and upgrade commands for final verification.
node test/smoke/session-config-browser.mts --release --long-transcript
# Same 256 KiB stream with paragraph boundaries. Use --profile-stream separately; profiling distorts frame timing.
node test/smoke/session-config-browser.mts --release --long-transcript --stream-paragraphs
node test/smoke/session-config-browser.mts --release --subagents
node --test ui/shared-assets-settings.browser.ts
# Real Claude CLI, isolated loopback provider and an unattended background command
node test/smoke/claude-background.mts
# Linux, self-isolated via bwrap; real binaries in ~/.local/bin, loopback fixtures only
node test/smoke/background-commands.mts agy
node test/smoke/background-commands.mts codex
node test/smoke/background-commands.mts codex --agent
# In the isolated loopback environment, upgrade a disposable session from the trusted pre-SQLite revision
node test/smoke/release-upgrade.mts 611f8af
node test/smoke/session-config-browser.mts --release --sidebar-terminal
node test/smoke/session-config-browser.mts --release --login-terminal
# Linux: two viewers of one PTY, 48 MiB of paced output, RSS and browser heap samples, takeover and close. Add --terminal-rounds=30 for 240 MiB.
node test/smoke/session-config-browser.mts --release --terminal-load
node test/smoke/session-config-browser.mts --turn-footer
# Sidebar: remove and re-register workspaces, nested folders, mixed membership and draft retention
node test/smoke/session-config-browser.mts --session-groups
node test/smoke/session-config-browser.mts --message-handoff
node test/smoke/session-config-browser.mts --native-message-handoff
# Synthetic storage and AGY JSONL measurements (storage uses Linux /proc/self/io)
node --expose-gc test/smoke/session-storage-benchmark.mts
node --expose-gc test/smoke/agy-history-benchmark.mts
node --expose-gc test/smoke/session-preview-benchmark.mts
# Optional skin comparison: run --turn-footer and --native-message-handoff with
# EVA_THEME_DIR pointing to the theme package only and THEME_SCREENSHOT_DIR to a temporary directory.
# Compare the actual images for covered messages; clickable inputs alone do not prove readability.
# Agent switcher only: optionally set AGENT_THEME_DIR to the EVA, Endfield, Cyberpunk 2077 or Claude Style package directory.
node test/smoke/session-config-browser.mts --release --agent-menu
```

For an offline full run on Linux with util-linux, run this as a regular user. The suite needs loopback sockets and ordinary filesystem permissions for its fault-injection tests. Configure loopback first, then drop capabilities before starting npm:

```bash
unshare -Ucn --keep-caps bash -eu -c '
  ip link set lo up
  home=$(mktemp -d)
  trap '\''rm -rf -- "$home"'\'' EXIT
  setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs \
    env -i HOME="$home" DSH_HOME="$home/dsh" PATH="$PATH" LANG=C.UTF-8 npm test
'
```

## Repo Map

- `index.mts` — Host plugin entry and HTTP/SSE wiring. `index.mjs` is generated; never edit it directly.
- `engines/` — CLI adapters (`claude`, `codex`, `agy`).
- `server/` — DSH gateway/routing, cross-agent handoff, native history/sync, diff/worktree.
- `ui/` — React web client & `build.mts` (`→ ui/client.js`).
- `test/` — `node --test` suites.
- `docs/known-issues.md` — Intentional trade-offs, host patch rationale, and known limits.
