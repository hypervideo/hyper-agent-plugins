---
description: Join a live Hyper video call from this Claude Code session
argument-hint: <pairing-code-or-link>
allowed-tools: mcp__hyper__hyper_call_join, mcp__hyper__hyper_call_status
---

Connect this Claude Code session to the live Hyper video call using the `hyper_call_join` MCP tool with:

- `link`: `$ARGUMENTS`

If `$ARGUMENTS` is empty, ask the user to paste the pairing code (`hyper_link_v1...`) or link snippet from Hyper's **More → Connect local agent** dialog.

After `hyper_call_join` succeeds, concisely report:

1. That Claude Code is connected to the Hyper call.
2. Which meeting tools are available (e.g. `post_chat`, open-canvas tools).
3. Remind the user that spoken requests from the call will stream directly into this session (when launched with `--channels plugin:hyper@hypervideo-plugins`) and can be stopped at any time with `/hyper:leave`.
