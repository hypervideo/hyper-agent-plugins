---
name: hyper-call
description: Connect OpenAI Codex CLI to a live Hyper video call — use the hyper MCP server in an interactive session or launch the native codex app-server bridge without curl | sh.
---

# Hyper Video Call Skill for OpenAI Codex CLI

## Mode 1: Dedicated `codex app-server` Bridge (Recommended for Hands-Free Calls)

Connect Codex directly to a Hyper call using Codex's built-in `codex app-server` JSON-RPC protocol — **no `curl | sh` or Rust binary required**:

```bash
npx -y @hypervideo/codex-plugin connect hyper_link_v1.<pairing-code>
```

Or using `codex-acp` if you prefer the ACP adapter:

```bash
npx -y @hypervideo/agent-bridge connect hyper_link_v1.<pairing-code> -- codex-acp
```

## Mode 2: Interactive Codex Session via `hyper` MCP Server

When the `hyper` plugin is installed in Codex (`mcp.json` / `~/.codex/config.toml`):

1. Call `hyper_call_join({ link: "<pairing-code>" })` with the code copied from Hyper's **More → Connect local agent** dialog.
2. Call `hyper_call_wait_for_request({ timeout_ms: 60000 })` to receive spoken requests from participants.
3. Report milestones with `hyper_call_report_tool`, use meeting tools (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`) via `hyper_call_tool` or direct MCP calls, and finish each turn with `hyper_call_reply({ turn_id, answer })` using concise plain-text answers.
4. Call `hyper_call_leave()` when done.
