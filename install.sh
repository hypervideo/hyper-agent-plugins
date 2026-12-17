#!/usr/bin/env bash
set -euo pipefail

# Installer for Hyper coding-agent plugins + local `hyper-headless-cli`.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- <target>
# Targets: cli | claude-code | codex | opencode | pi | antigravity | hermes

PLUGINS_RELEASE_BASE="https://github.com/hypervideo/hyper-agent-plugins/releases/latest/download"
CLI_RELEASE_BASE="https://github.com/hypervideo/hyper-plugins/releases/latest/download"
TARGET="${1:-}"

usage() {
  cat <<'USAGE'
Hyper Agent Plugins — installer

Usage:
  install.sh <target>

Targets:
  cli           Download hyper-headless-cli into ~/.hyper/bin/hyper-headless-cli
  claude-code   Print native Claude Code marketplace install commands
  codex         Print native Codex marketplace install commands
  opencode      Install @hypervideo/opencode-plugin tarball
  pi            Install @hypervideo/pi-hyper via pi install
  antigravity   Extract Antigravity plugin into ~/.gemini/antigravity/plugins/hyper
  hermes        Extract pure-Python Hermes plugin into ~/.hermes/plugins/hyper
USAGE
}

install_headless_cli() {
  local os arch triple dest
  os="$(uname -s)"
  arch="$(uname -m)"
  case "${os}:${arch}" in
    Darwin:arm64) triple="aarch64-apple-darwin" ;;
    Darwin:x86_64) triple="x86_64-apple-darwin" ;;
    Linux:x86_64) triple="x86_64-unknown-linux-gnu" ;;
    *)
      echo "Unsupported platform ${os}/${arch}; build from source in hypervideo/hyper-plugins (worker/headless-cli)." >&2
      exit 1
      ;;
  esac
  dest="${HYPER_BIN_DIR:-$HOME/.hyper/bin}"
  mkdir -p "$dest"
  curl -fsSL "$CLI_RELEASE_BASE/hyper-headless-cli-${triple}.tar.gz" | tar -xz -C "$dest"
  chmod +x "$dest/hyper-headless-cli"
  echo "Installed hyper-headless-cli to $dest/hyper-headless-cli"
  echo "Next:"
  echo "  $dest/hyper-headless-cli login"
  echo "  $dest/hyper-headless-cli setup --provider openai-realtime --api-key-env OPENAI_API_KEY"
}

case "$TARGET" in
  cli)
    install_headless_cli
    ;;
  claude-code)
    cat <<'MSG'
1. Install hyper-headless-cli (once):
  curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- cli
2. Install the Claude Code plugin:
  claude plugin marketplace add hypervideo/hyper-agent-plugins
  claude plugin install hyper@hypervideo-plugins
3. Start Claude with the channel enabled:
  claude --channels plugin:hyper@hypervideo-plugins
Inside Claude Code: /hyper:login (once), then /hyper:join
MSG
    ;;
  codex)
    cat <<'MSG'
1. Install hyper-headless-cli (once):
  curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- cli
2. Install the Codex plugin:
  codex plugin marketplace add hypervideo/hyper-agent-plugins
  codex plugin add hyper@hypervideo-plugins
Inside Codex: "Sign in to Hyper" (once), then "Join my Hyper call"
MSG
    ;;
  opencode)
    npm install "$PLUGINS_RELEASE_BASE/hypervideo-opencode-plugin.tgz"
    echo 'Add "@hypervideo/opencode-plugin" to "plugin" in opencode.json, install hyper-headless-cli (`install.sh cli`), then run /hyper login and /hyper join.'
    ;;
  pi)
    pi install "git:github.com/hypervideo/hyper-agent-plugins"
    echo "Installed! Install hyper-headless-cli (\`install.sh cli\`), then inside Pi run /hyper login and /hyper join."
    ;;
  antigravity)
    DEST="${HYPER_ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/antigravity/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "$PLUGINS_RELEASE_BASE/hyper-antigravity-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Antigravity plugin into $DEST (requires hyper-headless-cli via \`install.sh cli\`)."
    ;;
  hermes)
    DEST="${HYPER_HERMES_PLUGIN_DIR:-$HOME/.hermes/plugins/hyper}"
    mkdir -p "$DEST"
    curl -fsSL "$PLUGINS_RELEASE_BASE/hyper-hermes-plugin.tar.gz" | tar -xz -C "$DEST"
    echo "Installed Hermes plugin into $DEST (pure Python stdlib + hyper-headless-cli)."
    ;;
  *)
    usage
    exit 1
    ;;
esac
