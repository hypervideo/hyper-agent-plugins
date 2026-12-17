/**
 * Zero-dependency Streamable HTTP MCP client talking directly to `hyper-lite`'s
 * canonical `/mcp` server (`https://api.prod.hyper.video/mcp`) using the
 * user's stored OAuth bearer token (`~/.hyper/auth.json`).
 *
 * Replaces the retired gateway WebSocket MCP tunnel so documents, canvases,
 * meetings, transcripts, summaries, links, files, calendars, and workspaces
 * tools flow straight through Hyper's canonical MCP surface.
 */
export interface McpToolDefinition {
    readonly name: string;
    readonly description?: string;
    readonly inputSchema?: Record<string, unknown>;
}
export interface McpToolCallResult {
    readonly content: ReadonlyArray<Record<string, unknown>>;
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
}
export interface HyperLiteMcpClientOptions {
    /** Base MCP endpoint URL (e.g. `https://api.prod.hyper.video/mcp`). */
    readonly url: string;
    /** OAuth bearer access token (`~/.hyper/auth.json`). */
    readonly accessToken: string;
    readonly clientName?: string;
    readonly clientVersion?: string;
    readonly fetchImpl?: typeof fetch;
}
export declare class HyperLiteMcpClient {
    private readonly url;
    private readonly accessToken;
    private readonly clientName;
    private readonly clientVersion;
    private readonly fetchImpl;
    private sessionId;
    private protocolVersion;
    private sessionEpoch;
    private nextId;
    private initialized;
    private initPromise;
    private cachedTools;
    constructor(options: HyperLiteMcpClientOptions);
    get mcpUrl(): string;
    private resetSessionState;
    private postRpc;
    initialize(): Promise<void>;
    private withSessionRetry;
    listTools(options?: {
        readonly refresh?: boolean;
    }): Promise<readonly McpToolDefinition[]>;
    callTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
    close(): void;
}
