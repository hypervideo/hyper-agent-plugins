/**
 * Stdio MCP Server & Claude Code Channels Server for Hyper Calls.
 *
 * Zero external dependencies — implements newline-delimited JSON-RPC 2.0 over
 * stdin/stdout per the MCP stdio transport specification.
 *
 * Backed by `hyper-headless-cli join --stdio-bridge` (for local audio/media,
 * canonical transcription wake-word, local duplex voice, and bidirectional
 * Hyper Core agent tile signaling) + `hyper-lite`'s canonical `/mcp` server
 * (for meeting chat, canvas, docs, and context tools).
 *
 * Supports three modes:
 *  - `"claude-channel"`: Declares `capabilities.experimental["claude/channel"]`
 *    and pushes incoming voice requests directly into an active Claude Code
 *    session via `notifications/claude/channel`.
 *  - `"codex-queue"`: Queues incoming voice requests directly into the active
 *    Codex thread via `codex queue --thread <id> --resume`.
 *  - `"standard"`: Standard MCP server for Antigravity or any MCP host.
 */
import type { Readable, Writable } from "node:stream";
import type { HyperLiteMcpClient } from "./hyper-mcp-client.js";
import type { AgentIdentity } from "./protocol.js";
import { type HyperCallSessionReadyInfo } from "./session.js";
export type McpServerMode = "claude-channel" | "codex-queue" | "standard";
export interface ResolvedCodexSession {
    readonly threadId: string;
    readonly cwd?: string;
    readonly codexHome?: string;
}
export declare function inferCodexHome(cwdHint?: string): string;
export declare function resolveActiveCodexSession(cwd?: string, codexHomeHint?: string): ResolvedCodexSession | null;
export interface HyperMcpServerOptions {
    readonly mode: McpServerMode;
    readonly identity: AgentIdentity;
    readonly serverName?: string;
    readonly serverVersion?: string;
    readonly defaultCwd?: string;
    readonly cliBin?: string;
    readonly cliCommand?: readonly string[];
    readonly mcpClient?: HyperLiteMcpClient | null;
    readonly authPath?: string;
    readonly configPath?: string;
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
    joinCall(args?: {
        readonly meetingCode?: string;
        readonly sessionId?: string;
        readonly displayName?: string;
        readonly apiUrl?: string;
        readonly configPath?: string;
        readonly voiceProvider?: "openai-realtime" | "none";
        readonly cwd?: string;
    }): Promise<HyperCallSessionReadyInfo>;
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
