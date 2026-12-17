#!/usr/bin/env node
/**
 * Native Codex plugin MCP server launcher for Hyper Video Calls.
 *
 * Runs `agent-bridge` in `codex-plugin` mode (`codex-queue`), which:
 *  - Exposes `hyper_call_login`, zero-arg `hyper_call_join`, `hyper_call_reply`,
 *    `hyper_call_report_tool`, `hyper_call_leave`, and live canonical Hyper
 *    `/mcp` tools (`hyper_list_documents`, `hyper_list_meetings`, etc.)
 *  - Queues incoming spoken call requests straight onto the active Codex thread
 *    via `codex queue --thread <id> --message ... --resume`
 *
 * Resolution order:
 *  1. Vendored `../vendor/agent-bridge-cli.mjs` (self-contained plugin install)
 *  2. Sibling `../../agent-bridge/dist/cli.js` (monorepo / git checkout)
 *  3. Local `../node_modules/@hypervideo/agent-bridge/dist/cli.js`
 *  4. `npx -y @hypervideo/agent-bridge`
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
  process.stderr.write(`[hyper-codex-plugin] Failed to launch agent-bridge: ${err.message}\n`);
  process.exit(1);
});
