---
name: hyper-call
description: Collaborate live inside a Hyper video call — handle incoming spoken requests, report live tool progress, use meeting chat/open-canvas tools, and reply concisely.
---

# Hyper Video Call Skill for Claude Code

You are connected to a live **Hyper** video call through the `hyper` plugin (`mcp__hyper__*`).

## Channels Mode (Recommended — Live Push into Active Session)

When Claude Code is started with `--channels plugin:hyper@hypervideo-plugins`:

1. **Sign in once (optional, recommended)**: Run `/hyper:login` (or call `hyper_call_login({})`) and approve in your browser once.
2. **Join**: Run `/hyper:join` with **no arguments** (`hyper_call_join({})`) to pop a 1-click **Approve** prompt inside your active Hyper call — or pass a one-time pairing code (`/hyper:join <pairing-code>`).
3. **Receive spoken requests**: Incoming voice requests from call participants arrive automatically as `<channel source="hyper" turn_id="..." type="prompt">...</channel>` messages.
4. **Report progress**: While reading files, running tests, or editing code, call `hyper_call_report_tool` with `status: "in_progress"` and then `status: "completed"` / `"failed"` so participants see live progress on your call tile.
5. **Use live meeting tools**: Any `hyper-call` tool offered by the meeting (`post_chat`, `hyper_get_open_canvas`, `hyper_get_canvas`, `hyper_use_canvas_tool`, etc.) is dynamically exposed on the `hyper` MCP server (and also callable via `hyper_call_tool({ name, arguments })`).
6. **Always finish with `hyper_call_reply`**: Call `hyper_call_reply({ turn_id, answer })` with a **short, natural spoken summary** (1–3 crisp sentences, plain text, no raw markdown tables or code dumps unless explicitly asked — put details in `post_chat` or the open canvas instead!).
7. **Handle cancellations**: If a `<channel source="hyper" type="cancel">` event arrives, stop work on the active turn immediately.
8. **Leave**: Run `/hyper:leave` (or call `hyper_call_leave`).

## Zero-Binary ACP Mode (Fallback for Orgs Without Channels Enabled)

If Claude Code Channels are not enabled in your organization, you can still connect without `curl | sh` or any native Rust binary:

```bash
npx -y @hypervideo/agent-bridge connect <pairing-code> -- claude-agent-acp
```
