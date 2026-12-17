/**
 * High-level Hyper Call session host backed by `hyper-headless-cli` + `hyper-lite`
 * canonical `/mcp`.
 *
 * Bridges any coding-agent harness (Claude Code, OpenCode, Antigravity, Pi,
 * Codex, Hermes) to a live Hyper video call:
 *  - Spawns `hyper-headless-cli join --stdio-bridge` for attested `Agent`
 *    workload admission, canonical transcription wake-word, local duplex voice,
 *    and Hyper Core bidirectional tile signaling (`agent` / `agent-control`).
 *  - Opens `HyperLiteMcpClient` against `${apiUrl}/mcp` so canonical Hyper tools
 *    (documents, canvases, meetings, transcripts, summaries, links, files,
 *    calendars, workspaces) execute through Hyper's canonical MCP API.
 *  - Delivers incoming `task_received` events to the harness's `onPrompt`
 *    handler and forwards live progress (`task_progress`), spoken answers
 *    (`task_reply`), and failures (`task_failed`) back to the tile & voice model.
 */
import { EventEmitter } from "node:events";
import { HyperLiteMcpClient, type McpToolCallResult, type McpToolDefinition } from "./hyper-mcp-client.js";
import type { AgentIdentity, AgentTask, AgentTileState, ListenMode } from "./protocol.js";
export interface PromptTurnContext {
    readonly taskId: string;
    readonly sessionId: string;
    readonly speaker: string;
    readonly prompt: string;
    readonly systemInstructions: string;
    readonly signal: AbortSignal;
    /** Reports a live progress step shown on the Hyper agent tile task list. */
    readonly emitProgress: (step: string) => void;
}
export interface HarnessTurnResult {
    readonly answer?: string;
    readonly tileSummary?: string;
    readonly stopReason?: "end_turn" | "cancelled";
}
export interface HyperCallSessionReadyInfo {
    readonly sessionId: string;
    readonly meetingCode: string;
    readonly meetingName: string;
    readonly participantId: string;
    readonly ownerUserPublicId: string;
    readonly voiceEnabled: boolean;
    readonly wakeWordAvailable: boolean;
    readonly mcpUrl: string | null;
    readonly tools: readonly McpToolDefinition[];
}
export interface HyperCallSessionOptions {
    /** Agent identity shown on the call tile and used for wake-word matching. */
    readonly identity: AgentIdentity;
    /** Optional Hyper API origin override (defaults to stored auth or `https://api.prod.hyper.video`). */
    readonly apiUrl?: string;
    /** Optional meeting short code when in multiple calls. */
    readonly meetingCode?: string;
    /** Optional specific meeting session short ID. */
    readonly sessionId?: string;
    /** Optional path to `~/.config/hyper/agent.toml`. */
    readonly configPath?: string;
    /** Optional path to `~/.hyper/auth.json`. */
    readonly authPath?: string;
    /** Optional voice provider override (`openai-realtime` | `none`). */
    readonly voiceProvider?: "openai-realtime" | "none";
    /** Override path to `hyper-headless-cli` binary. */
    readonly cliBin?: string;
    /** Full custom command argv for `hyper-headless-cli` (primarily for tests). */
    readonly cliCommand?: readonly string[];
    /** Working directory. */
    readonly cwd?: string;
    /** Optional custom canonical MCP client (primarily for tests). */
    readonly mcpClient?: HyperLiteMcpClient | null;
    /** Optional explicit MCP endpoint URL override. */
    readonly mcpUrl?: string;
    /** Optional explicit access token override for canonical MCP. */
    readonly accessToken?: string;
    /** Serialize incoming `onPrompt` invocations one at a time (FIFO). */
    readonly serializePrompts?: boolean;
    /** Called once `hyper-headless-cli` emits `ready` and MCP tools are discovered. */
    readonly onReady?: (info: HyperCallSessionReadyInfo) => void | Promise<void>;
    /** Called if the underlying `hyper-headless-cli` process closes (including during `connect()`). */
    readonly onClose?: (code: number, reason: string) => void;
    /** Optional AbortSignal to cancel an in-flight `connect()` attempt. */
    readonly signal?: AbortSignal;
    /** Handles each incoming spoken/voice-delegated task from the call. */
    readonly onPrompt: (turn: PromptTurnContext) => Promise<HarnessTurnResult | string | void>;
    /** Ready handshake timeout in milliseconds (default 30s). */
    readonly readyTimeoutMs?: number;
    /** Optional diagnostic logger (receives stderr lines and bridge warnings). */
    readonly log?: (line: string) => void;
}
export type SessionPhase = "connecting" | "ready" | "working" | "closed";
export declare class HyperCallSession extends EventEmitter {
    private readonly proc;
    private readonly mcp;
    private readonly options;
    private readonly activeTurns;
    private promptQueue;
    private pendingTasks;
    private _phase;
    private _readyInfo;
    private _tileState;
    private _listening;
    private _listenMode;
    private _wakeWordAvailable;
    private _tasks;
    private receivedStateEvent;
    private constructor();
    static connect(options: HyperCallSessionOptions): Promise<HyperCallSession>;
    get phase(): SessionPhase;
    get readyInfo(): HyperCallSessionReadyInfo | null;
    get currentSessionId(): string | null;
    get tileState(): AgentTileState;
    get listening(): boolean;
    get listenMode(): ListenMode;
    get wakeWordAvailable(): boolean;
    get tasks(): readonly AgentTask[];
    /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
    say(text: string): void;
    /** Lists tools exposed by `hyper-lite`'s canonical `/mcp` server. */
    listMeetingTools(refresh?: boolean): Promise<readonly McpToolDefinition[]>;
    /** Invokes a tool on `hyper-lite`'s canonical `/mcp` server (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces). */
    callMeetingTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
    /** Gracefully leaves the call and shuts down `hyper-headless-cli`. */
    disconnect(): Promise<void>;
    private isClosed;
    private dispatchTask;
    private drainPendingTasks;
    private log;
    private buildSystemInstructions;
    private handleTask;
}
