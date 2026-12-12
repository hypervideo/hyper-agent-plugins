#!/usr/bin/env bash
set -euo pipefail

# Zero-auth preview installer for Hyper coding-agent plugins.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- <harness>
# Harnesses: claude-code | codex | opencode | pi | antigravity | hermes | cli

RELEASE_BASE="https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download"
HARNESS="${1:-}"

usage() {
  cat <<'USAGE'
Hyper Agent Plugins — zero-auth preview installer

Usage:
  install.sh <harness>

Harnesses:
  claude-code   Print native Claude Code marketplace install commands
  codex         Print native Codex marketplace install commands
  opencode      Install @hypervideo/opencode-plugin tarball
  pi            Install @hypervideo/pi-hyper via pi install
  antigravity   Extract Antigravity plugin into ~/.gemini/antigravity/plugins/hyper
  hermes        Extract pure-Python Hermes plugin into ~/.hermes/plugins/hyper
  cli           Install standalone hyper-agent CLI globally via npm
USAGE
}

case "$HARNESS" in
  claude-code)
    cat <<'MSG'
Run:
  claude plugin marketplace add hypervideo/hyper-agent-plugins
  claude plugin install hyper@hypervideo-plugins
Then start Claude with the channel enabled:
  claude --channels plugin:hyper@hypervideo-plugins
Inside Claude Code: /hyper:login (once), then /hyper:join
MSG
    ;;
  codex)
    cat <<'MSG'
Run:
  codex plugin marketplace add hypervideo/hyper-agent-plugins
  codex plugin add hyper@hypervideo-plugins
Inside Codex: "Sign in to Hyper" (once), then "Join my Hyper call"
MSG
    ;;
  opencode)
    npm install "$RELEASE_BASE/hypervideo-opencode-plugin.tgz"
    echo 'Add "@hypervideo/opencode-plugin" to "plugin" in your opencode.json, then run /hyper login (once) and /hyper join.'
    ;;
  pi)
    pi install "git:github.com/hypervideo/hyper-agent-plugins"
    echo "Installed! Inside Pi, run /hyper login (once), then /hyper join."
    ;;
  antigravity)
    DEST="${HYPER_ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/antigravity/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "$RELEASE_BASE/hyper-antigravity-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Antigravity plugin into $DEST"
    ;;
  hermes)
    DEST="${HYPER_HERMES_PLUGIN_DIR:-$HOME/.hermes/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "$RELEASE_BASE/hyper-hermes-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Hermes plugin into $DEST (zero external Python dependencies)."
    ;;
  cli)
    npm install -g "$RELEASE_BASE/hypervideo-agent-bridge.tgz"
    echo "Installed! Run: hyper-agent login && hyper-agent connect -- <your-acp-command>"
    ;;
  *)
    usage
    exit 1
    ;;
esac
