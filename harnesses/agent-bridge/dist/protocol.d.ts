/**
 * Wire-exact TypeScript definitions for the Hyper agent gateway link protocol.
 *
 * Matches `worker/agent-connector/src/lib.rs` (`Frame`, `Hello`, `Approve`, `Exit`)
 * and the ACP v1 JSON-RPC messages exchanged by `worker/agent-participant/src/agent.rs`.
 */
/** Link protocol version announced in `Hello`. */
export declare const LINK_PROTOCOL_VERSION: 1;
/** Sentinel stdio MCP server command rewritten by the connector relay. */
export declare const MCP_RELAY_COMMAND: "hyper-agent";
/** Sentinel stdio MCP server args rewritten by the connector relay. */
export declare const MCP_RELAY_ARGS: readonly ["mcp"];
/** Permission approval policy advertised in `Hello`. */
export type ApproveMode = "all" | "ask" | "reject";
export interface HelloData {
    readonly version: number;
    readonly agent: string;
    readonly approve: ApproveMode;
    readonly cwd: string;
}
export interface ExitData {
    readonly code: number | null;
}
export type JsonRpcId = string | number | null;
export interface JsonRpcMessage {
    readonly jsonrpc?: "2.0";
    readonly id?: JsonRpcId;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
    readonly result?: unknown;
    readonly error?: {
        readonly code: number;
        readonly message: string;
        readonly data?: unknown;
    };
}
/** One JSON frame carried over the gateway WebSocket (`wss://.../link`). */
export type LinkFrame = {
    readonly channel: "hello";
    readonly data: HelloData;
} | {
    readonly channel: "acp";
    readonly data: JsonRpcMessage;
} | {
    readonly channel: "mcp";
    readonly conn: number;
    readonly data: JsonRpcMessage;
} | {
    readonly channel: "mcp-open";
    readonly conn: number;
} | {
    readonly channel: "mcp-close";
    readonly conn: number;
} | {
    readonly channel: "exit";
    readonly data: ExitData;
};
/** Tool call status values consumed by `worker/agent-participant/src/agent.rs`. */
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";
/** Tool call kinds accepted by ACP v1 (`agent-client-protocol`). */
export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";
export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
export interface AgentIdentity {
    /** Machine program name sent in `Hello.agent` (e.g. `"opencode"`, `"claude-code"`). */
    readonly program: string;
    /** ACP `agentInfo.name` (used by `Identity::detect` for vendor/branding). */
    readonly name: string;
    /** Human-readable tile/wake-word title (e.g. `"OpenCode"`, `"Claude Code"`, `"Antigravity"`). */
    readonly title: string;
    /** Semantic version string. */
    readonly version: string;
}
export declare function makeHelloFrame(agent: string, approve: ApproveMode, cwd: string): Extract<LinkFrame, {
    readonly channel: "hello";
}>;
export declare function makeExitFrame(code: number | null): Extract<LinkFrame, {
    readonly channel: "exit";
}>;
/** Parses one incoming JSON frame from the gateway WebSocket, or `null` if invalid. */
export declare function parseLinkFrame(raw: string): LinkFrame | null;
export declare function serializeLinkFrame(frame: LinkFrame): string;
/** Extracts plain text from an ACP `session/prompt` `params.prompt` content block array. */
export declare function extractPromptText(params: Record<string, unknown> | undefined): string;
/** Extracts plain text from an ACP `session/new` `params.systemPrompt` (or `_meta.systemPrompt`), if present. */
export declare function extractSystemPrompt(params: Record<string, unknown> | undefined): string | null;
/** Builds an ACP `session/update` notification frame for an assistant text chunk. */
export declare function makeAgentMessageChunkFrame(sessionId: string, text: string): LinkFrame;
/** Builds an ACP `session/update` notification frame for starting a tool call. */
export declare function makeToolCallFrame(sessionId: string, toolCallId: string, title: string, kind?: AcpToolKind, status?: AcpToolStatus): LinkFrame;
/** Builds an ACP `session/update` notification frame for updating a tool call's status. */
export declare function makeToolCallUpdateFrame(sessionId: string, toolCallId: string, status: AcpToolStatus, title?: string): LinkFrame;
