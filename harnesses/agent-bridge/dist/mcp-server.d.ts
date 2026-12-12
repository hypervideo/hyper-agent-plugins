/**
 * Stdio MCP Server & Claude Code Channels Server for Hyper Calls.
 *
 * Zero external dependencies — implements newline-delimited JSON-RPC 2.0 over
 * stdin/stdout per the MCP stdio transport specification.
 *
 * Supports two modes:
 *  - `"claude-channel"`: Declares `capabilities.experimental["claude/channel"]`
 *    and pushes incoming voice prompts directly into an active Claude Code
 *    session via `notifications/claude/channel`.
 *  - `"standard"`: Standard MCP server usable by Antigravity, Codex, or any MCP
 *    client, exposing `hyper_call_join`, `hyper_call_status`,
 *    `hyper_call_wait_for_request`, `hyper_call_reply`, `hyper_call_report_tool`,
 *    `hyper_call_tool`, `hyper_call_leave`, plus every dynamic `hyper-call` tool
 *    offered by the live meeting (e.g. `post_chat`, open-canvas tools).
 */
import type { Readable, Writable } from "node:stream";
import type { AgentIdentity, ApproveMode } from "./protocol.js";
export type McpServerMode = "claude-channel" | "codex-queue" | "standard";
export interface ResolvedCodexSession {
    readonly threadId: string;
    readonly cwd?: string;
    readonly codexHome?: string;
}
/**
 * Infers CODEX_HOME from env, from a plugin cache directory path
 * (`<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>`), or `~/.codex`.
 */
export declare function inferCodexHome(cwdHint?: string): string;
export declare function resolveActiveCodexSession(cwd?: string, codexHomeHint?: string): ResolvedCodexSession | null;
export interface HyperMcpServerOptions {
    readonly mode: McpServerMode;
    readonly identity: AgentIdentity;
    readonly serverName?: string;
    readonly serverVersion?: string;
    readonly defaultCwd?: string;
    readonly defaultApprove?: ApproveMode;
    readonly input?: Readable;
    readonly output?: Writable;
    readonly log?: (line: string) => void;
}
export declare class HyperMcpServer {
    private readonly options;
    private readonly input;
    private readonly output;
    private readonly log;
    private session;
    private remoteTools;
    private pendingTurns;
    private unconsumedTurnIds;
    private waiters;
    private rl;
    private pendingLogin;
    private activeJoinCwd;
    private pinnedCodexSession;
    constructor(options: HyperMcpServerOptions);
    start(): void;
    close(): void;
    /** Programmatically join a call (useful for CLI auto-join or tests). */
    joinCall(args: {
        readonly link: string;
        readonly token?: string;
        readonly cwd?: string;
        readonly approve?: ApproveMode;
    }): Promise<{
        readonly sessionId: string | null;
        readonly systemInstructions: string | null;
        readonly meetingTools: readonly string[];
    }>;
    private handleIncomingTurn;
    private queueIntoCodexThread;
    private cleanupSession;
    private write;
    private sendResult;
    private sendError;
    private sendNotification;
    private buildInstructions;
    private handleMessage;
    private isConnected;
    private resolveActiveTurn;
    private dispatchTool;
}
