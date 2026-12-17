---
name: hyper-call
description: Connect this Antigravity session to a live Hyper video call via hyper-headless-cli and Hyper canonical MCP
---

# Hyper Video Call Skill (Antigravity)

1. Sign in once with `hyper_call_login` (or `~/.hyper/bin/hyper-headless-cli login`).
2. Configure optional local duplex voice in `~/.config/hyper/agent.toml` via `hyper-headless-cli setup`.
3. Call `hyper_call_join({})` with no arguments to join your active Hyper call as an attested Agent tile (or pass `meeting_code`).
4. Receive spoken requests via `hyper_call_wait_for_request`, report milestones with `hyper_call_report_tool({ turn_id, step })`, and use canonical Hyper MCP tools (`hyper_call_tool`) for documents, canvases, meetings, transcripts, summaries, links, files, calendars, and workspaces.
5. Finish every spoken request by calling `hyper_call_reply({ turn_id, answer, tile_summary })` with a concise plain-text spoken answer.
6. Call `hyper_call_leave({})` when done.
