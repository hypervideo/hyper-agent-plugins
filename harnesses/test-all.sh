#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TSC="$ROOT/node_modules/.bin/tsc"
if [ ! -x "$TSC" ]; then
  TSC="$(command -v tsc)"
fi

echo "==> 1/7 @hypervideo/agent-bridge"
(cd "$ROOT/harnesses/agent-bridge" && rm -rf dist && "$TSC" -p tsconfig.build.json && chmod +x dist/cli.js && "$TSC" -p tsconfig.json --noEmit && bun test tests)

echo "==> Bundling minified vendored agent-bridge-cli.mjs for standalone harnesses"
for target in claude-code antigravity codex; do
  mkdir -p "$ROOT/harnesses/$target/vendor"
  bun build "$ROOT/harnesses/agent-bridge/dist/cli.js" --target=node --minify --outfile="$ROOT/harnesses/$target/vendor/agent-bridge-cli.mjs" >/dev/null
  chmod +x "$ROOT/harnesses/$target/vendor/agent-bridge-cli.mjs"
done

echo "==> 2/7 OpenCode (@hypervideo/opencode-plugin)"
(cd "$ROOT/harnesses/opencode" && rm -rf dist && "$TSC" -p tsconfig.build.json --emitDeclarationOnly && bun build src/index.ts --target=node --format=esm --outfile=dist/index.js --external @opencode-ai/plugin --external zod >/dev/null && "$TSC" -p tsconfig.json --noEmit && bun test tests)

echo "==> 3/7 Claude Code (harnesses/claude-code)"
(cd "$ROOT/harnesses/claude-code" && bun test tests)

echo "==> 4/7 Antigravity (harnesses/antigravity)"
(cd "$ROOT/harnesses/antigravity" && bun test tests)

echo "==> 5/7 Pi (@hypervideo/pi-hyper)"
(cd "$ROOT/harnesses/pi" && rm -rf dist && "$TSC" -p tsconfig.build.json --emitDeclarationOnly && bun build src/index.ts --target=node --format=esm --outfile=dist/index.js --external @mariozechner/pi-coding-agent --external @sinclair/typebox >/dev/null && "$TSC" -p tsconfig.json --noEmit && bun test tests)

echo "==> 6/7 Hermes Agent (pure Python)"
(cd "$ROOT" && python3 -m unittest discover -s harnesses/hermes -p 'test_*.py' -v)

echo "==> 7/7 OpenAI Codex CLI (harnesses/codex)"
(cd "$ROOT/harnesses/codex" && bun test tests)

echo "All 7 harness packages built, typechecked, bundled, and passed tests."
