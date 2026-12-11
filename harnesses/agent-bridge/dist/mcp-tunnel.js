/**
 * In-process MCP client tunneled over `HyperCallLink` (`mcp-open` / `mcp` / `mcp-close`).
 *
 * Exposes all `hyper-call` tools (`post_chat`, `transcript`, `participants`,
 * and any remote meeting open-canvas tools like `hyper_get_open_canvas`,
 * `hyper_get_canvas`, `hyper_use_canvas_tool`) directly to native harness plugins
 * without needing a separate Unix socket or `hyper-agent mcp` subprocess.
 */
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export class HyperCallMcpClient {
    link;
    connId;
    nextRpcId = 1;
    pending = new Map();
    initialized = false;
    closed = false;
    cachedTools = null;
    onFrameBound;
    onCloseBound;
    constructor(link, connId = 1) {
        this.link = link;
        this.connId = connId;
        this.onFrameBound = (frame) => this.handleFrame(frame);
        this.onCloseBound = () => this.handleClosed("Hyper call link closed");
        this.link.on("frame", this.onFrameBound);
        this.link.on("close", this.onCloseBound);
    }
    /** Opens the tunneled MCP connection and completes the MCP `initialize` handshake. */
    async open(clientInfo = { name: "hyper-agent-bridge", version: "0.1.0" }) {
        if (this.initialized)
            return;
        if (this.closed) {
            throw new Error("MCP tunnel is already closed");
        }
        this.link.send({ channel: "mcp-open", conn: this.connId });
        await this.request("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo,
        });
        this.notify("notifications/initialized", {});
        this.initialized = true;
    }
    /** Lists all tools currently offered by the call's `hyper-call` MCP server. */
    async listTools(options = {}) {
        if (!this.initialized) {
            await this.open();
        }
        if (!options.refresh && this.cachedTools !== null) {
            return this.cachedTools;
        }
        const result = (await this.request("tools/list", {}));
        this.cachedTools = [...(result?.tools ?? [])];
        return this.cachedTools;
    }
    /** Invokes a tool on `hyper-call` (e.g. `post_chat`, `hyper_get_open_canvas`). */
    async callTool(name, args = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        if (!this.initialized) {
            await this.open();
        }
        const result = (await this.request("tools/call", { name, arguments: args }, timeoutMs));
        return (result ?? {
            content: [{ type: "text", text: "" }],
        });
    }
    close() {
        if (this.closed)
            return;
        if (this.initialized && this.link.isOpen) {
            this.link.send({ channel: "mcp-close", conn: this.connId });
        }
        this.handleClosed("MCP tunnel closed");
    }
    request(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
        if (this.closed || !this.link.isOpen) {
            return Promise.reject(new Error("MCP tunnel is not open"));
        }
        const id = this.nextRpcId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
            this.pending.set(id, { resolve, reject, timer });
            this.link.send({
                channel: "mcp",
                conn: this.connId,
                data: {
                    jsonrpc: "2.0",
                    id,
                    method,
                    params,
                },
            });
        });
    }
    notify(method, params) {
        if (this.closed || !this.link.isOpen)
            return;
        this.link.send({
            channel: "mcp",
            conn: this.connId,
            data: {
                jsonrpc: "2.0",
                method,
                params,
            },
        });
    }
    handleFrame(frame) {
        if (frame.channel === "mcp-close" && frame.conn === this.connId) {
            this.handleClosed("Participant closed MCP tunnel");
            return;
        }
        if (frame.channel !== "mcp" || frame.conn !== this.connId) {
            return;
        }
        const msg = frame.data;
        if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (!pending)
                return;
            this.pending.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.error) {
                pending.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
            }
            else {
                pending.resolve(msg.result);
            }
        }
    }
    handleClosed(reason) {
        if (this.closed)
            return;
        this.closed = true;
        this.link.off("frame", this.onFrameBound);
        this.link.off("close", this.onCloseBound);
        for (const [, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(new Error(reason));
        }
        this.pending.clear();
    }
}
//# sourceMappingURL=mcp-tunnel.js.map