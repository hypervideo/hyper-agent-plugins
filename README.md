# Hyper Agent Plugins (Zero-Auth Preview Distribution)

Connect your coding agent directly into a live **Hyper** video call through its native plugin interface — **no npm auth, no GitHub token, and no platform-specific Rust binary required**.

Every release bundle is **100% self-contained** (zero third-party runtime dependencies; `@hypervideo/agent-bridge` is pre-bundled inside every package) and supports both **zero-arg join with 1-click in-call approval** (sign in once via RFC 8628 device flow) and **one-time `hyper_link_v1...` pairing codes**.

---

## Quick Install (All 6 Harnesses — Tier 1 Native)

### 1. Claude Code (Native Marketplace)

```bash
claude plugin marketplace add hypervideo/hyper-agent-plugins
claude plugin install hyper@hypervideo-plugins
claude --channels plugin:hyper@hypervideo-plugins
```

Sign in once with `/hyper:login`, then join any active call with `/hyper:join` (1-click Approve inside Hyper) — or paste `/hyper:join <pairing-code>`.

### 2. OpenAI Codex CLI (Native Marketplace)

```bash
codex plugin marketplace add hypervideo/hyper-agent-plugins
codex plugin add hyper@hypervideo-plugins
```

Inside any Codex session, ask `"Sign in to Hyper"` once, then `"Join my Hyper call"` (1-click Approve inside Hyper) — or paste a one-time pairing code. Spoken requests are queued directly onto your active Codex thread via `codex queue --thread <id> --resume`.

### 3. OpenCode

```bash
npm install https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-opencode-plugin.tgz
```

Add `"@hypervideo/opencode-plugin"` to `"plugin"` in `opencode.json`. Sign in once with `/hyper login`, then run `/hyper join` (or `/hyper join <pairing-code>`).

### 4. Pi Coding Agent

```bash
pi install git:github.com/hypervideo/hyper-agent-plugins
```

Sign in once with `/hyper login`, then run `/hyper join` (or `/hyper join <pairing-code>`).

### 5. Antigravity (`agy`)

```bash
mkdir -p ~/.gemini/antigravity/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-antigravity-plugin.tar.gz | tar -xz -C ~/.gemini/antigravity/plugins/hyper
```

Ask Antigravity to `"Sign in to Hyper"` once, then `"Join my Hyper call"` (or paste a pairing code).

### 6. Hermes Agent (Pure Python stdlib)

```bash
mkdir -p ~/.hermes/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-hermes-plugin.tar.gz | tar -xz -C ~/.hermes/plugins/hyper
```

Call `hyper_call_login()` once, then `hyper_call_join()` (or pass `link="<pairing-code>"`).

### Standalone `hyper-agent` CLI (any ACP agent)

```bash
npm install -g https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-agent-bridge.tgz
hyper-agent login
hyper-agent connect -- <your-acp-command>
```

## License

MPL-2.0
