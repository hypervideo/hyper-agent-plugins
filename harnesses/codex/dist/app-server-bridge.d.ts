/**
 * Native bridge connecting Hyper Video Calls (`HyperCallSession`) directly onto
 * OpenAI Codex CLI's built-in JSON-RPC `codex app-server` subprocess.
 *
 * Protocol flow with `codex app-server` (JSON-RPC 2.0 over stdio):
 *   1. `initialize` + `initialized` notification
 *   2. `thread/start` with `cwd` + `approvalPolicy`
 *   3. On each Hyper spoken prompt: `turn/start` with `threadId` + text input
 *   4. Stream `item/started`, `item/completed`, and `item/agentMessage/delta`
 *      directly to the Hyper call's live activity card and voice update chunks
 *   5. Resolve turn on `turn/completed`, or interrupt immediately via
 *      `turn/interrupt` when a participant says "stop" (`session/cancel`)
 *
 * Also supports falling back to `codex-acp` via `runAcpRelay` when requested.
 */
import { type ApproveMode, HyperCallSession } from "@hypervideo/agent-bridge";
export interface CodexAppServerBridgeOptions {
    /** Pairing code (`hyper_link_v1...`), `hyper-agent://join?...`, or CLI snippet. */
    readonly link: string;
    readonly envToken?: string;
    readonly cwd?: string;
    readonly approve?: ApproveMode;
    /** Command to spawn Codex app-server (defaults to `["codex", "app-server"]`). */
    readonly command?: readonly string[];
    /** Optional model override passed to `thread/start`. */
    readonly model?: string;
    readonly log?: (line: string) => void;
    readonly env?: NodeJS.ProcessEnv;
}
export interface RunningCodexBridge {
    readonly session: HyperCallSession;
    readonly done: Promise<number>;
    readonly close: () => void;
}
export declare function connectCodexAppServer(options: CodexAppServerBridgeOptions): Promise<RunningCodexBridge>;
/** Fallback helper connecting `codex-acp` directly without a native Rust binary. */
export declare function connectCodexAcp(options: {
    readonly link: string;
    readonly envToken?: string;
    readonly cwd?: string;
    readonly approve?: ApproveMode;
    readonly binary?: string;
}): Promise<number>;
