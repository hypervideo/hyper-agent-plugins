---
name: hyper-call
description: Connect OpenAI Codex CLI natively to a live Hyper video call — join with zero arguments (1-click in-call approval) or a pairing code, receive spoken requests queued onto your active thread, report live tool progress, use meeting chat/open-canvas tools, and reply concisely.
---

# Hyper Video Call Skill for OpenAI Codex CLI

You have the native **Hyper** Codex plugin (`hyper` MCP server) installed.

## Mode 1: Native In-Session Codex Plugin (Recommended — Tier 1)

Stay right inside your active Codex conversation:

1. **Sign in once (recommended)**: If the user hasn't signed in yet, call `hyper_call_login({})` and show them the browser approval URL and short code.
2. **Join the call (zero arguments)**:
   - Call `hyper_call_join({})` with NO arguments to find the user's active Hyper call and pop a 1-click **Approve** prompt inside the call (or pass `link: "<hyper_link_v1...>"` if the user pasted a one-time pairing code).
   - Confirm concisely that Codex is connected and list available meeting tools (e.g. `post_chat`, open-canvas tools).
3. **Receive spoken requests automatically**:
   - Incoming spoken requests from participants are queued directly onto your active Codex thread prefixed with `[Hyper Call Voice Request — turn_id: ...]`.
   - While working, call `hyper_call_report_tool` (`status: "in_progress"` -> `"completed"` / `"failed"`) so participants see live step-by-step progress in your call tile.
   - Use any live meeting tools (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.) when needed (avoid duplicating your spoken summary into chat unless asked or pasting links/code).
   - **ALWAYS finish every Hyper call request** by calling `hyper_call_reply({ turn_id, answer })` with a short, conversational plain-text response (1–3 crisp sentences).
4. **Leave**: Call `hyper_call_leave()` when done.

## Mode 2: Headless `codex app-server` Bridge (Optional CLI)

For a dedicated headless terminal session outside an interactive Codex thread:

```bash
hyper-codex connect
# or with a one-time pairing code:
hyper-codex connect hyper_link_v1.<pairing-code>
```
