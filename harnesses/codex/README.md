# Hyper Plugin for OpenAI Codex CLI (`@hypervideo/codex-plugin`)

Connect OpenAI Codex CLI directly to live Hyper video calls via Codex's plugin bundle (`plugin.json` + `mcp.json` + `skills/hyper-call`) and a native `codex app-server` JSON-RPC bridge — zero `curl | sh` or Rust binary required.

## Install

Install the plugin bundle (`harnesses/codex`) in Codex CLI, or run the bridge directly via `npx`:

```bash
# Hands-free voice call driven by Codex's built-in app-server:
npx -y @hypervideo/codex-plugin connect hyper_link_v1.<pairing-code>

# Or with codex-acp (zero Rust binary):
npx -y @hypervideo/codex-plugin connect --acp hyper_link_v1.<pairing-code>
```

## Interactive MCP mode

When `mcp.json` is enabled in Codex, ask Codex inside any session:

- _"Join Hyper call `hyper_link_v1.<pairing-code>`"_ (`hyper_call_join`)
- Codex can listen for spoken requests (`hyper_call_wait_for_request`), post to chat (`post_chat`), edit open canvases (`hyper_use_canvas_tool`), and speak back (`hyper_call_reply`).
