/**
 * Antigravity local `ConversationService` Connect-HTTP client.
 *
 * Talks to the local Antigravity Language Server (`http://$ANTIGRAVITY_LS_ADDRESS`
 * with `Connect-Protocol-Version: 1` and `x-antigravity-csrf-token`) so Hyper
 * call sessions driven by `hyper-headless-cli` can create, tag, and track
 * conversations cleanly alongside the plugin's MCP server.
 */
function normalizeBaseUrl(address) {
    const trimmed = address.trim().replace(/\/+$/, "");
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
        return trimmed;
    }
    return `http://${trimmed}`;
}
export class AntigravityConversationsClient {
    baseUrl;
    csrfToken;
    fetchImpl;
    constructor(config) {
        this.baseUrl = normalizeBaseUrl(config.address);
        this.csrfToken = config.csrfToken;
        this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    }
    /** Creates a client from standard Antigravity runtime environment variables, or returns null if unset. */
    static fromEnv(env = process.env) {
        const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
        const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
        if (!address || !csrfToken)
            return null;
        return new AntigravityConversationsClient({ address, csrfToken });
    }
    async callRpc(method, body) {
        const url = `${this.baseUrl}/product.v1.ConversationService/${method}`;
        const res = await this.fetchImpl(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": this.csrfToken,
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => "");
            throw new Error(`Antigravity ConversationService.${method} failed (${res.status}): ${detail}`);
        }
        return (await res.json());
    }
    async createConversation(input) {
        return await this.callRpc("CreateConversation", input);
    }
    async getConversation(conversationId) {
        return await this.callRpc("GetConversation", {
            conversationId,
        });
    }
    async updateConversation(input) {
        return await this.callRpc("UpdateConversation", input);
    }
    async listConversations() {
        const res = await this.callRpc("ListConversations", {});
        return res.conversations ?? [];
    }
}
//# sourceMappingURL=conversations-bridge.js.map