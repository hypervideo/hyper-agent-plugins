# Hyper Agent Plugins

Connect your coding agent directly into a live **Hyper** video call through its native plugin interface — powered locally by **`hyper-headless-cli`** (from `hypervideo/hyper-plugins`) and **`hyper-lite`'s canonical `/mcp` server**.

## How it works

1. **Authenticate once** (`hyper-headless-cli login` or `/hyper:login`) using RFC 8628 OAuth Device Flow (`~/.hyper/auth.json`).
2. **Optional duplex voice** (`hyper-headless-cli setup`) writes `~/.config/hyper/agent.toml` (`openai-realtime` with configurable `base_url`/`api_key_env`/`api_key_cmd`, or `none` for transcript-only).
3. **Join any active call with zero arguments** (`/hyper:join` or `hyper_call_join`):
   - `hyper-headless-cli` joins the room directly as an attested `Agent` workload tile (`POST /v1/agent/join`).
   - Wake-word listening uses Hyper's **canonical room transcription** when enabled on the call, and automatically locks to **Manual Listen** mode when transcription is off (never enabling transcription behind the user's back).
   - Live tile controls (`Listen`, `Wake word`, `Allow others`, `Dismiss`) flow bidirectionally over Hyper Core plugin messages (`agent` / `agent-control`).
   - Canonical Hyper workspace tools (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) flow directly through Hyper's **`/mcp`** endpoint.

---

## Step 0: Install `hyper-headless-cli`

```bash
curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- cli
~/.hyper/bin/hyper-headless-cli login
~/.hyper/bin/hyper-headless-cli setup --provider openai-realtime --api-key-env OPENAI_API_KEY
```

---

## Install a Harness Plugin

### 1. Claude Code (Native Marketplace + Channels)

```bash
claude plugin marketplace add hypervideo/hyper-agent-plugins
claude plugin install hyper@hypervideo-plugins
claude --channels plugin:hyper@hypervideo-plugins
```

Run `/hyper:login` once, then `/hyper:join` in any active Hyper call.

### 2. OpenAI Codex CLI (Native Marketplace)

```bash
codex plugin marketplace add hypervideo/hyper-agent-plugins
codex plugin add hyper@hypervideo-plugins
```

Ask `"Sign in to Hyper"` once, then `"Join my Hyper call"`.

### 3. OpenCode

```bash
npm install https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-opencode-plugin.tgz
```

Add `"@hypervideo/opencode-plugin"` to `"plugin"` in `opencode.json`, then run `/hyper login` and `/hyper join`.

### 4. Pi Coding Agent

```bash
pi install git:github.com/hypervideo/hyper-agent-plugins
```

Run `/hyper login`, then `/hyper join`.

### 5. Antigravity (`agy`)

```bash
mkdir -p ~/.gemini/antigravity/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-antigravity-plugin.tar.gz | tar -xz -C ~/.gemini/antigravity/plugins/hyper
```

Ask Antigravity to `"Sign in to Hyper"`, then `"Join my Hyper call"`.

### 6. Hermes Agent (Pure Python stdlib)

```bash
mkdir -p ~/.hermes/plugins/hyper && \
  curl -fsSL https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-hermes-plugin.tar.gz | tar -xz -C ~/.hermes/plugins/hyper
```

Call `hyper_call_login()` once, then `hyper_call_join()`.

## License

MPL-2.0
