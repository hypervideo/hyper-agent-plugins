---
name: hyper-call
description: Connect Antigravity (agy) to a live Hyper video call to listen for spoken requests, report live tool activity, interact with meeting chat and open canvases, and reply concisely.
---

# Hyper Video Call Skill for Antigravity (`agy`)

You have two seamless ways to join a live Hyper video call — zero `curl | sh` or native binary download needed.

## Mode 1: In-Session MCP Bridge (Active Conversation)

Use the `hyper` MCP server installed by this plugin to join from your **current** Antigravity conversation:

1. Ask the user for (or take) the pairing code (`hyper_link_v1...`) copied from Hyper's **More → Connect local agent** dialog.
2. Call `hyper_call_join({ link: "<pairing-code>" })`.
3. Optionally tag this conversation with `"hyper-call"` via Antigravity's `ConversationService` (`UpdateConversation`) so it is easy to spot in the sidebar.
4. Loop while in the call:
   - Call `hyper_call_wait_for_request({ timeout_ms: 60000 })` to receive the next spoken request from a participant.
   - If `has_request` is `true`:
     - Report key actions with `hyper_call_report_tool` (`status: "in_progress"` -> `"completed"` / `"failed"`).
     - Execute workspace tools and/or live meeting tools (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.).
     - Finish the turn with `hyper_call_reply({ turn_id, answer })` using concise conversational text.
5. When finished, call `hyper_call_leave()`.

## Mode 2: Dedicated Headless `agy acp` Bridge

To attach a dedicated Antigravity ACP agent session directly to the call from any terminal (with full automatic barge-in cancellation and tunneled `hyper-call` MCP tools):

```bash
npx -y @hypervideo/agent-bridge connect hyper_link_v1.<pairing-code> -- agy acp
```
