---
description: Join your active Hyper video call from this Claude Code session via hyper-headless-cli
argument-hint: [meeting-code]
allowed-tools: mcp__plugin_hyper_hyper__hyper_call_join, mcp__plugin_hyper_hyper__hyper_call_login, mcp__plugin_hyper_hyper__hyper_call_status, mcp__plugin_hyper_hyper__hyper_call_sessions, mcp__hyper__hyper_call_join, mcp__hyper__hyper_call_login, mcp__hyper__hyper_call_status, mcp__hyper__hyper_call_sessions
---

Connect this Claude Code session to the user's live Hyper video call using the `hyper_call_join` MCP tool:

- If `$ARGUMENTS` is empty, call `hyper_call_join({})` with NO arguments. `hyper-headless-cli` automatically joins the user's active Hyper call as an attested Agent tile.
- If `$ARGUMENTS` is non-empty, call `hyper_call_join({ meeting_code: "$ARGUMENTS" })`.

If `hyper_call_join` says the user is not signed in yet, call `hyper_call_login({ wait: false })` and show them the browser link + short code to approve once.

After `hyper_call_join` succeeds, concisely report:

1. That Claude Code is connected to the Hyper call (and whether wake-word listening or manual Listen mode is active based on `wakeWordAvailable`).
2. Whether local duplex voice (`voiceEnabled`) is configured (if false, mention `hyper-headless-cli setup` to configure `~/.config/hyper/agent.toml`).
3. Remind the user that spoken requests from the call stream directly into this session (when launched with `--channels plugin:hyper@hypervideo-plugins`) and can be ended anytime with `/hyper:leave`.
