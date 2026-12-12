---
name: hyper-call
description: Connect Antigravity (agy) to a live Hyper video call to listen for spoken requests, report live tool activity, interact with meeting chat and open canvases, and reply concisely.
---

# Hyper Video Call Skill for Antigravity (`agy`)

You have two seamless ways to join a live Hyper video call — zero `curl | sh` or native binary download needed.

## Mode 1: In-Session MCP Bridge (Active Conversation)

Use the `hyper` MCP server installed by this plugin to join from your **current** Antigravity conversation:

1. **Zero-arg join (recommended)**: Call `hyper_call_join({})` with NO arguments to find the user's active Hyper call and pop a 1-click **Approve** prompt inside their call. (If not signed in yet, call `hyper_call_login({})` once and share the browser URL + short code, or pass a one-time `hyper_link_v1...` pairing code as `link`.)
2. Optionally tag this conversation with `"hyper-call"` via Antigravity's `ConversationService` (`UpdateConversation`) so it is easy to spot in the sidebar.
3. Loop while in the call:
   - Call `hyper_call_wait_for_request({ timeout_ms: 60000 })` to receive the next spoken request from a participant.
   - If `has_request` is `true`:
     - Report key actions with `hyper_call_report_tool` (`status: "in_progress"` -> `"completed"` / `"failed"`).
     - Execute workspace tools and/or live meeting tools (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.).
     - Finish the turn with `hyper_call_reply({ turn_id, answer })` using concise conversational text.
4. When finished, call `hyper_call_leave()`.

## Mode 2: Dedicated Headless `agy acp` Bridge

To attach a dedicated Antigravity ACP agent session directly to the call from any terminal (with full automatic barge-in cancellation and tunneled `hyper-call` MCP tools):

```bash
hyper-agent connect -- agy acp
# or with a one-time pairing code:
hyper-agent connect hyper_link_v1.<pairing-code> -- agy acp
```
