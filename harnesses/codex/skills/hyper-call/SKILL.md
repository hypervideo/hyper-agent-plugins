---
name: hyper-call
description: Connect this OpenAI Codex session to a live Hyper video call via hyper-headless-cli and Hyper canonical MCP
---

# Hyper Video Call Skill (Codex)

1. Sign in once with `hyper_call_login` (or `~/.hyper/bin/hyper-headless-cli login`).
2. Configure optional local duplex voice in `~/.config/hyper/agent.toml` with `hyper-headless-cli setup`.
3. Call `hyper_call_join({})` with no arguments to join your active Hyper call as an attested Agent tile (or pass `meeting_code` when in multiple calls).
4. Incoming spoken requests are queued onto your active Codex thread with a `turn_id`.
5. Optionally report milestones with `hyper_call_report_tool` so the Hyper agent tile task list stays current.
6. Use canonical Hyper MCP tools (`hyper_call_tool` or proxied tools) for meeting chat, open canvas, or docs only when asked or useful.
7. Always finish each spoken request by calling `hyper_call_reply({ turn_id, answer, tile_summary })` with a concise, conversational plain-text spoken answer.
8. Call `hyper_call_leave({})` when finished.

For standalone headless Codex sessions, you can also run `hyper-codex connect` (backed by `codex app-server` and `hyper-headless-cli`).
