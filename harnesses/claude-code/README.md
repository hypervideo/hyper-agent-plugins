# Hyper Plugin for Claude Code

Native Claude Code Channels + Marketplace plugin powered by `hyper-headless-cli` and Hyper canonical `/mcp`.

## Setup

```bash
curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- cli
claude plugin marketplace add hypervideo/hyper-agent-plugins
claude plugin install hyper@hypervideo-plugins
claude --channels plugin:hyper@hypervideo-plugins
```

Inside Claude Code: `/hyper:login` (once), then `/hyper:join` in any active Hyper call.
