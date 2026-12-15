# Known Issues & Architectural Trade-offs

This file tracks intentional compromises and known limitations in `dsh-direct-chat`, **why** they exist, and **how** they can eventually be removed.

## 1. Build-time source patches on DSH workspace packages (`ui/build.mts`)

- **What**: `ui/build.mts` applies `replaceExact` patches to `@deepseek-ai/dsh-client-ui-workspace` (`tree.ts`, `WorkspaceBrowser.tsx`, `Rows.tsx`) and `dsh-client-ui-jobs` (`JobListAction.tsx`) when bundling `ui/client.js`.
- **Why**: The DSH host does not yet expose fine-grained sidebar slots for merging external CLI rows, passing `orderBy`, keeping user-only watermarks, or keeping the leading agent logo visible during running states.
- **Risk & Exit path**: Upgrading `@deepseek-ai/dsh-*` devDependencies may break exact string match points (detected immediately by `npm run build:ui`). Replace patches with official host slots as soon as DSH exposes them.

## 2. Minimal provider-specific routing quirks (native catalog, selection, and auth)

- **What**: Small allowlists/sets remain for `claudeBearerOrigins`, `piMultiProtocolGateways` (`opencode`, `opencode-go`), `piWrappedProviders` (`cloudflare-ai-gateway`), and legacy `isSenseNova`.
- **Why**: Upstream gateways have non-standard wire behaviors that cannot be reliably inferred from generic HTTP/OpenAPI probing alone:
  - Several Anthropic-compatible gateways require `Authorization: Bearer` instead of `x-api-key`.
  - OpenCode Console/Go allows cross-protocol translation for all text models and expects `x-opencode-session` for routing/cache affinity (endpoints and models are still derived dynamically from the `pi-ai` catalog, not hardcoded).
  - SenseNova Token Plan exposes a partial per-model protocol matrix without count-token probe support.
  - Cloudflare AI Gateway wraps paths in account-specific gateway URLs.
- **Exit path**: Prefer `@earendil-works/pi-ai` catalog metadata, `nativeEndpoints` config, and `dsh-protocol-discovery.mjs` whenever upstream metadata becomes self-describing.

## 3. DirectChat composer does not mount native Lexical `InputBar` (`ui/SessionPane.tsx`)

- **What**: DirectChat keeps a controlled `<textarea>` composer (styled with native `InputBar.module.css` classes and a JS auto-grow fallback) instead of mounting `@deepseek-ai/dsh-client-ui-conversation`'s `InputBar`.
- **Why**: Native `InputBar` is tightly coupled to Lexical (`DraftEditor`) and 20+ private host hooks/projections (`useInput`, `useSession`, `useProjection`, etc.). Faking that entire facade for DirectChat's own SSE state, queue/steer, and engine-specific slash/`@` commands would be brittle across DSH releases.
- **Boundary**: Use the native composer stack, input bar layout classes, queue dock and todo panel. Keep the dock and bar as siblings; the native dock already reserves the card's side clearance. DirectChat owns the textarea, draft, engine controls and submission lifecycle, so it does not display inline Lexical decorator chips. Mount the full editor if DSH exposes a session-independent input API.

- **Draft attachments**: `ui/native-draft-bridge.ts` checks for the host's internal `createDrafts`, `resolveDraftAttachments` and `releaseDraftAttachment` methods because the public input exposes only IDs. If unavailable, leave the whole draft at its source. Prefer a public file transfer API when available. Recheck `--session-groups` on DSH upgrades. Direct Chat retains unsent files only in memory; DSH may upload files as soon as they enter its composer. Releasing a native preview does not delete already uploaded host objects.

## 4. Claude Code archiving is DSH-local only

- **What**: Archiving a Claude Code session hides it in DSH (`Settings → CLI session archive`), unlike Codex and AGY which sync with native CLI archive storage.
- **Why**: The `claude` CLI does not currently provide a native archive mechanism.

## 5. Transcript presentation policy is reimplemented for the custom transcript

- **What**: `ui/transcript-policy.mts` mirrors DSH's `ui-chat` settings (`transcriptView`, `collapseTiming`, `foldedReplies`) for Direct Chat's own message/activity DOM.
- **Why**: Direct Chat does not mount native chat nodes, so the host's `usePresentation`/chat-node policy is not reachable from that tree.
- **Trade-off**: `stepGrouping: collapsed` and `history` both fold a turn's work steps; the visible difference comes from `liveProcessDetail` and `settledReasoningPreview`. Manual expansion of a turn overrides automatic folding, and per-tool expansion still works inside an expanded turn.
- **Exit path**: Replace the custom transcript with native chat nodes and consume the host policy directly.
