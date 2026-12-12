#!/usr/bin/env node
/**
 * Launcher for the Hyper Codex CLI MCP server.
 *
 * Uses identity `program: "codex"`, `title: "Codex"` so Hyper's voice participant
 * matches Vendor::Openai and enables the "Codex" / "ChatGPT" wake words.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeArgs = [
  "codex-plugin",
  "--name",
  "codex",
  "--title",
  "Codex",
  "--program",
  "codex",
  ...process.argv.slice(2),
];

const candidates = [
  resolve(here, "../vendor/agent-bridge-cli.mjs"),
  resolve(here, "../lib/agent-bridge.mjs"),
  resolve(here, "../../agent-bridge/dist/cli.js"),
  resolve(here, "../node_modules/@hypervideo/agent-bridge/dist/cli.js"),
];

const localCli = candidates.find((p) => existsSync(p));
const [cmd, args] = localCli
  ? [process.execPath, [localCli, ...bridgeArgs]]
  : ["npx", ["-y", "@hypervideo/agent-bridge", ...bridgeArgs]];

const child = spawn(cmd, args, {
  stdio: "inherit",
  env: process.env,
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

child.on("error", (err) => {
  process.stderr.write(`[hyper-codex-plugin] Failed to launch agent-bridge: ${err.message}\n`);
  process.exit(1);
});
