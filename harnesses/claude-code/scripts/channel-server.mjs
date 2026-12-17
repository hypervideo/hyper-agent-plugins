#!/usr/bin/env node
/**
 * Launcher for the Hyper Claude Code Channels MCP server.
 *
 * Resolution order:
 *  1. Vendored `../vendor/agent-bridge-cli.mjs` (standalone marketplace install)
 *  2. Sibling `../../agent-bridge/dist/cli.js` (git marketplace checkout / monorepo)
 *  3. Local `../node_modules/@hypervideo/agent-bridge/dist/cli.js`
 *  4. `npx -y @hypervideo/agent-bridge`
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeArgs = [
  "claude-channel",
  "--name",
  "claude-code",
  "--title",
  "Claude Code",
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
  process.stderr.write(`[hyper-claude-plugin] Failed to launch agent-bridge: ${err.message}\n`);
  process.exit(1);
});
