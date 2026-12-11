/**
 * In-process MCP client tunneled over `HyperCallLink` (`mcp-open` / `mcp` / `mcp-close`).
 *
 * Exposes all `hyper-call` tools (`post_chat`, `transcript`, `participants`,
 * and any remote meeting open-canvas tools like `hyper_get_open_canvas`,
 * `hyper_get_canvas`, `hyper_use_canvas_tool`) directly to native harness plugins
 * without needing a separate Unix socket or `hyper-agent mcp` subprocess.
 */
import type { HyperCallLink } from "./link.js";
export interface McpToolDefinition {
    readonly name: string;
    readonly description?: string;
    readonly inputSchema: Record<string, unknown>;
}
export interface McpToolCallResult {
    readonly content: ReadonlyArray<Record<string, unknown>>;
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
}
export declare class HyperCallMcpClient {
    private readonly link;
    private readonly connId;
    private nextRpcId;
    private readonly pending;
    private initialized;
    private closed;
    private cachedTools;
    private readonly onFrameBound;
    private readonly onCloseBound;
    constructor(link: HyperCallLink, connId?: number);
    /** Opens the tunneled MCP connection and completes the MCP `initialize` handshake. */
    open(clientInfo?: {
        name: string;
        version: string;
    }): Promise<void>;
    /** Lists all tools currently offered by the call's `hyper-call` MCP server. */
    listTools(options?: {
        readonly refresh?: boolean;
    }): Promise<readonly McpToolDefinition[]>;
    /** Invokes a tool on `hyper-call` (e.g. `post_chat`, `hyper_get_open_canvas`). */
    callTool(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<McpToolCallResult>;
    close(): void;
    private request;
    private notify;
    private handleFrame;
    private handleClosed;
}
