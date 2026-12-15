# dsh-direct-chat

English | [简体中文](./README.zh-CN.md)

A DeepSeek Harness (`dsh`) plugin that connects **Claude Code**, **Codex**, and **Antigravity CLI (`agy`)** directly into the DSH Web & Desktop interface with unified session management, multi-account isolation, workspace tools, and mobile-friendly UI.

## Upgrading session storage

Finish any work in the previous Direct Chat version and close old instances sharing the same `DSH_HOME` before upgrading. Direct Chat automatically imports its own session JSON files into `direct-chat/sessions.sqlite`. It removes an original only after reopening the database and verifying the metadata and every message. Unverified or conflicting originals are preserved. Do not run both versions together or downgrade in place: older versions cannot read the new database. This import does not move native CLI or DSH histories, account files, media or handoff exports.

Linux separately upgrades private histories from registered isolated accounts with recognized layouts. It waits for the engine to become idle and does not automatically overwrite conflicts. Update the server and client together, restart DSH, then reload open browser tabs. If image uploads report `Unknown action`, first check that the running server and browser are on the same version.

## Features

- **Workspace sidebar**: Sidebar refresh registers recognizable CLI project roots (such as Git repositories) with DSH once. Other sessions appear directly under **Ungrouped**, retaining explicit session groups. Removing a workspace keeps files, sessions and groups. To restore it, choose **Add to DSH workspaces** from a session menu. DSH does not expose past removals, so previously removed projects may appear once on upgrade.
- **Session groups**: Organize native DSH and CLI sessions into collapsible groups inside each workspace. Ungrouped sessions stay in place. Disbanding a group keeps its sessions. Search by group name when sending to an existing CLI session; the recipient is always a session, not a group.
- **Multi-CLI Direct Integration**: Run and manage `claude`, `codex`, and `agy` sessions from a unified composer and sidebar, with automatic recall of your last-used engine.
- **Cross-Agent Handoff**: Use the composer switcher or sidebar to hand off conversation context to a new session, including Native DSH, optionally summarized by the source model.
- **Native DSH message delivery**: On supported hosts, send a completed native assistant reply to an existing or new CLI session, or send CLI text to an existing DSH session. A native receipt confirms durable admission, not model completion. Native user-message footers and new native destinations are not supported by this action.
- **Message Actions**: The icon bar appears on user messages and once per completed assistant turn. Copy and default sends use the user message or the final answer. For multi-part assistant replies, the send preview can include all assistant text from that turn, without reasoning, tool records or attachments. Clocks use recorded times only.
- **Send to Session**: Browse workspaces and groups, search sessions, or show only directly related sessions. For a **New session**, select the workspace, engine, connection and configuration. Opening either the model or permission selector loads live choices without changing your defaults. Send the original text, edit it yourself, or have the source Agent draft it with optional instructions. You can preview and edit the draft or send it directly. Only the message body becomes a normal prompt, not the conversation history. Its origin appears only in the UI. A diverged web transcript can be a source, but not a destination. A busy destination does not receive or queue the message; retry manually when idle.
- **Mention a session**: Type `@` in Direct Chat or DSH's native composer. Under **Sessions**, search by Agent, title, workspace or group. Click or press Tab to insert a marker. Once submitted, your Agent can check status, consult recent messages or compare up to three marked sessions. Text it reads goes to the current model and may remain in native history. Neither selection nor reading sends a message. DSH's own references still use host snapshots.
- **Side questions**: In an existing Claude Code or Codex chat, type `/btw question` for a separate answer outside the main transcript and queue. This requires a supporting CLI version and consumes model usage.
- **Multi-Account & Profile Isolation**: Manage multiple OAuth or environment-based profiles per CLI with per-session account binding, default profile switching, and quick in-session account management.
- **Git Worktree Isolation**: Toggle worktree mode before starting a session to choose a base branch and create an isolated Git worktree under `.agents/worktrees/`.
- **Native History & Archiving**: Import existing terminal CLI sessions, browse merged workspace sources in the sidebar, and archive/restore sessions. **Codex** and **Antigravity (`agy`)** sync with their native CLI archive storage; **Claude Code** has no native archive, so archiving only hides those sessions locally in DSH (restorable anytime in **Settings → CLI session archive**) without modifying local `claude` CLI history.
- **Status & Quota Monitoring**: Live context window usage, token throughput (`tok/s`), account quota windows, and a cross-session Task Companion (`SessionPet`).
- **Task Companion (`SessionPet`)**: Animated pelican status indicator (`idle` / `running` / `attention` / `done`), PC floating approval bubble for background sessions, unseen-completion badge (cleared on view), optional Web Audio alert chimes (off by default), native `uiSession` pending-approval bridging for sound/skin plugins (such as EVA), PC `S/M/L` size selector with viewport-clamped drag position, and mobile fullscreen card layout.
- **Workspace Rightbar**: Resizable split-pane rightbar with file tree browser, syntax-highlighted code / Markdown / PDF / spreadsheet / media / artifact previews (including shared directory aliases), Git diff review annotations, and embedded PTY terminal.
- **Rich Composer**: `/` slash commands, `@` workspace file & directory mentions with drill-down breadcrumbs, attachments, and queue/steer delivery modes.
- **Cross-Platform & Responsive**: CLI wrapper resolution, PATH fallbacks, directory junctions, Credential Manager OAuth detection, and adaptive desktop and mobile layouts. This preview was tested on Linux; Windows and macOS verification is pending.

## Named Session Configurations

Open **Settings > Direct Chat > Session Configs** to select user skills and MCP servers. Each MCP entry is fixed to its selected service by default. Choose **Follow engine** on an entry to use each engine's own server of that name instead. In a new chat, select a compatible source, then choose **Session configuration** in the composer (under **Session options and account** on a narrow panel). Administrator presets are read-only.

Supported sources are Claude using `ANTHROPIC_API_KEY`, native history and readable native `settings.json`, and Linux AGY isolated file-based OAuth accounts with compatible native policy files and no authentication overrides. Reopening a chat or switching compatible sources retains the configuration. An unavailable fixed service blocks launch; it is never silently replaced by a different server. Project settings and login credentials are not migrated. A separate terminal resumes with its own native configuration. Codex, DSH sources and Claude subscription logins still use native defaults.

Once the CLI has saved the conversation, use the same menu to switch between **Native default** and named configurations. Wait for work, approvals and queued messages to finish. Direct Chat restarts that session's CLI with the same account, history, model and permissions. Your unsent draft and defaults for new chats stay unchanged. If the history or options cannot be restored, the previous configuration stays selected. Restore a disabled or incompatible source or select a compatible account first.

On Linux, AGY named configurations install selected skill packages in a private temporary directory on each launch. Reopen the chat to pick up source edits. Changes to the copy are never written back. Select only trusted packages without secrets. Hidden entries, internal links and special files block launch. The combined limit is 64 MiB, 4,096 entries and 16 levels.

Eligible isolated AGY OAuth sessions on Linux can also use user-level MCP executables missing from the account's inventory. Only standalone commands with absolute paths, no arguments and no custom environment qualify. The plugin does not sync MCP files or sandbox these programs.

## Using DSH Providers in Direct Chat

External engines need no DSH grant for ordinary chat. To access DSH sources, the administrator must [authorize the module path, engine ID and protocol](engines/README.md#可选使用-dsh-连接源).

**Manual direct URLs must match the scheme, host and port of each model’s source.** Existing overrides are preserved. A mismatched or unverifiable origin blocks the affected model without falling back to conversion. Clear the manual URL or switch to Auto in Manage connection sources. For a second HTTPS origin, clear the manual URL and have the administrator configure `nativeEndpoints` and `credentialOrigin` below.

In a new **Claude Code**, **Codex**, or **Antigravity CLI (AGY)** chat, open the connection source menu and choose a **dsh · provider** account. Use the model menu on the right to select a model from that provider. Models with selectable reasoning effort list their levels in the same menu. You can switch models between turns, and the selection stays with the conversation. The selected CLI runs tools and handles approvals. Models that the provider lists as supporting image input can receive pasted or uploaded images and images returned by CLI tools. If the conversation history contains images, select a vision-capable model to continue.

Use **Manage connection sources** to set a default DSH provider for each engine, disable a source, or configure per-provider routing: **Auto** (prefers the CLI’s native protocol and falls back to DSH translation), **Direct** (native protocol with an optional custom `baseUrl`), or **Compatibility** (forces the DSH conversion adapter). For Claude Code, you can also switch between default and Bearer token authentication on non-converted routes. New chats reuse the provider’s saved model, reasoning effort, and applicable title model. Translated requests are labeled **Compatibility mode**; open a user message’s **Request route** details to see the provider, model, and any HTTP error. Official DeepSeek API key accounts can show their balance in the usage panel.

A pi-ai account uses protocols declared by its configuration or installed model catalog first. Selecting an eligible API-key account and model checks for other protocol endpoints on the same origin. A verified endpoint enables direct routing. Inconclusive checks use the DSH conversion adapter. Multi-protocol gateways such as `opencode` and `opencode-go` automatically derive per-engine native protocol endpoints from the installed catalog, forward `x-opencode-session`, and fall back to DSH conversion if an upstream model rejects the native route (e.g. HTTP 403/404).

For a provider with a special path, set the SDK base in the Direct Chat plugin’s `nativeEndpoints`. To share a credential with a specific second HTTPS host, set `credentialOrigin` on that entry to the original account’s exact origin, such as `https://gateway.example`. Automatic discovery keeps credentials on the original origin. The gateway appends `/v1/messages` to the Messages base and `/responses` to the Responses base. AGY’s `google-generative-ai` route uses the versioned Gemini SDK base, for example `https://generativelanguage.googleapis.com/v1beta`. Omit `models` to apply the endpoint to all compatible models on that route. When several entries match the same model and protocol, the last match wins. Reload the plugin after editing.

```yaml
- id: direct-chat
  name: dsh-direct-chat
  config:
    nativeEndpoints:
      - provider: my-gateway
        protocol: anthropic-messages
        baseURL: https://gateway.example/anthropic
        models: [my-model]
      - provider: my-gateway
        protocol: openai-responses
        baseURL: https://gateway.example/openai/v1
        models: [my-model]
```

The AGY model menu can select a separate title model from the same provider. It defaults to the conversation model. Only recognized title requests use this selection. Titles containing images the candidate model cannot accept continue to use the conversation model.

## Prerequisites

- [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) installed and available.
- Direct Chat `0.2.0-pre.2` targets **only DSH `0.2.2-rc.5`**. Check `dsh --version` against the [version matrix](docs/compatibility.zh-CN.md) before installing. See the [Windows preview instructions](docs/windows-preview.zh-CN.md) for the local `.tgz` package.
- At least one supported CLI installed on your machine (`claude`, `codex`, or `agy`).

## Installation (Prebuilt)

`ui/client.js` is prebuilt and committed in this repository, so no build step is required to use the plugin.

1. Clone this repository into your DSH plugins directory (or any local folder):
   ```bash
   git clone https://github.com/lizi002/dsh-direct-chat.git direct-chat
   ```
2. Register or link the `direct-chat` directory in your DSH plugin configuration and restart `dsh`.

## Development

Edit TypeScript sources, not generated JavaScript. Rebuild the server after changing `index.mts`, `registry.mts`, `engines/`, `server/` or `shared/`. Rebuild `ui/client.js` after changing `ui/` or shared UI dependencies. DSH still loads `index.mjs`.

```bash
npm run build:server
npm run build:ui
```

To add an engine, see the [engine contract and external TypeScript example](engines/README.md). No host changes are needed for ordinary chat.

Check the JS inventory, generated server files and strict Node, browser smoke and UI types, then run the automated test suite (browser runs are separate):

```bash
npm test
```
