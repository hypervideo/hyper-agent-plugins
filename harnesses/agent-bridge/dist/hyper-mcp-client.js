/**
 * Zero-dependency Streamable HTTP MCP client talking directly to `hyper-lite`'s
 * canonical `/mcp` server (`https://api.prod.hyper.video/mcp`) using the
 * user's stored OAuth bearer token (`~/.hyper/auth.json`).
 *
 * Replaces the retired gateway WebSocket MCP tunnel so chat, canvas, docs, and
 * meeting context tools flow straight through Hyper's canonical MCP surface.
 */
function parseSseJsonMessages(raw) {
    const results = [];
    for (const block of raw.split(/\r?\n\r?\n/)) {
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("data:")) {
                dataLines.push(line.slice("data:".length).trimStart());
            }
        }
        const joined = dataLines.join("\n").trim();
        if (!joined)
            continue;
        try {
            const parsed = JSON.parse(joined);
            if (parsed && typeof parsed === "object") {
                results.push(parsed);
            }
        }
        catch {
            // Ignore non-JSON SSE keepalives/comments.
        }
    }
    return results;
}
export class HyperLiteMcpClient {
    url;
    accessToken;
    clientName;
    clientVersion;
    fetchImpl;
    sessionId = null;
    nextId = 1;
    initialized = false;
    cachedTools = null;
    constructor(options) {
        this.url = options.url;
        this.accessToken = options.accessToken;
        this.clientName = options.clientName ?? "hyper-agent-plugin";
        this.clientVersion = options.clientVersion ?? "0.2.0";
        this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    }
    get mcpUrl() {
        return this.url;
    }
    async postRpc(body, expectResponse) {
        const headers = {
            authorization: `Bearer ${this.accessToken}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        };
        if (this.sessionId) {
            headers["mcp-session-id"] = this.sessionId;
        }
        const res = await this.fetchImpl(this.url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid) {
            this.sessionId = sid;
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`Hyper MCP HTTP ${res.status}: ${text || res.statusText}`);
        }
        if (!expectResponse || res.status === 202 || res.status === 204) {
            return null;
        }
        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        const raw = await res.text();
        if (!raw.trim()) {
            return null;
        }
        let message;
        if (contentType.includes("text/event-stream")) {
            const events = parseSseJsonMessages(raw);
            message =
                events.find((ev) => ev.id === body.id) ??
                    events.find((ev) => "result" in ev || "error" in ev);
        }
        else {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                message = parsed.find((m) => m.id === body.id);
            }
            else if (parsed && typeof parsed === "object") {
                message = parsed;
            }
        }
        if (!message) {
            throw new Error("Hyper MCP returned no JSON-RPC response payload.");
        }
        if (message.error && typeof message.error === "object") {
            const err = message.error;
            throw new Error(`Hyper MCP error (${err.code ?? -32000}): ${err.message ?? "unknown"}`);
        }
        return message;
    }
    async initialize() {
        if (this.initialized)
            return;
        await this.postRpc({
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "initialize",
            params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: {
                    name: this.clientName,
                    version: this.clientVersion,
                },
            },
        }, true);
        await this.postRpc({
            jsonrpc: "2.0",
            method: "notifications/initialized",
            params: {},
        }, false);
        this.initialized = true;
    }
    async listTools(options) {
        if (!this.initialized) {
            await this.initialize();
        }
        if (!options?.refresh && this.cachedTools !== null) {
            return this.cachedTools;
        }
        const msg = await this.postRpc({
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "tools/list",
            params: {},
        }, true);
        const result = msg?.result;
        this.cachedTools = Array.isArray(result?.tools) ? result.tools : [];
        return this.cachedTools;
    }
    async callTool(name, args = {}) {
        if (!this.initialized) {
            await this.initialize();
        }
        const msg = await this.postRpc({
            jsonrpc: "2.0",
            id: this.nextId++,
            method: "tools/call",
            params: {
                name,
                arguments: args,
            },
        }, true);
        const result = msg?.result;
        if (!result || !Array.isArray(result.content)) {
            return { content: [{ type: "text", text: JSON.stringify(result ?? {}) }] };
        }
        return result;
    }
    close() {
        this.initialized = false;
        this.cachedTools = null;
        this.sessionId = null;
    }
}
//# sourceMappingURL=hyper-mcp-client.js.map