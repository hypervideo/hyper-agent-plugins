---
name: hyper-call
description: Collaborate live inside a Hyper video call — handle incoming spoken requests, report live progress, use canonical Hyper MCP meeting tools, and reply concisely.
allowed-tools: mcp__plugin_hyper_hyper__hyper_call_login, mcp__plugin_hyper_hyper__hyper_call_sessions, mcp__plugin_hyper_hyper__hyper_call_join, mcp__plugin_hyper_hyper__hyper_call_status, mcp__plugin_hyper_hyper__hyper_call_report_tool, mcp__plugin_hyper_hyper__hyper_call_reply, mcp__plugin_hyper_hyper__hyper_call_say, mcp__plugin_hyper_hyper__hyper_call_tool, mcp__plugin_hyper_hyper__hyper_call_leave, mcp__hyper__hyper_call_login, mcp__hyper__hyper_call_sessions, mcp__hyper__hyper_call_join, mcp__hyper__hyper_call_status, mcp__hyper__hyper_call_report_tool, mcp__hyper__hyper_call_reply, mcp__hyper__hyper_call_say, mcp__hyper__hyper_call_tool, mcp__hyper__hyper_call_leave
---

# Hyper Video Call Skill for Claude Code

You are connected to a live **Hyper** video call through the `hyper` plugin (`mcp__plugin_hyper_hyper__*` for plugin installs, or `mcp__hyper__*` for manual `.mcp.json` installs), backed by local `hyper-headless-cli` and Hyper's canonical `/mcp` server.

## Channels Mode (Live Push into Active Session)

When Claude Code is started with `--channels plugin:hyper@hypervideo-plugins`:

1. **Sign in once**: Run `/hyper:login` (or call `hyper_call_login({})`) and approve in your browser once (`~/.hyper/auth.json`).
2. **Join**: Run `/hyper:join` with **no arguments** (`hyper_call_join({})`) to join your active Hyper call as an attested Agent tile — or pass `meeting_code` when in multiple calls (`/hyper:join <meeting-code>`).
3. **Receive spoken requests**: Incoming voice requests from call participants arrive automatically as `<channel source="hyper" turn_id="..." type="prompt">...</channel>` messages.
4. **Report progress**: While reading files, running tests, or editing code, call `hyper_call_report_tool({ turn_id, step })` so participants see live progress on your call tile.
5. **Use live meeting tools**: Canonical Hyper `/mcp` tools from `HyperMcpToolCatalog` (`hyper_list_documents`, `hyper_list_meetings`, `hyper_get_meeting_summary`, `hyper_list_meeting_transcripts`, `hyper_get_meeting_links`, `hyper_list_meeting_files`, `hyper_get_meeting_session`, `hyper_create_meeting`, etc.) are dynamically exposed on the `hyper` MCP server (and also callable via `hyper_call_tool({ name, arguments })`).
6. **Always finish with `hyper_call_reply`**: Call `hyper_call_reply({ turn_id, answer, tile_summary })` with a **short, natural spoken summary** (1–3 crisp sentences, plain text, no raw markdown tables or code dumps unless explicitly asked).
7. **Leave**: Run `/hyper:leave` (or call `hyper_call_leave({})`).
