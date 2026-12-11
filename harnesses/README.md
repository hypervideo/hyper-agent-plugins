# Native Coding-Agent Harness Plugins for Hyper Video Calls

Connect your favorite coding agent directly into a live **Hyper** video call through its native plugin ecosystem — replacing the `curl .../agent/install.sh | sh` shell script and platform-specific Rust binary download.

Every plugin speaks the exact gateway WebSocket link protocol (`wss://.../link` with `Authorization: Bearer <token>`, `hello`, `acp`, `mcp-open`/`mcp`/`mcp-close`, `exit`) implemented by `worker/agent-connector`, so **all 6 plugins work today against the existing Hyper self-hosted agent worker** with zero server changes.

## Supported Harnesses

### Tier 1 — Native In-Session Integration

| Harness                 | Directory / Package                                                                                                | Install                                                                                         | Join a Call                                                                                                               | Highlights                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **OpenCode**            | [`harnesses/opencode`](./opencode) (`@hypervideo/opencode-plugin`)                                                 | Add `"@hypervideo/opencode-plugin"` to `opencode.json` `"plugin"`                               | `/hyper join <code...>`                                                                                                   | Drives active session via `client.session.prompt`, streams tool hooks live, aborts via `client.session.abort`, exposes `hyper_post_chat` & open-canvas tools |
| **Claude Code**         | [`harnesses/claude-code`](./claude-code) + [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | `/plugin marketplace add hypervideo/hyper-plugins` → `/plugin install hyper@hypervideo-plugins` | `claude --channels plugin:hyper@hypervideo-plugins` then `/hyper:join <code...>`                                          | Live push via Claude Channels (`notifications/claude/channel`), dynamic `hyper-call` meeting/canvas tools, plus zero-binary ACP fallback                     |
| **Antigravity (`agy`)** | [`harnesses/antigravity`](./antigravity) (`@hypervideo/antigravity-plugin`)                                        | Install plugin dir `harnesses/antigravity` (`plugin.json` at root)                              | Ask Antigravity to join `<code...>` (`hyper_call_join`) or `npx -y @hypervideo/agent-bridge connect <code...> -- agy acp` | Native `mcp_config.json`, `rules/AGENTS.md`, `skills/hyper-call`, local `ConversationService` Connect-HTTP client, `"Antigravity"` wake word                 |
| **Pi Coding Agent**     | [`harnesses/pi`](./pi) (`@hypervideo/pi-hyper`)                                                                    | `pi install npm:@hypervideo/pi-hyper`                                                           | `/hyper join <code...>`                                                                                                   | Persistent live TUI status bar & activity widget (`setStatus` / `setWidget`), `sendUserMessage` + instant `ctx.abort()` on `"stop"`, native meeting tools    |
| **Hermes Agent**        | [`harnesses/hermes`](./hermes) (pure Python stdlib)                                                                | Copy to `~/.hermes/plugins/hyper`                                                               | `hyper_call_join(link="<code...>")` or `hyper` Messaging Gateway platform                                                 | Zero external Python dependencies (pure `asyncio` RFC-6455 WS + ACP + MCP), registers as a native Hermes platform + tools + tool hooks                       |

### Tier 2 — App-Server & Plugin Bundle

| Harness              | Directory / Package                                       | Install                                                        | Join a Call                                                                    | Highlights                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OpenAI Codex CLI** | [`harnesses/codex`](./codex) (`@hypervideo/codex-plugin`) | Install Codex plugin bundle `harnesses/codex` or run via `npx` | `npx -y @hypervideo/codex-plugin connect <code...>` (or MCP `hyper_call_join`) | Bridges directly onto Codex's built-in `codex app-server` JSON-RPC protocol (with `--acp` `codex-acp` fallback), streams tool items & deltas, interrupts via `turn/interrupt` |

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
