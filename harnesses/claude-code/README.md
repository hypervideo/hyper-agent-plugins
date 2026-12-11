# Hyper Plugin for Claude Code

Connect your active Claude Code session directly into a live Hyper video call via Claude Code's native plugin marketplace and Channels MCP server — zero `curl | sh` or Rust binary required.

## Install

Inside Claude Code:

```text
/plugin marketplace add hypervideo/hyper-plugins
/plugin install hyper@hypervideo-plugins
```

## Run with live voice push (Channels)

Start Claude Code with the Hyper channel enabled:

```bash
claude --channels plugin:hyper@hypervideo-plugins
```

Then inside the session:

1. Copy the pairing code (`hyper_link_v1...`) from Hyper's **More → Connect local agent** dialog.
2. Run `/hyper:join hyper_link_v1.<pairing-code>`.
3. Speak to **Claude** in the call — incoming requests push directly into your active session as `<channel source="hyper">` events, meeting tools (`post_chat`, open-canvas tools) appear automatically, and Claude replies directly back to the call.
4. Run `/hyper:leave` when finished.

## Enterprise / Non-Channels fallback (Zero-Binary ACP)

If your organization has not enabled Claude Code Channels:

```bash
npx -y @hypervideo/agent-bridge connect hyper_link_v1.<pairing-code> -- claude-agent-acp
```
