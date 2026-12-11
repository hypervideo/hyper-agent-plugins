# Hyper Agent Plugins (Zero-Auth Preview Distribution)

Connect your coding agent directly into a live **Hyper** video call through its native plugin interface — **no npm auth, no GitHub token, and no platform-specific Rust binary required**.

Every release bundle is **100% self-contained** (zero third-party runtime dependencies; `@hypervideo/agent-bridge` is pre-bundled inside every package) and speaks the Hyper gateway WebSocket link protocol (`wss://.../link`).

---

## Quick Install (Zero Auth)

### 1. Claude Code (Native Marketplace)

```bash
claude plugin marketplace add hypervideo/hyper-agent-plugins
claude plugin install hyper@hypervideo-plugins
claude --channels plugin:hyper@hypervideo-plugins
```

Then inside Claude Code: `/hyper:join <pairing-code-or-connect-command>`.

### 2. Pi Coding Agent

```bash
# Either directly via git:
pi install git:github.com/hypervideo/hyper-agent-plugins

# Or from the latest self-contained release tarball:
pi install https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-pi-hyper.tgz
```

Then inside Pi: `/hyper join <pairing-code-or-connect-command>`.

### 3. OpenCode

```bash
npm install https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-opencode-plugin.tgz
```

Then add `"@hypervideo/opencode-plugin"` to `"plugin"` in `opencode.json`, and run `/hyper join <pairing-code-or-connect-command>`.

### 4. Antigravity (`agy`)

```bash
mkdir -p ~/.gemini/antigravity/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-antigravity-plugin.tar.gz | tar -xz -C ~/.gemini/antigravity/plugins/hyper
```

### 5. Hermes Agent (Pure Python stdlib)

```bash
mkdir -p ~/.hermes/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-hermes-plugin.tar.gz | tar -xz -C ~/.hermes/plugins/hyper
```

### 6. OpenAI Codex CLI

```bash
npm install -g https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-codex-plugin.tgz
hyper-codex connect <pairing-code-or-connect-command>
```

*(Optional Codex plugin bundle: `mkdir -p ~/.codex/plugins/hyper && curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-codex-plugin.tar.gz | tar -xz -C ~/.codex/plugins/hyper`)*

### Standalone `hyper-agent` CLI (any ACP agent)

```bash
npm install -g https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-agent-bridge.tgz
hyper-agent connect <pairing-code> -- <your-acp-command>
```

### One-line helper (any harness)

```bash
curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- <claude-code|opencode|pi|antigravity|hermes|codex|cli>
```

---

## Accepted Pairing Inputs

Every plugin accepts any format copied from Hyper's **More → Connect local agent** dialog:

1. **Compact pairing code**: `hyper_link_v1.<base64url({ u, t })>`
2. **Deep-link URI**: `hyper-agent://join?url=...&token=...`
3. **CLI snippet**: `HYPER_AGENT_LINK_TOKEN='...' hyper-agent connect --url 'wss://...' -- ...`
4. **Bare WebSocket URL + token**: `wss://.../link <token>` (or `HYPER_AGENT_LINK_TOKEN` env var)

## License

MPL-2.0
