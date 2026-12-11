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
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { HyperCallLink } from "./link.js";
import { HyperCallMcpClient, } from "./mcp-tunnel.js";
import { parsePairingInput } from "./pairing.js";
import { extractPromptText, extractSystemPrompt, makeAgentMessageChunkFrame, makeToolCallFrame, makeToolCallUpdateFrame, } from "./protocol.js";
export class HyperCallSession extends EventEmitter {
    link;
    mcp;
    options;
    sessionId = null;
    systemInstructions = null;
    activeTurn = null;
    _phase = "connecting";
    constructor(link, options) {
        super();
        this.link = link;
        this.options = options;
        this.mcp = new HyperCallMcpClient(link, 1);
        link.on("frame", (frame) => {
            if (frame.channel === "acp") {
                void this.handleAcp(frame.data);
            }
        });
        link.on("error", (err) => {
            this.emit("error", err);
        });
        link.on("close", (code, reason) => {
            this.setPhase("closed");
            if (this.activeTurn) {
                this.activeTurn.controller.abort(new Error("Hyper call link closed"));
                this.activeTurn = null;
            }
            this.mcp.close();
            this.emit("close", code, reason);
        });
    }
    static async connect(options) {
        const creds = parsePairingInput(options.link, options.envToken);
        const link = await HyperCallLink.connect({
            url: creds.url,
            token: creds.token,
            agent: options.identity.program,
            approve: options.approve ?? "ask",
            cwd: options.cwd ?? process.cwd(),
            timeoutMs: options.timeoutMs,
        });
        return new HyperCallSession(link, options);
    }
    get phase() {
        return this._phase;
    }
    get currentSessionId() {
        return this.sessionId;
    }
    get mcpClient() {
        return this.mcp;
    }
    get instructions() {
        return this.systemInstructions;
    }
    /** Lists the call's `hyper-call` MCP tools (e.g. `post_chat`, canvas tools). */
    listMeetingTools(refresh = false) {
        return this.mcp.listTools({ refresh });
    }
    /** Invokes a `hyper-call` MCP tool directly over the link. */
    callMeetingTool(name, args = {}) {
        return this.mcp.callTool(name, args);
    }
    /** Gracefully leaves the call and closes the WebSocket link. */
    disconnect(exitCode = 0) {
        if (this.activeTurn) {
            this.activeTurn.controller.abort(new Error("Disconnected by user"));
            this.activeTurn = null;
        }
        this.mcp.close();
        this.link.close(exitCode);
        this.setPhase("closed");
    }
    setPhase(phase) {
        if (this._phase === phase)
            return;
        this._phase = phase;
        this.emit("phase", phase);
    }
    sendAcpResult(id, result) {
        this.link.send({
            channel: "acp",
            data: { jsonrpc: "2.0", id, result },
        });
    }
    sendAcpError(id, code, message) {
        this.link.send({
            channel: "acp",
            data: { jsonrpc: "2.0", id, error: { code, message } },
        });
    }
    async handleAcp(msg) {
        const method = msg.method;
        const id = msg.id;
        if (method === "initialize" && id !== undefined) {
            const { name, title, version } = this.options.identity;
            this.sendAcpResult(id, {
                protocolVersion: 1,
                agentCapabilities: {
                    sessionCapabilities: {
                        systemPrompt: {},
                    },
                },
                agentInfo: {
                    name,
                    title,
                    version,
                },
            });
            return;
        }
        if (method === "session/new" && id !== undefined) {
            const sessionId = `hyper-${randomUUID()}`;
            this.sessionId = sessionId;
            this.systemInstructions = extractSystemPrompt(msg.params);
            this.sendAcpResult(id, { sessionId });
            // Open the tunneled MCP client so `hyper-call` tools are ready before the first turn.
            let tools = [];
            try {
                await this.mcp.open({
                    name: this.options.identity.name,
                    version: this.options.identity.version,
                });
                tools = await this.mcp.listTools();
            }
            catch (err) {
                this.emit("warning", err instanceof Error ? err.message : String(err));
            }
            this.setPhase("ready");
            this.emit("ready", { sessionId, systemInstructions: this.systemInstructions, tools });
            await this.options.onReady?.({
                sessionId,
                systemInstructions: this.systemInstructions,
                tools,
            });
            return;
        }
        if (method === "session/cancel") {
            const active = this.activeTurn;
            if (active) {
                active.controller.abort(new Error("Cancelled by call participant"));
            }
            if (this.sessionId) {
                await this.options.onCancel?.(this.sessionId);
            }
            return;
        }
        if (method === "session/prompt" && id !== undefined) {
            const sessionId = this.sessionId ?? msg.params?.sessionId ?? "hyper";
            if (this.activeTurn !== null) {
                this.sendAcpError(id, -32001, "Agent is already handling an active prompt turn");
                return;
            }
            const prompt = extractPromptText(msg.params);
            const controller = new AbortController();
            this.activeTurn = { requestId: id, controller };
            this.setPhase("working");
            let emittedAnswer = false;
            const emitAnswer = (text) => {
                if (!text)
                    return;
                emittedAnswer = true;
                this.link.send(makeAgentMessageChunkFrame(sessionId, text));
            };
            const emitToolStart = (title, kind = "other", toolCallId = `tool-${randomUUID().slice(0, 8)}`) => {
                this.link.send(makeToolCallFrame(sessionId, toolCallId, title, kind, "in_progress"));
                return toolCallId;
            };
            const emitToolUpdate = (toolCallId, status, title) => {
                this.link.send(makeToolCallUpdateFrame(sessionId, toolCallId, status, title));
            };
            try {
                const raw = await this.options.onPrompt({
                    sessionId,
                    prompt,
                    systemInstructions: this.systemInstructions,
                    signal: controller.signal,
                    emitAnswer,
                    emitToolStart,
                    emitToolUpdate,
                    callMeetingTool: (name, args) => this.callMeetingTool(name, args),
                    listMeetingTools: () => this.listMeetingTools(),
                });
                let stopReason = controller.signal.aborted ? "cancelled" : "end_turn";
                if (typeof raw === "string") {
                    if (raw.trim() && !emittedAnswer && !controller.signal.aborted) {
                        emitAnswer(raw);
                    }
                }
                else if (raw && typeof raw === "object") {
                    if (raw.stopReason) {
                        stopReason = raw.stopReason;
                    }
                    if (raw.answer?.trim() && !emittedAnswer && stopReason !== "cancelled") {
                        emitAnswer(raw.answer);
                    }
                }
                this.sendAcpResult(id, { stopReason });
            }
            catch (err) {
                if (controller.signal.aborted) {
                    this.sendAcpResult(id, { stopReason: "cancelled" });
                }
                else {
                    const message = err instanceof Error ? err.message : String(err);
                    this.sendAcpError(id, -32000, message);
                }
            }
            finally {
                if (this.activeTurn?.requestId === id) {
                    this.activeTurn = null;
                }
                if (this._phase !== "closed") {
                    this.setPhase("ready");
                }
            }
            return;
        }
        // Unknown ACP request with an id -> return standard Method Not Found error so the participant never hangs.
        if (id !== undefined && method !== undefined) {
            this.sendAcpError(id, -32601, `Method not found: ${method}`);
        }
    }
}
//# sourceMappingURL=session.js.map