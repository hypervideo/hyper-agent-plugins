/**
 * Subprocess driver for `hyper-headless-cli join --stdio-bridge`.
 *
 * Locates `hyper-headless-cli` (override -> `HYPER_HEADLESS_CLI_BIN` ->
 * `~/.hyper/bin/hyper-headless-cli` -> `PATH`), spawns it with
 * `--stdio-bridge --shutdown-on-stdin-close`, parses NDJSON `BridgeEvent` lines
 * from stdout, and sends `BridgeCommand` lines on stdin.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  type BridgeCommand,
  type BridgeEvent,
  parseBridgeEvent,
} from "./protocol.js";

export interface HeadlessCliJoinOptions {
  /** Override binary path (defaults to `HYPER_HEADLESS_CLI_BIN`, `~/.hyper/bin/hyper-headless-cli`, or `PATH`). */
  readonly cliBin?: string;
  /** Full custom command argv (useful for tests, e.g. `["node", "fake-cli.mjs"]`). */
  readonly command?: readonly string[];
  /** Display name shown on the agent tile in Hyper. */
  readonly displayName?: string;
  /** Additional wake-word aliases (`--wake-name`). */
  readonly wakeNames?: readonly string[];
  /** Hyper API origin override (`--api-url`). */
  readonly apiUrl?: string;
  /** Specific meeting session ID (`--session-id`). */
  readonly sessionId?: string;
  /** Specific meeting short code filter (`--meeting-code`). */
  readonly meetingCode?: string;
  /** Optional path to `agent.toml` (`--config`). */
  readonly configPath?: string;
  /** Optional path to `auth.json` (`--auth-file`). */
  readonly authPath?: string;
  /** Optional voice provider override (`openai-realtime` | `none`). */
  readonly voiceProvider?: "openai-realtime" | "none";
  /** Working directory for the spawned process. */
  readonly cwd?: string;
  /** Extra environment variables. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional stderr logger. */
  readonly onStderr?: (line: string) => void;
}

export function resolveHeadlessCliBinary(explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  const envBin = process.env.HYPER_HEADLESS_CLI_BIN?.trim();
  if (envBin) {
    return envBin;
  }
  const homeBin = join(homedir(), ".hyper", "bin", "hyper-headless-cli");
  if (existsSync(homeBin)) {
    return homeBin;
  }
  return "hyper-headless-cli";
}

export function buildHeadlessCliJoinArgs(options: HeadlessCliJoinOptions): string[] {
  const args: string[] = [];
  if (options.configPath?.trim()) {
    args.push("--config", options.configPath.trim());
  }
  if (options.authPath?.trim()) {
    args.push("--auth-file", options.authPath.trim());
  }

  args.push("join", "--stdio-bridge", "--shutdown-on-stdin-close");

  if (options.apiUrl?.trim()) {
    args.push("--api-url", options.apiUrl.trim());
  }
  if (options.sessionId?.trim()) {
    args.push("--session-id", options.sessionId.trim());
  }
  if (options.meetingCode?.trim()) {
    args.push("--meeting-code", options.meetingCode.trim());
  }
  if (options.displayName?.trim()) {
    args.push("--name", options.displayName.trim());
  }
  if (options.voiceProvider) {
    args.push("--voice-provider", options.voiceProvider);
  }
  for (const wake of options.wakeNames ?? []) {
    if (wake.trim()) {
      args.push("--wake-name", wake.trim());
    }
  }
  return args;
}

export class HyperHeadlessProcess extends EventEmitter {
  private readonly child: ChildProcess;
  private readonly onProcessExit: () => void;
  private closed = false;
  private leaving = false;
  private leavePromise: Promise<void> | null = null;
  private closeResolvers: Array<() => void> = [];
  private stderrTail: string[] = [];

  private constructor(child: ChildProcess, onStderr?: (line: string) => void) {
    super();
    this.child = child;

    this.onProcessExit = () => {
      if (!this.closed && this.child.exitCode === null) {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore ESRCH if child already exited.
        }
      }
    };
    process.once("exit", this.onProcessExit);

    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      onStderr?.(`stdin error: ${err.message}`);
    });

    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const event = parseBridgeEvent(line);
      if (!event) {
        return;
      }
      this.emit("event", event);
      this.emit(event.type === "error" ? "bridgeError" : event.type, event);
    });

    let errRl: ReturnType<typeof createInterface> | null = null;
    if (child.stderr) {
      errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errRl.on("line", (line) => {
        if (!line.trim()) return;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 25) {
          this.stderrTail.shift();
        }
        onStderr?.(line);
      });
    }

    const finalize = () => {
      process.off("exit", this.onProcessExit);
      rl.close();
      errRl?.close();
      const resolvers = this.closeResolvers;
      this.closeResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    };

    child.on("error", (err: NodeJS.ErrnoException) => {
      this.closed = true;
      finalize();
      if (err.code === "ENOENT") {
        this.emit(
          "error",
          new Error(
            `Failed to spawn \`hyper-headless-cli\` (${err.path ?? "ENOENT"}). Install it into ~/.hyper/bin/hyper-headless-cli or set HYPER_HEADLESS_CLI_BIN.`,
          ),
        );
      } else {
        this.emit("error", err);
      }
    });

    child.on("close", (code, signal) => {
      if (this.closed) return;
      this.closed = true;
      finalize();
      const reason =
        signal
          ? `signal:${signal}`
          : code === 0 || code === null
            ? "exited"
            : this.stderrTail.at(-1) ?? `exit_code:${code}`;
      this.emit("close", code ?? 0, reason);
    });
  }

  static spawn(options: HeadlessCliJoinOptions = {}): HyperHeadlessProcess {
    let bin: string;
    let args: string[];

    if (options.command && options.command.length > 0) {
      const [prog, ...rest] = options.command;
      bin = prog!;
      args = [...rest, ...buildHeadlessCliJoinArgs(options)];
    } else {
      bin = resolveHeadlessCliBinary(options.cliBin);
      args = buildHeadlessCliJoinArgs(options);
    }

    const validCwd = options.cwd && existsSync(options.cwd) ? options.cwd : undefined;
    const child = spawn(bin, args, {
      ...(validCwd ? { cwd: validCwd } : {}),
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new HyperHeadlessProcess(child, options.onStderr);
  }

  get isOpen(): boolean {
    return !this.closed && !this.leaving && !this.child.killed && this.child.exitCode === null;
  }

  get lastStderr(): string {
    return this.stderrTail.join("\n");
  }

  send(command: BridgeCommand): void {
    if (!this.isOpen || !this.child.stdin || this.child.stdin.destroyed) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(command)}\n`);
    } catch {
      // Ignore write-after-close races.
    }
  }

  sendProgress(taskId: string, step: string): void {
    this.send({ type: "task_progress", task_id: taskId, step });
  }

  sendReply(taskId: string, spokenSummary: string, tileSummary?: string): void {
    this.send({
      type: "task_reply",
      task_id: taskId,
      spoken_summary: spokenSummary,
      ...(tileSummary ? { tile_summary: tileSummary } : {}),
    });
  }

  sendFailed(taskId: string, error: string): void {
    this.send({ type: "task_failed", task_id: taskId, error });
  }

  sendSay(text: string): void {
    this.send({ type: "say", text });
  }

  leave(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.leavePromise) {
      return this.leavePromise;
    }
    try {
      this.send({ type: "leave" });
    } catch {
      // Ignore write-after-close races.
    }
    this.leaving = true;
    try {
      this.child.stdin?.end();
    } catch {
      // Ignore close races.
    }

    this.leavePromise = new Promise<void>((resolve) => {
      if (this.closed) {
        resolve();
        return;
      }

      let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
      const sigtermTimer = setTimeout(() => {
        if (!this.closed && this.child.exitCode === null) {
          try {
            this.child.kill("SIGTERM");
          } catch {
            // Ignore ESRCH.
          }
          sigkillTimer = setTimeout(() => {
            if (!this.closed && this.child.exitCode === null) {
              try {
                this.child.kill("SIGKILL");
              } catch {
                // Ignore ESRCH.
              }
            }
          }, 2_500);
          sigkillTimer.unref?.();
        }
      }, 2_500);
      sigtermTimer.unref?.();

      this.closeResolvers.push(() => {
        clearTimeout(sigtermTimer);
        if (sigkillTimer) {
          clearTimeout(sigkillTimer);
        }
        resolve();
      });
    });

    return this.leavePromise;
  }
}

export type ReadyBridgeEvent = Extract<BridgeEvent, { readonly type: "ready" }>;
export type StateBridgeEvent = Extract<BridgeEvent, { readonly type: "state" }>;
export type TaskReceivedBridgeEvent = Extract<BridgeEvent, { readonly type: "task_received" }>;
export type ErrorBridgeEvent = Extract<BridgeEvent, { readonly type: "error" }>;
