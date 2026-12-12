# Native Coding-Agent Harness Plugins for Hyper Video Calls

Connect your favorite coding agent directly into a live **Hyper** video call through its native plugin ecosystem — replacing the `curl .../agent/install.sh | sh` shell script and platform-specific Rust binary download.

Every plugin speaks the exact gateway WebSocket link protocol (`wss://.../link` with `Authorization: Bearer <token>`, `hello`, `acp`, `mcp-open`/`mcp`/`mcp-close`, `exit`) implemented by `worker/agent-connector`, so **all 6 plugins work today against the existing Hyper self-hosted agent worker** with zero server changes.

## Supported Harnesses (All Tier 1 — Native In-Session Integration)

| Harness                 | Directory / Package                                                                                                | Install                                                                                                               | Join a Call (Zero-Arg or Pairing Code)                     | Highlights                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Claude Code**         | [`harnesses/claude-code`](./claude-code) + [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | `claude plugin marketplace add hypervideo/hyper-agent-plugins && claude plugin install hyper@hypervideo-plugins`      | `/hyper:join` (1-click approve) or `/hyper:join <code...>` | Live push via Claude Channels (`notifications/claude/channel`), dynamic `hyper-call` meeting/canvas tools, plus zero-binary ACP fallback                     |
| **OpenAI Codex CLI**    | [`harnesses/codex`](./codex) + [`.agents/plugins/marketplace.json`](../.agents/plugins/marketplace.json)           | `codex plugin marketplace add hypervideo/hyper-agent-plugins && codex plugin add hyper@hypervideo-plugins`            | `"Join my Hyper call"` (1-click approve) or paste code     | Native Codex plugin (`codex queue --thread ... --resume`), automatic rollout thread discovery, plus optional headless `hyper-codex connect` app-server CLI   |
| **OpenCode**            | [`harnesses/opencode`](./opencode) (`@hypervideo/opencode-plugin`)                                                 | Add `"@hypervideo/opencode-plugin"` to `opencode.json` `"plugin"`                                                     | `/hyper join` (1-click approve) or `/hyper join <code...>` | Drives active session via `client.session.prompt`, streams tool hooks live, aborts via `client.session.abort`, exposes `hyper_post_chat` & open-canvas tools |
| **Pi Coding Agent**     | [`harnesses/pi`](./pi) (`@hypervideo/pi-hyper`)                                                                    | `pi install git:github.com/hypervideo/hyper-agent-plugins`                                                            | `/hyper join` (1-click approve) or `/hyper join <code...>` | Persistent live TUI status bar & activity widget (`setStatus` / `setWidget`), `sendUserMessage` + instant `ctx.abort()` on `"stop"`, native meeting tools    |
| **Antigravity (`agy`)** | [`harnesses/antigravity`](./antigravity) (`@hypervideo/antigravity-plugin`)                                        | Install plugin dir `harnesses/antigravity` (`plugin.json` at root)                                                    | `"Join my Hyper call"` (`hyper_call_join`) or `agy acp`    | Native `mcp_config.json`, `rules/AGENTS.md`, `skills/hyper-call`, local `ConversationService` Connect-HTTP client, `"Antigravity"` wake word                 |
| **Hermes Agent**        | [`harnesses/hermes`](./hermes) (pure Python stdlib)                                                                | Copy to `~/.hermes/plugins/hyper`                                                                                     | `hyper_call_join()` (1-click approve) or pass `link`       | Zero external Python dependencies (pure `asyncio` RFC-6455 WS + ACP + MCP + RFC 8628 device login), registers as a native Hermes platform + tools + hooks    |

## Shared Core

- [`harnesses/agent-bridge`](./agent-bridge) (`@hypervideo/agent-bridge`): Zero-dependency TypeScript core (RFC-6455 WebSocket client with `Authorization: Bearer`, Virtual ACP Session host, in-process `hyper-call` MCP tunnel, stdio MCP / Claude Channels server, compact pairing-code parser, and pure-TS ACP subprocess relay).

## Accepted Pairing Inputs

Every plugin accepts any format copied from Hyper's **More → Connect local agent** dialog:

1. **Compact pairing code**: `hyper_link_v1.<base64url({ u, t })>`
2. **Deep-link URI**: `hyper-agent://join?url=...&token=...`
3. **Legacy CLI snippet**: `HYPER_AGENT_LINK_TOKEN='...' hyper-agent connect 'wss://...' -- ...`
4. **Bare WebSocket URL + token**: `wss://.../link <token>` (or `HYPER_AGENT_LINK_TOKEN` env var)

## Verification

Run the full harness plugin verification script from the repo root:

```bash
./harnesses/test-all.sh
```
