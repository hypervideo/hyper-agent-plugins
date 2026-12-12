---
description: Join your live Hyper video call from this Claude Code session (zero-arg with 1-click approval, or with a pairing code)
argument-hint: [pairing-code-or-meeting-code]
allowed-tools: mcp__hyper__hyper_call_join, mcp__hyper__hyper_call_login, mcp__hyper__hyper_call_status
---

Connect this Claude Code session to the user's live Hyper video call using the `hyper_call_join` MCP tool:

- If `$ARGUMENTS` is empty, call `hyper_call_join({})` with NO arguments. This finds the user's active Hyper call and pops a 1-click **Approve** prompt inside their call.
- If `$ARGUMENTS` is non-empty, call `hyper_call_join({ link: "$ARGUMENTS" })`.

If `hyper_call_join` says the user is not signed in yet, either run `hyper_call_login({})` and give them the browser link + short code to approve once (or offer that they can paste a one-time `hyper_link_v1...` pairing code from Hyper's **More → Connect local agent** dialog).

After `hyper_call_join` succeeds, concisely report:

1. That Claude Code is connected to the Hyper call.
2. Which meeting tools are available (e.g. `post_chat`, open-canvas tools).
3. Remind the user that spoken requests from the call will stream directly into this session (when launched with `--channels plugin:hyper@hypervideo-plugins`) and can be stopped at any time with `/hyper:leave`.
