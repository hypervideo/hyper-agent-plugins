/**
 * Virtual ACP Agent Session host.
 *
 * Bridges any native coding-agent harness (OpenCode, Claude Code, Antigravity,
 * Pi, Codex app-server, etc.) directly onto the live Hyper gateway WebSocket
 * (`wss://.../link`) without requiring a separate Rust binary or ACP subprocess.
 *
 * Speaks the exact ACP v1 handshake expected by `worker/agent-participant/src/agent.rs`:
 *   - `initialize` → returns `protocolVersion: 1`, `agentInfo`, `systemPrompt` capability
 *   - `session/new` → captures call instructions, opens the in-process `HyperCallMcpClient`
 *   - `session/prompt` → hands the spoken request + transcript context to the harness handler,
 *     streaming `tool_call` / `tool_call_update` / `agent_message_chunk` updates back to the call
 *   - `session/cancel` → aborts the active turn's `AbortController` and resolves with `cancelled`
 */
import { EventEmitter } from "node:events";
import { HyperCallMcpClient, type McpToolCallResult, type McpToolDefinition } from "./mcp-tunnel.js";
import { type ParsedLinkCredentials } from "./pairing.js";
import { type AcpStopReason, type AcpToolKind, type AcpToolStatus, type AgentIdentity, type ApproveMode } from "./protocol.js";
export interface PromptTurnContext {
    readonly sessionId: string;
    readonly prompt: string;
    readonly systemInstructions: string | null;
    readonly signal: AbortSignal;
    /** Emits plain-text answer text back to the call (read aloud when participants click Hear update). */
    readonly emitAnswer: (text: string) => void;
    /** Reports a tool call start so the meeting activity feed shows live progress. */
    readonly emitToolStart: (title: string, kind?: AcpToolKind, toolCallId?: string) => string;
    /** Reports a tool call completion or failure. */
    readonly emitToolUpdate: (toolCallId: string, status: AcpToolStatus, title?: string) => void;
    /** Calls any `hyper-call` MCP tool (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, …). */
    readonly callMeetingTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult>;
    /** Lists currently available `hyper-call` MCP tools. */
    readonly listMeetingTools: () => Promise<readonly McpToolDefinition[]>;
}
export interface HarnessTurnResult {
    /** Optional final plain-text answer (sent if not already streamed via `emitAnswer`). */
    readonly answer?: string;
    /** Stop reason (defaults to `"end_turn"`, or `"cancelled"` if aborted). */
    readonly stopReason?: AcpStopReason;
}
export interface HyperCallSessionOptions {
    /** Pairing code (`hyper_link_v1...`), `hyper-agent://join?...`, CLI snippet, or `{ url, token }`. */
    readonly link: string | ParsedLinkCredentials;
    /** Optional fallback token (e.g. `process.env.HYPER_AGENT_LINK_TOKEN`). */
    readonly envToken?: string;
    /** Agent identity reported to the call for tile branding and wake words. */
    readonly identity: AgentIdentity;
    /** Local workspace directory announced in `Hello.cwd`. Defaults to `process.cwd()`. */
    readonly cwd?: string;
    /** Permission policy advertised in `Hello.approve`. Defaults to `"ask"`. */
    readonly approve?: ApproveMode;
    /** Called once `session/new` arrives with the call's instructions and available MCP tools. */
    readonly onReady?: (info: {
        readonly sessionId: string;
        readonly systemInstructions: string | null;
        readonly tools: readonly McpToolDefinition[];
    }) => void | Promise<void>;
    /** Handles one voice-delegated turn from the call. */
    readonly onPrompt: (turn: PromptTurnContext) => Promise<HarnessTurnResult | string | void>;
    /** Optional hook invoked immediately when a participant says `"stop"` (`session/cancel`). */
    readonly onCancel?: (sessionId: string) => void | Promise<void>;
    /** Optional connection timeout in milliseconds. */
    readonly timeoutMs?: number;
}
export type SessionPhase = "connecting" | "ready" | "working" | "closed";
export declare class HyperCallSession extends EventEmitter {
    private readonly link;
    private readonly mcp;
    private readonly options;
    private sessionId;
    private systemInstructions;
    private activeTurn;
    private _phase;
    private constructor();
    static connect(options: HyperCallSessionOptions): Promise<HyperCallSession>;
    get phase(): SessionPhase;
    get currentSessionId(): string | null;
    get mcpClient(): HyperCallMcpClient;
    get instructions(): string | null;
    /** Lists the call's `hyper-call` MCP tools (e.g. `post_chat`, canvas tools). */
    listMeetingTools(refresh?: boolean): Promise<readonly McpToolDefinition[]>;
    /** Invokes a `hyper-call` MCP tool directly over the link. */
    callMeetingTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
    /** Gracefully leaves the call and closes the WebSocket link. */
    disconnect(exitCode?: number): void;
    private setPhase;
    private sendAcpResult;
    private sendAcpError;
    private handleAcp;
}
