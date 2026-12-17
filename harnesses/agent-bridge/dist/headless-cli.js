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
import { parseBridgeEvent, } from "./protocol.js";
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
    onProcessExit;
    leaveTimeoutMs;
    exitFlushGraceMs = 250;
    completeClose;
    exitGraceTimer = null;
    closed = false;
    leaving = false;
    leavePromise = null;
    closeResolvers = [];
    stderrTail = [];
    constructor(child, onStderr, leaveTimeoutMs = 2_500) {
        super();
        this.child = child;
        this.leaveTimeoutMs = leaveTimeoutMs;
        this.onProcessExit = () => {
            if (!this.closed && this.child.exitCode === null && this.child.signalCode === null) {
                try {
                    this.child.kill("SIGKILL");
                }
                catch {
                    // Ignore ESRCH if child already exited.
                }
            }
        };
        process.once("exit", this.onProcessExit);
        child.stdin?.on("error", (err) => {
            if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
                return;
            }
            onStderr?.(`stdin error: ${err.message}`);
        });
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const event = parseBridgeEvent(line);
            if (!event) {
                return;
            }
            this.emit("event", event);
            this.emit(event.type === "error" ? "bridgeError" : event.type, event);
        });
        let errRl = null;
        if (child.stderr) {
            errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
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
        const finalize = () => {
            if (this.exitGraceTimer) {
                clearTimeout(this.exitGraceTimer);
                this.exitGraceTimer = null;
            }
            process.off("exit", this.onProcessExit);
            rl.close();
            errRl?.close();
            const resolvers = this.closeResolvers;
            this.closeResolvers = [];
            for (const resolve of resolvers) {
                resolve();
            }
        };
        this.completeClose = (code, signal) => {
            if (this.closed)
                return;
            this.closed = true;
            finalize();
            const reason = signal
                ? `signal:${signal}`
                : code === 0 || code === null
                    ? "exited"
                    : this.stderrTail.at(-1) ?? `exit_code:${code}`;
            this.emit("close", code ?? 0, reason);
        };
        child.on("error", (err) => {
            if (this.closed)
                return;
            this.closed = true;
            finalize();
            if (err.code === "ENOENT") {
                this.emit("error", new Error(`Failed to spawn \`hyper-headless-cli\` (${err.path ?? "ENOENT"}). Install it into ~/.hyper/bin/hyper-headless-cli or set HYPER_HEADLESS_CLI_BIN.`));
            }
            else {
                this.emit("error", err);
            }
        });
        child.once("exit", (code, signal) => {
            if (this.closed || this.exitGraceTimer)
                return;
            // Allow a short flush window for buffered stdout/stderr lines before
            // forcibly tearing down inherited pipes (e.g. if a grandchild holds them).
            this.exitGraceTimer = setTimeout(() => {
                this.exitGraceTimer = null;
                if (this.closed)
                    return;
                this.destroyPipes();
                this.completeClose(code, signal);
            }, this.exitFlushGraceMs);
            this.exitGraceTimer.unref?.();
        });
        child.on("close", (code, signal) => {
            this.completeClose(code, signal);
        });
    }
    destroyPipes() {
        try {
            this.child.stdin?.destroy();
        }
        catch {
            // Ignore stream destroy errors.
        }
        try {
            this.child.stdout?.destroy();
        }
        catch {
            // Ignore stream destroy errors.
        }
        try {
            this.child.stderr?.destroy();
        }
        catch {
            // Ignore stream destroy errors.
        }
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
        return new HyperHeadlessProcess(child, options.onStderr, options.leaveTimeoutMs);
    }
    get isOpen() {
        return (!this.closed &&
            !this.leaving &&
            !this.child.killed &&
            this.child.exitCode === null &&
            this.child.signalCode === null);
    }
    get lastStderr() {
        return this.stderrTail.join("\n");
    }
    send(command) {
        if (!this.isOpen || !this.child.stdin || this.child.stdin.destroyed) {
            return;
        }
        try {
            this.child.stdin.write(`${JSON.stringify(command)}\n`);
        }
        catch {
            // Ignore write-after-close races.
        }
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
    leave() {
        if (this.closed) {
            return Promise.resolve();
        }
        if (this.leavePromise) {
            return this.leavePromise;
        }
        try {
            this.send({ type: "leave" });
        }
        catch {
            // Ignore write-after-close races.
        }
        this.leaving = true;
        try {
            this.child.stdin?.end();
        }
        catch {
            // Ignore close races.
        }
        this.leavePromise = new Promise((resolve) => {
            if (this.closed) {
                resolve();
                return;
            }
            let sigkillTimer = null;
            let postKillFallbackTimer = null;
            const sigtermTimer = setTimeout(() => {
                if (this.closed) {
                    return;
                }
                if (this.child.exitCode === null && this.child.signalCode === null) {
                    try {
                        this.child.kill("SIGTERM");
                    }
                    catch {
                        // Ignore ESRCH.
                    }
                    sigkillTimer = setTimeout(() => {
                        if (this.closed) {
                            return;
                        }
                        if (this.child.exitCode === null && this.child.signalCode === null) {
                            try {
                                this.child.kill("SIGKILL");
                            }
                            catch {
                                // Ignore ESRCH.
                            }
                        }
                        postKillFallbackTimer = setTimeout(() => {
                            if (this.closed) {
                                return;
                            }
                            this.destroyPipes();
                            this.completeClose(this.child.exitCode, this.child.signalCode ?? "SIGKILL");
                        }, this.exitFlushGraceMs);
                        postKillFallbackTimer.unref?.();
                    }, this.leaveTimeoutMs);
                    sigkillTimer.unref?.();
                }
                else {
                    this.destroyPipes();
                    this.completeClose(this.child.exitCode, this.child.signalCode);
                }
            }, this.leaveTimeoutMs);
            sigtermTimer.unref?.();
            this.closeResolvers.push(() => {
                clearTimeout(sigtermTimer);
                if (sigkillTimer) {
                    clearTimeout(sigkillTimer);
                }
                if (postKillFallbackTimer) {
                    clearTimeout(postKillFallbackTimer);
                }
                resolve();
            });
        });
        return this.leavePromise;
    }
}
