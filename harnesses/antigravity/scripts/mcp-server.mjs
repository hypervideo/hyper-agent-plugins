#!/usr/bin/env node
/**
 * Launcher for the Hyper Antigravity MCP server.
 *
 * Uses identity `name: "antigravity"`, `title: "Antigravity"` so Hyper's
 * voice participant recognizes "Antigravity" / "Anti Gravity" / "Gemini" wake words.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeArgs = [
  "mcp-server",
  "--name",
  "antigravity",
  "--title",
  "Antigravity",
  "--wake-name",
  "Anti Gravity",
  "--wake-name",
  "Gemini",
  ...process.argv.slice(2),
];

const candidates = [
  resolve(here, "../vendor/agent-bridge-cli.mjs"),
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

const forwardSignal = (signal) => {
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill(signal);
    } catch {
      // Ignore ESRCH if child already exited.
    }
  }
};
const onSigInt = () => forwardSignal("SIGINT");
const onSigTerm = () => forwardSignal("SIGTERM");
process.on("SIGINT", onSigInt);
process.on("SIGTERM", onSigTerm);

child.on("exit", (code, signal) => {
  process.off("SIGINT", onSigInt);
  process.off("SIGTERM", onSigTerm);
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

child.on("error", (err) => {
  process.stderr.write(
    `[hyper-antigravity-plugin] Failed to launch agent-bridge: ${err.message}\n`,
  );
  process.exit(1);
});
