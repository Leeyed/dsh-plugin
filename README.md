# dsh-direct-chat

English | [简体中文](./README.zh-CN.md)

A DeepSeek Harness (`dsh`) plugin that connects **Claude Code**, **Codex**, and **Antigravity CLI (`agy`)** directly into the DSH Web & Desktop interface with unified session management, multi-account isolation, workspace tools, and mobile-friendly UI.

## Features

- **Multi-CLI Direct Integration**: Run and manage `claude`, `codex`, and `agy` sessions from a unified composer and sidebar, with automatic recall of your last-used engine.
- **Cross-Agent Handoff**: Hand off any conversation between **Claude Code**, **Codex**, **Antigravity (`agy`)**, and **Native DSH** directly from the composer switcher (beside the model picker) or the sidebar session menu. Creates a new target session in the same workspace without modifying the original session, supports optional isolated summarization via the source session's own model, shows a preview/dismiss banner above an empty composer, and automatically attaches the handoff context on your next message (including durable `agent/pre-step` injection for Native DSH).
- **Multi-Account & Profile Isolation**: Manage multiple OAuth or environment-based profiles per CLI with per-session account binding, default profile switching, and quick in-session account management.
- **Git Worktree Isolation**: Toggle worktree mode before starting a session to choose a base branch and create an isolated Git worktree under `.agents/worktrees/`.
- **Native History & Archiving**: Import existing terminal CLI sessions, browse merged workspace sources in the sidebar, and archive/restore sessions. **Codex** and **Antigravity (`agy`)** sync with their native CLI archive storage; **Claude Code** has no native archive, so archiving only hides those sessions locally in DSH (restorable anytime in **Settings → CLI session archive**) without modifying local `claude` CLI history.
- **Status & Quota Monitoring**: Live context window usage, token throughput (`tok/s`), account quota windows, and a cross-session Task Companion (`SessionPet`).
- **Task Companion (`SessionPet`)**: Animated pelican status indicator (`idle` / `running` / `attention` / `done`), PC floating approval bubble for background sessions, unseen-completion badge (cleared on view), optional Web Audio alert chimes (off by default), native `uiSession` pending-approval bridging for sound/skin plugins (such as EVA), PC `S/M/L` size selector with viewport-clamped drag position, and mobile fullscreen card layout.
- **Workspace Rightbar**: Resizable split-pane rightbar with file tree browser, syntax-highlighted code / Markdown / PDF / spreadsheet / media / artifact previews (including shared directory aliases), Git diff review annotations, and embedded PTY terminal.
- **Rich Composer**: `/` slash commands, `@` workspace file & directory mentions with drill-down breadcrumbs, attachments, and queue/steer delivery modes.
- **Cross-Platform & Responsive**: Supports Linux, macOS, and Windows (CLI wrapper resolution, PATH fallbacks, directory junctions, and Credential Manager OAuth detection), with adaptive layouts for desktop and mobile browsers.

## Using DSH Providers in Direct Chat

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
- Recommended DSH version: `0.2.2-rc.5`, matching the plugin’s UI build dependencies. The plugin includes a task-list icon fix for `0.2.2-rc.1`; full compatibility with that release is unverified. Check your version with `dsh --version`.
- At least one supported CLI installed on your machine (`claude`, `codex`, or `agy`).

## Installation (Prebuilt)

`ui/client.js` is prebuilt and committed in this repository, so no build step is required to use the plugin.

1. Clone this repository into your DSH plugins directory (or any local folder):
   ```bash
   git clone https://github.com/lizi002/dsh-direct-chat.git direct-chat
   ```
2. Register or link the `direct-chat` directory in your DSH plugin configuration and restart `dsh`.

## Development

Rebuild the frontend bundle (`ui/client.js`) after editing files in `ui/` (requires `dsh` in `PATH` or devDependencies installed):

```bash
npm run build:ui
```

Run tests:

```bash
node --test test/*.test.mjs ui/*.test.mjs
```
