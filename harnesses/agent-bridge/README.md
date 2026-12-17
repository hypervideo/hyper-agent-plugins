# `@hypervideo/agent-bridge`

Zero-dependency TypeScript harness wrapper connecting coding agents (Claude Code, OpenCode, Antigravity, Pi, Codex) to live Hyper video calls by driving local `hyper-headless-cli` (`join --stdio-bridge`) and `hyper-lite`'s canonical `/mcp` server.

## Quick start

1. Install `hyper-headless-cli` (into `~/.hyper/bin/hyper-headless-cli` or on `PATH`).
2. Sign in once: `hyper-headless-cli login` (or call `hyper_call_login` inside your harness).
3. Optionally configure local duplex voice in `~/.config/hyper/agent.toml`:
   `hyper-headless-cli setup --provider openai-realtime --api-key-env OPENAI_API_KEY`
4. Inside your coding harness, join your active call with zero arguments (`/hyper:join` or `hyper_call_join`).
