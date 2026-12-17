# Hyper Coding-Agent Harnesses

All 6 harness plugins wrap local `hyper-headless-cli join --stdio-bridge` (attested `Agent` workload admission, canonical room transcription wake-word, local `~/.config/hyper/agent.toml` duplex voice, bidirectional Hyper Core tile controls) and connect directly to `hyper-lite`'s canonical `/mcp` endpoint for chat, canvas, and docs.

| Package | Harness | Transport |
| --- | --- | --- |
| `agent-bridge` | Shared TS driver + MCP/Channels server | `hyper-headless-cli` NDJSON + Hyper `/mcp` |
| `claude-code` | Claude Code (Channels + Marketplace) | `agent-bridge claude-channel` |
| `codex` | OpenAI Codex CLI (Marketplace + `codex app-server`) | `agent-bridge codex-plugin` / `hyper-codex` |
| `opencode` | OpenCode plugin | `HyperCallSession` |
| `pi` | Pi Coding Agent extension | `HyperCallSession` |
| `antigravity` | Antigravity (`agy`) MCP + Conversations client | `agent-bridge mcp-server` |
| `hermes` | Hermes Agent (pure Python stdlib) | `asyncio` subprocess + Hyper `/mcp` |

Run `./harnesses/test-all.sh` to build, typecheck, bundle, and test all 7 packages.
