/**
 * Subprocess driver for `hyper-headless-cli join --stdio-bridge`.
 *
 * Locates `hyper-headless-cli` (override -> `HYPER_HEADLESS_CLI_BIN` ->
 * `~/.hyper/bin/hyper-headless-cli` -> `PATH`), spawns it with
 * `--stdio-bridge --shutdown-on-stdin-close`, parses NDJSON `BridgeEvent` lines
 * from stdout, and sends `BridgeCommand` lines on stdin.
 */
import { EventEmitter } from "node:events";
import { type BridgeCommand, type BridgeEvent } from "./protocol.js";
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
    /** Grace timeout in ms before SIGTERM and before SIGKILL during `leave()` (default 2500ms). */
    readonly leaveTimeoutMs?: number;
}
export declare function resolveHeadlessCliBinary(explicit?: string): string;
export declare function buildHeadlessCliJoinArgs(options: HeadlessCliJoinOptions): string[];
export declare class HyperHeadlessProcess extends EventEmitter {
    private readonly child;
    private readonly onProcessExit;
    private readonly leaveTimeoutMs;
    private readonly exitFlushGraceMs;
    private readonly completeClose;
    private exitGraceTimer;
    private closed;
    private leaving;
    private leavePromise;
    private closeResolvers;
    private stderrTail;
    private constructor();
    private destroyPipes;
    static spawn(options?: HeadlessCliJoinOptions): HyperHeadlessProcess;
    get isOpen(): boolean;
    get lastStderr(): string;
    send(command: BridgeCommand): void;
    sendProgress(taskId: string, step: string): void;
    sendReply(taskId: string, spokenSummary: string, tileSummary?: string): void;
    sendFailed(taskId: string, error: string): void;
    sendSay(text: string): void;
    leave(): Promise<void>;
}
export type ReadyBridgeEvent = Extract<BridgeEvent, {
    readonly type: "ready";
}>;
export type StateBridgeEvent = Extract<BridgeEvent, {
    readonly type: "state";
}>;
export type TaskReceivedBridgeEvent = Extract<BridgeEvent, {
    readonly type: "task_received";
}>;
export type ErrorBridgeEvent = Extract<BridgeEvent, {
    readonly type: "error";
}>;
