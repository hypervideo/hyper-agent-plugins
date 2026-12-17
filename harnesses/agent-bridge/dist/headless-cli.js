/**
 * Subprocess driver for `hyper-headless-cli join --stdio-bridge`.
 *
 * Locates `hyper-headless-cli` (override -> `HYPER_HEADLESS_CLI_BIN` ->
 * `~/.hyper/bin/hyper-headless-cli` -> `PATH`), spawns it with
 * `--stdio-bridge --shutdown-on-stdin-close`, parses NDJSON `BridgeEvent` lines
 * from stdout, and sends `BridgeCommand` lines on stdin.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseBridgeEvent, serializeBridgeCommand, } from "./protocol.js";
export function resolveHeadlessCliBinary(explicit) {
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
export function buildHeadlessCliJoinArgs(options) {
    const args = [];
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
    child;
    closed = false;
    stderrTail = [];
    constructor(child, onStderr) {
        super();
        this.child = child;
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const event = parseBridgeEvent(line);
            if (!event) {
                return;
            }
            this.emit("event", event);
            this.emit(event.type, event);
        });
        if (child.stderr) {
            const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
            errRl.on("line", (line) => {
                if (!line.trim())
                    return;
                this.stderrTail.push(line);
                if (this.stderrTail.length > 25) {
                    this.stderrTail.shift();
                }
                onStderr?.(line);
            });
        }
        child.on("error", (err) => {
            if (err.code === "ENOENT") {
                this.emit("error", new Error(`Failed to spawn \`hyper-headless-cli\` (${err.path ?? "ENOENT"}). Install it into ~/.hyper/bin/hyper-headless-cli or set HYPER_HEADLESS_CLI_BIN.`));
            }
            else {
                this.emit("error", err);
            }
        });
        child.on("exit", (code, signal) => {
            if (this.closed)
                return;
            this.closed = true;
            const reason = signal
                ? `signal:${signal}`
                : code === 0 || code === null
                    ? "exited"
                    : this.stderrTail.at(-1) ?? `exit_code:${code}`;
            this.emit("close", code ?? 0, reason);
        });
    }
    static spawn(options = {}) {
        let bin;
        let args;
        if (options.command && options.command.length > 0) {
            const [prog, ...rest] = options.command;
            bin = prog;
            args = [...rest, ...buildHeadlessCliJoinArgs(options)];
        }
        else {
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
    get isOpen() {
        return !this.closed && !this.child.killed && this.child.exitCode === null;
    }
    get lastStderr() {
        return this.stderrTail.join("\n");
    }
    send(command) {
        if (!this.isOpen || !this.child.stdin || this.child.stdin.destroyed) {
            return;
        }
        this.child.stdin.write(`${serializeBridgeCommand(command)}\n`);
    }
    sendProgress(taskId, step) {
        this.send({ type: "task_progress", task_id: taskId, step });
    }
    sendReply(taskId, spokenSummary, tileSummary) {
        this.send({
            type: "task_reply",
            task_id: taskId,
            spoken_summary: spokenSummary,
            ...(tileSummary ? { tile_summary: tileSummary } : {}),
        });
    }
    sendFailed(taskId, error) {
        this.send({ type: "task_failed", task_id: taskId, error });
    }
    sendSay(text) {
        this.send({ type: "say", text });
    }
    setName(name, wakeNames) {
        this.send({
            type: "set_name",
            name,
            ...(wakeNames ? { wake_names: wakeNames } : {}),
        });
    }
    leave() {
        if (this.closed)
            return;
        try {
            this.send({ type: "leave" });
            this.child.stdin?.end();
        }
        catch {
            // Ignore write-after-close races.
        }
        const timer = setTimeout(() => {
            if (!this.closed && this.child.exitCode === null) {
                this.child.kill("SIGTERM");
            }
        }, 2_500);
        timer.unref?.();
    }
}
//# sourceMappingURL=headless-cli.js.map