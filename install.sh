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
  opencode      Install @hypervideo/opencode-plugin into ~/.config/opencode
  pi            Install @hypervideo/pi-hyper via pi install
  antigravity   Extract Antigravity plugin into ~/.gemini/antigravity/plugins/hyper
  hermes        Extract pure-Python Hermes plugin into ~/.hermes/plugins/hyper
USAGE
}

install_headless_cli() {
  local os arch triple dest staging
  os="$(uname -s)"
  arch="$(uname -m)"
  case "${os}:${arch}" in
    Darwin:arm64) triple="aarch64-apple-darwin" ;;
    Darwin:x86_64) triple="x86_64-apple-darwin" ;;
    Linux:x86_64) triple="x86_64-unknown-linux-gnu" ;;
    Linux:aarch64|Linux:arm64) triple="aarch64-unknown-linux-gnu" ;;
    *)
      echo "Unsupported platform ${os}/${arch}; build from source in hypervideo/hyper-plugins (worker/headless-cli)." >&2
      exit 1
      ;;
  esac
  dest="${HYPER_BIN_DIR:-$HOME/.hyper/bin}"
  mkdir -p "$dest"
  staging="$(mktemp -d "${dest}/.hyper-headless-cli.XXXXXX")"
  trap 'rm -rf "${staging:-}"' EXIT
  curl -fsSL "$CLI_RELEASE_BASE/hyper-headless-cli-${triple}.tar.gz" | tar -xz -C "$staging"
  if [ ! -f "$staging/hyper-headless-cli" ]; then
    echo "Release archive did not contain hyper-headless-cli binary." >&2
    exit 1
  fi
  chmod 755 "$staging/hyper-headless-cli"
  mv -f "$staging/hyper-headless-cli" "$dest/hyper-headless-cli"
  rm -rf "$staging"
  staging=""
  trap - EXIT
  echo "Installed hyper-headless-cli to $dest/hyper-headless-cli"
  echo "Next:"
  echo "  $dest/hyper-headless-cli login"
  echo "  $dest/hyper-headless-cli setup --provider openai-realtime --api-key-env OPENAI_API_KEY"
}

install_plugin_tarball() {
  local url="$1"
  local dest="${2%/}"
  local parent staging backup
  while [ "${dest%/}" != "$dest" ] && [ -n "${dest%/}" ]; do
    dest="${dest%/}"
  done
  if [ -z "$dest" ] || [ "$dest" = "/" ]; then
    echo "Invalid plugin destination path: '$2'" >&2
    exit 1
  fi
  parent="$(dirname "$dest")"
  mkdir -p "$parent"
  staging="$(mktemp -d "${parent}/.hyper-plugin-stage.XXXXXX")"
  backup=""
  trap 'rm -rf "${staging:-}"' EXIT

  curl -fsSL "$url" | tar -xz -C "$staging"

  if [ -e "$dest" ] || [ -L "$dest" ]; then
    backup="${parent}/.hyper-plugin-old.$$.$RANDOM"
    mv "$dest" "$backup"
  fi
  if mv "$staging" "$dest"; then
    staging=""
    if [ -n "$backup" ]; then
      rm -rf "$backup"
    fi
  else
    if [ -n "$backup" ] && { [ -e "$backup" ] || [ -L "$backup" ]; } && [ ! -e "$dest" ] && [ ! -L "$dest" ]; then
      mv "$backup" "$dest" || true
    fi
    exit 1
  fi
  trap - EXIT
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
    DEST="${HYPER_OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
    mkdir -p "$DEST"
    npm --prefix "$DEST" install --no-audit --no-fund "@opencode-ai/plugin" "$PLUGINS_RELEASE_BASE/hypervideo-opencode-plugin.tgz"
    cat <<MSG
Installed @hypervideo/opencode-plugin into $DEST.
Next:
  1. Add "@hypervideo/opencode-plugin" to "plugin" in $DEST/opencode.json
  2. Install hyper-headless-cli (once):
     curl -fsSL https://raw.githubusercontent.com/hypervideo/hyper-agent-plugins/main/install.sh | bash -s -- cli
  3. Inside OpenCode, run /hyper login (once), then /hyper join
MSG
    ;;
  pi)
    pi install "git:github.com/hypervideo/hyper-agent-plugins"
    echo "Installed! Install hyper-headless-cli (\`install.sh cli\`), then inside Pi run /hyper login and /hyper join."
    ;;
  antigravity)
    DEST="${HYPER_ANTIGRAVITY_PLUGIN_DIR:-$HOME/.gemini/antigravity/plugins/hyper}"
    install_plugin_tarball "$PLUGINS_RELEASE_BASE/hyper-antigravity-plugin.tar.gz" "$DEST"
    echo "Installed Antigravity plugin into $DEST (requires hyper-headless-cli via \`install.sh cli\`)."
    ;;
  hermes)
    DEST="${HYPER_HERMES_PLUGIN_DIR:-$HOME/.hermes/plugins/hyper}"
    install_plugin_tarball "$PLUGINS_RELEASE_BASE/hyper-hermes-plugin.tar.gz" "$DEST"
    echo "Installed Hermes plugin into $DEST (pure Python stdlib + hyper-headless-cli)."
    ;;
  *)
    usage
    exit 1
    ;;
esac
