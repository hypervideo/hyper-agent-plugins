#!/usr/bin/env node
/**
 * Fake `hyper-headless-cli` subprocess used by harness integration tests.
 *
 * Emits NDJSON `BridgeEvent` lines on stdout and forwards incoming NDJSON
 * `BridgeCommand` lines on stdin to the test harness's loopback control socket
 * (`HYPER_TEST_CTRL_PORT`), allowing tests to inject `task_received` / `state` /
 * `transcript` events on demand and verify every command written back.
 */
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const port = Number(process.env.HYPER_TEST_CTRL_PORT || "0");
if (!port) {
  process.stderr.write("HYPER_TEST_CTRL_PORT is required\n");
  process.exit(2);
}

const ctrl = createConnection({ host: "127.0.0.1", port });
const sendCtrl = (msg) => {
  if (!ctrl.destroyed) {
    ctrl.write(`${JSON.stringify(msg)}\n`);
  }
};
const emitStdout = (ev) => {
  process.stdout.write(`${JSON.stringify(ev)}\n`);
};

ctrl.on("connect", () => {
  sendCtrl({
    type: "spawned",
    argv: process.argv.slice(2),
    cwd: process.cwd(),
  });
});

const ctrlRl = createInterface({ input: ctrl, crlfDelay: Infinity });
ctrlRl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "emit") {
    emitStdout(msg.event);
  } else if (msg.type === "exit") {
    process.exit(typeof msg.code === "number" ? msg.code : 0);
  }
});

const stdinRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
stdinRl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const cmd = JSON.parse(line);
    sendCtrl({ type: "command", command: cmd });
    if (cmd.type === "leave") {
      emitStdout({ type: "ended", reason: "leave" });
      ctrl.end(() => process.exit(0));
    }
  } catch {
    // Ignore malformed lines.
  }
});

stdinRl.on("close", () => {
  if (process.argv.includes("--shutdown-on-stdin-close")) {
    emitStdout({ type: "ended", reason: "stdin_closed" });
    ctrl.end(() => process.exit(0));
  }
});
