#!/usr/bin/env bash
set -euo pipefail

# Zero-auth preview installer for Hyper coding-agent plugins.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- <harness>
# Harnesses: claude-code | opencode | pi | antigravity | hermes | codex | cli

RELEASE_BASE="https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download"
HARNESS="${1:-}"

usage() {
  cat <<'EOF'
Hyper Agent Plugins — zero-auth preview installer

Usage:
  install.sh <harness>

Harnesses:
  claude-code   Print native Claude Code marketplace install commands
  opencode      Install @hypervideo/opencode-plugin tarball globally or into current project
  pi            Install @hypervideo/pi-hyper via pi install
  antigravity   Extract Antigravity plugin into ~/.gemini/antigravity/plugins/hyper
  hermes        Extract pure-Python Hermes plugin into ~/.hermes/plugins/hyper
  codex         Install hyper-codex CLI globally via npm + extract Codex plugin to ~/.codex/plugins/hyper
  cli           Install standalone hyper-agent CLI globally via npm
EOF
}

case "$HARNESS" in
  claude-code)
    cat <<'EOF'
Run inside Claude Code (or terminal):
  claude plugin marketplace add hypervideo/hyper-agent-plugins
  claude plugin install hyper@hypervideo-plugins
Then start Claude with the channel enabled:
  claude --channels plugin:hyper@hypervideo-plugins
EOF
    ;;
  opencode)
    echo "Installing @hypervideo/opencode-plugin (self-contained, zero-auth)..."
    npm install "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-opencode-plugin.tgz"
    echo 'Add "@hypervideo/opencode-plugin" to "plugin" in your opencode.json, then run /hyper join <pairing-code>.'
    ;;
  pi)
    echo "Installing @hypervideo/pi-hyper into Pi..."
    pi install "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-pi-hyper.tgz"
    echo "Installed! Inside Pi, run: /hyper join <pairing-code>"
    ;;
  antigravity)
    DEST="${HYPER_ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/antigravity/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-antigravity-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Antigravity plugin into $DEST"
    ;;
  hermes)
    DEST="${HYPER_HERMES_PLUGIN_DIR:-$HOME/.hermes/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-hermes-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Hermes plugin into $DEST (zero external Python dependencies)."
    ;;
  codex)
    echo "Installing hyper-codex CLI globally (self-contained, zero-auth)..."
    npm install -g "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-codex-plugin.tgz"
    DEST="${HYPER_CODEX_PLUGIN_DIR:-$HOME/.codex/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hyper-codex-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed hyper-codex CLI and Codex plugin bundle into $DEST"
    ;;
  cli)
    echo "Installing standalone hyper-agent CLI globally (self-contained, zero-auth)..."
    npm install -g "https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download/hypervideo-agent-bridge.tgz"
    echo "Installed! Run: hyper-agent connect <pairing-code> -- <your-acp-command>"
    ;;
  *)
    usage
    exit 1
    ;;
esac
