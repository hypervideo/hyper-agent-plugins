/**
 * High-level Hyper Call session host backed by `hyper-headless-cli` + `hyper-lite`
 * canonical `/mcp`.
 *
 * Bridges any coding-agent harness (Claude Code, OpenCode, Antigravity, Pi,
 * Codex, Hermes) to a live Hyper video call:
 *  - Spawns `hyper-headless-cli join --stdio-bridge` for attested `Agent`
 *    workload admission, canonical transcription wake-word, local duplex voice,
 *    and Hyper Core bidirectional tile signaling (`agent` / `agent-control`).
 *  - Opens `HyperLiteMcpClient` against `${apiUrl}/mcp` so meeting tools (chat,
 *    canvas, docs, meeting context) execute through Hyper's canonical MCP API.
 *  - Delivers incoming `task_received` events to the harness's `onPrompt`
 *    handler and forwards live progress (`task_progress`), spoken answers
 *    (`task_reply`), and failures (`task_failed`) back to the tile & voice model.
 */
import { EventEmitter } from "node:events";
import { type StateBridgeEvent, type TranscriptBridgeEvent } from "./headless-cli.js";
import { HyperLiteMcpClient, type McpToolCallResult, type McpToolDefinition } from "./hyper-mcp-client.js";
import type { AcpToolKind, AcpToolStatus, AgentIdentity, AgentTask, AgentTileState, ListenMode } from "./protocol.js";
export interface PromptTurnContext {
    readonly taskId: string;
    readonly sessionId: string;
    readonly speakerId: string;
    readonly speaker: string;
    readonly prompt: string;
    readonly recentTranscript: string;
    readonly systemInstructions: string;
    readonly signal: AbortSignal;
    /** Reports a live progress step shown on the Hyper agent tile task list. */
    readonly emitProgress: (step: string) => void;
    /** Emits the concise spoken/tile answer for this task. */
    readonly emitAnswer: (text: string, tileSummary?: string) => void;
    /** Reports a tool start (mapped to `task_progress` on the Hyper agent tile). */
    readonly emitToolStart: (title: string, kind?: AcpToolKind, toolCallId?: string) => string;
    /** Reports a tool update (mapped to `task_progress` on the Hyper agent tile). */
    readonly emitToolUpdate: (toolCallId: string, status: AcpToolStatus, title?: string) => void;
    /** Calls any canonical `hyper-lite` `/mcp` tool (chat, canvas, docs, etc.). */
    readonly callMeetingTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult>;
    /** Lists currently available `hyper-lite` `/mcp` tools. */
    readonly listMeetingTools: () => Promise<readonly McpToolDefinition[]>;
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
    /** Called once `hyper-headless-cli` emits `ready` and MCP tools are discovered. */
    readonly onReady?: (info: HyperCallSessionReadyInfo) => void | Promise<void>;
    /** Handles each incoming spoken/voice-delegated task from the call. */
    readonly onPrompt: (turn: PromptTurnContext) => Promise<HarnessTurnResult | string | void>;
    /** Called whenever the agent tile state updates. */
    readonly onState?: (state: StateBridgeEvent) => void;
    /** Called on live room transcript lines (when room transcription is enabled). */
    readonly onTranscript?: (line: TranscriptBridgeEvent) => void;
    /** Ready handshake timeout in milliseconds (default 30s). */
    readonly readyTimeoutMs?: number;
    /** Optional stderr logger from `hyper-headless-cli`. */
    readonly log?: (line: string) => void;
}
export type SessionPhase = "connecting" | "ready" | "working" | "closed";
export declare class HyperCallSession extends EventEmitter {
    private readonly proc;
    private readonly mcp;
    private readonly options;
    private readonly activeTurns;
    private readonly transcriptBuffer;
    private _phase;
    private _readyInfo;
    private _tileState;
    private _listening;
    private _listenMode;
    private _wakeWordAvailable;
    private _tasks;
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
    get recentTranscript(): readonly TranscriptBridgeEvent[];
    /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
    say(text: string): void;
    /** Updates the agent tile display name and optional wake-word aliases. */
    setName(name: string, wakeNames?: readonly string[]): void;
    /** Reports live progress for a specific task ID onto the agent tile. */
    reportProgress(taskId: string, step: string): void;
    /** Lists tools exposed by `hyper-lite`'s canonical `/mcp` server. */
    listMeetingTools(refresh?: boolean): Promise<readonly McpToolDefinition[]>;
    /** Invokes a tool on `hyper-lite`'s canonical `/mcp` server (chat, canvas, docs, etc.). */
    callMeetingTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
    /** Gracefully leaves the call and shuts down `hyper-headless-cli`. */
    disconnect(): void;
    private setPhase;
    private buildSystemInstructions;
    private handleTask;
}
