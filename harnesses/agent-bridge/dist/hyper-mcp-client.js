/**
 * Zero-dependency Streamable HTTP MCP client talking directly to `hyper-lite`'s
 * canonical `/mcp` server (`https://api.prod.hyper.video/mcp`) using the
 * user's stored OAuth bearer token (`~/.hyper/auth.json`).
 *
 * Replaces the retired gateway WebSocket MCP tunnel so documents, canvases,
 * meetings, transcripts, summaries, links, files, calendars, and workspaces
 * tools flow straight through Hyper's canonical MCP surface.
 */
import { normalizeOrigin } from "./auth.js";
const REQUESTED_MCP_PROTOCOL_VERSION = "2025-06-18";
class McpHttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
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
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    if (item && typeof item === "object") {
                        results.push(item);
                    }
                }
            }
            else if (parsed && typeof parsed === "object") {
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
    protocolVersion = null;
    sessionEpoch = 0;
    nextId = 1;
    initialized = false;
    initPromise = null;
    cachedTools = null;
    constructor(options) {
        normalizeOrigin(options.url);
        this.url = options.url;
        this.accessToken = options.accessToken;
        this.clientName = options.clientName ?? "hyper-agent-plugin";
        this.clientVersion = options.clientVersion ?? "0.2.0";
        this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    }
    get mcpUrl() {
        return this.url;
    }
    resetSessionState() {
        this.sessionEpoch += 1;
        this.initialized = false;
        this.sessionId = null;
        this.protocolVersion = null;
        this.cachedTools = null;
    }
    async postRpc(body, expectResponse) {
        const reqEpoch = this.sessionEpoch;
        const headers = {
            authorization: `Bearer ${this.accessToken}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        };
        if (this.sessionId) {
            headers["mcp-session-id"] = this.sessionId;
        }
        if (this.protocolVersion) {
            headers["mcp-protocol-version"] = this.protocolVersion;
        }
        const res = await this.fetchImpl(this.url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid && this.sessionEpoch === reqEpoch) {
            this.sessionId = sid;
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new McpHttpError(res.status, `Hyper MCP HTTP ${res.status}: ${text || res.statusText}`);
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
                const items = parsed.filter((m) => Boolean(m && typeof m === "object"));
                message =
                    items.find((m) => m.id === body.id) ??
                        items.find((m) => "result" in m || "error" in m);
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
        if (this.initPromise) {
            return await this.initPromise;
        }
        const initEpoch = this.sessionEpoch;
        const run = (async () => {
            const initMsg = await this.postRpc({
                jsonrpc: "2.0",
                id: this.nextId++,
                method: "initialize",
                params: {
                    protocolVersion: REQUESTED_MCP_PROTOCOL_VERSION,
                    capabilities: {},
                    clientInfo: {
                        name: this.clientName,
                        version: this.clientVersion,
                    },
                },
            }, true);
            if (this.sessionEpoch !== initEpoch) {
                throw new Error("Hyper MCP session was closed during initialization.");
            }
            const initResult = initMsg?.result;
            this.protocolVersion =
                typeof initResult?.protocolVersion === "string" && initResult.protocolVersion.trim()
                    ? initResult.protocolVersion.trim()
                    : REQUESTED_MCP_PROTOCOL_VERSION;
            await this.postRpc({
                jsonrpc: "2.0",
                method: "notifications/initialized",
                params: {},
            }, false);
            if (this.sessionEpoch !== initEpoch) {
                throw new Error("Hyper MCP session was closed during initialization.");
            }
            this.initialized = true;
        })();
        this.initPromise = run;
        try {
            await run;
        }
        catch (err) {
            if (this.sessionEpoch === initEpoch) {
                this.resetSessionState();
            }
            throw err;
        }
        finally {
            if (this.initPromise === run) {
                this.initPromise = null;
            }
        }
    }
    async withSessionRetry(operation) {
        if (!this.initialized) {
            await this.initialize();
        }
        const activeEpoch = this.sessionEpoch;
        try {
            return await operation();
        }
        catch (err) {
            if (err instanceof McpHttpError && err.status === 404) {
                if (this.sessionEpoch === activeEpoch) {
                    this.resetSessionState();
                }
                await this.initialize();
                return await operation();
            }
            throw err;
        }
    }
    async listTools(options) {
        if (!options?.refresh && this.initialized && this.cachedTools !== null) {
            return this.cachedTools;
        }
        return await this.withSessionRetry(async () => {
            if (!options?.refresh && this.cachedTools !== null) {
                return this.cachedTools;
            }
            const reqEpoch = this.sessionEpoch;
            const msg = await this.postRpc({
                jsonrpc: "2.0",
                id: this.nextId++,
                method: "tools/list",
                params: {},
            }, true);
            const result = msg?.result;
            const tools = Array.isArray(result?.tools) ? result.tools : [];
            if (this.sessionEpoch === reqEpoch) {
                this.cachedTools = tools;
            }
            return tools;
        });
    }
    async callTool(name, args = {}) {
        return await this.withSessionRetry(async () => {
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
        });
    }
    close() {
        this.initPromise = null;
        this.resetSessionState();
    }
}
