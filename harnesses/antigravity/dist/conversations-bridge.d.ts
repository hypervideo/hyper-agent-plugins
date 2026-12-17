/**
 * Antigravity local `ConversationService` Connect-HTTP client.
 *
 * Talks to the local Antigravity Language Server (`http://$ANTIGRAVITY_LS_ADDRESS`
 * with `Connect-Protocol-Version: 1` and `x-antigravity-csrf-token`) so Hyper
 * call sessions driven by `hyper-headless-cli` can create, tag, and track
 * conversations cleanly alongside the plugin's MCP server.
 */
export interface AntigravityLsConfig {
    /** Base address such as `"127.0.0.1:42123"` or `"http://127.0.0.1:42123"`. */
    readonly address: string;
    readonly csrfToken: string;
    readonly fetchImpl?: typeof fetch;
}
export interface AntigravityConversationSummary {
    readonly conversationId: string;
    readonly title?: string;
    readonly tags?: readonly string[];
    readonly status?: string;
}
export declare class AntigravityConversationsClient {
    private readonly baseUrl;
    private readonly csrfToken;
    private readonly fetchImpl;
    constructor(config: AntigravityLsConfig);
    /** Creates a client from standard Antigravity runtime environment variables, or returns null if unset. */
    static fromEnv(env?: NodeJS.ProcessEnv): AntigravityConversationsClient | null;
    private callRpc;
    createConversation(input: {
        readonly title?: string;
        readonly prompt?: string;
        readonly workspaceUri?: string;
        readonly tags?: readonly string[];
    }): Promise<AntigravityConversationSummary>;
    getConversation(conversationId: string): Promise<AntigravityConversationSummary>;
    updateConversation(input: {
        readonly conversationId: string;
        readonly title?: string;
        readonly tags?: readonly string[];
        readonly pinned?: boolean;
    }): Promise<AntigravityConversationSummary>;
    listConversations(): Promise<readonly AntigravityConversationSummary[]>;
}
