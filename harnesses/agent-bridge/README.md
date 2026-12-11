# `@hypervideo/agent-bridge`

Zero-dependency TypeScript core and CLI that connects native coding-agent harness plugins directly to live Hyper video calls — no `curl | sh` installer or native binary required.

## What it provides

1. **Gateway WebSocket Link (`HyperCallLink` + `WsClient`)** — RFC-6455 WebSocket client over `node:http`/`node:https` that sends `Authorization: Bearer <token>` on Node 22+ and Bun, speaking the exact JSON frame protocol (`hello`, `acp`, `mcp-open`, `mcp`, `mcp-close`, `exit`) implemented by `worker/agent-connector`.
2. **Virtual ACP Session Host (`HyperCallSession`)** — lets in-process harness plugins (OpenCode, Claude Code, Antigravity, Pi, Codex app-server) act directly as the ACP agent in a Hyper call, streaming live tool progress and spoken updates while supporting instant barge-in cancellation (`session/cancel`).
3. **In-Process `hyper-call` MCP Tunnel (`HyperCallMcpClient`)** — exposes `post_chat`, meeting transcript/participants, and open-canvas tools (`hyper_get_open_canvas`, `hyper_use_canvas_tool`, …) straight over the same WebSocket link.
4. **Stdio MCP & Claude Code Channels Server (`HyperMcpServer`)** — runs as `hyper-agent claude-channel` (emitting `notifications/claude/channel`) or `hyper-agent mcp-server` (standard MCP pull/interactive mode).
5. **Pure-TS ACP Subprocess Relay (`runAcpRelay`)** — drop-in `hyper-agent connect` replacement for ACP binaries (`codex-acp`, `claude-agent-acp`, `agy acp`, `opencode acp`) with an automatic private Unix-socket MCP bridge.

## Pairing input formats

`parsePairingInput` accepts any format copied from Hyper's **Connect local agent** dialog:

- Pairing code: `hyper_link_v1.<base64url({ url, token })>`
- Deep-link URI: `hyper-agent://join?url=...&token=...`
- Legacy CLI snippet: `HYPER_AGENT_LINK_TOKEN='...' hyper-agent connect 'wss://...' -- ...`
- Bare WebSocket URL + token (`<url> <token>` or `HYPER_AGENT_LINK_TOKEN` env var)

## CLI usage

```bash
# Claude Code Channels stdio server
npx -y @hypervideo/agent-bridge claude-channel

# Standard MCP stdio server (Antigravity, Codex, generic MCP clients)
npx -y @hypervideo/agent-bridge mcp-server

# Zero-binary ACP subprocess relay
npx -y @hypervideo/agent-bridge connect hyper_link_v1.<code...> -- codex-acp
```
