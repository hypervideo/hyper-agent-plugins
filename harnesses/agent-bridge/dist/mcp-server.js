/**
 * Stdio MCP Server & Claude Code Channels Server for Hyper Calls.
 *
 * Zero external dependencies — implements newline-delimited JSON-RPC 2.0 over
 * stdin/stdout per the MCP stdio transport specification.
 *
 * Supports two modes:
 *  - `"claude-channel"`: Declares `capabilities.experimental["claude/channel"]`
 *    and pushes incoming voice prompts directly into an active Claude Code
 *    session via `notifications/claude/channel`.
 *  - `"standard"`: Standard MCP server usable by Antigravity, Codex, or any MCP
 *    client, exposing `hyper_call_join`, `hyper_call_status`,
 *    `hyper_call_wait_for_request`, `hyper_call_reply`, `hyper_call_report_tool`,
 *    `hyper_call_tool`, `hyper_call_leave`, plus every dynamic `hyper-call` tool
 *    offered by the live meeting (e.g. `post_chat`, open-canvas tools).
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { HyperCallSession } from "./session.js";
const BUILTIN_TOOLS = [
    {
        name: "hyper_call_join",
        description: "Connect this coding-agent session to a live Hyper video call using a pairing code (`hyper_link_v1...`), `hyper-agent://join?...` URI, or CLI snippet copied from the meeting's 'Connect local agent' dialog.",
        inputSchema: {
            type: "object",
            properties: {
                link: {
                    type: "string",
                    description: "Pairing code (`hyper_link_v1...`), `hyper-agent://join?...` URL, or link snippet from Hyper's 'Connect local agent' dialog.",
                },
                token: {
                    type: "string",
                    description: "Optional link token if `link` is a bare WebSocket URL.",
                },
                cwd: {
                    type: "string",
                    description: "Optional local workspace directory to announce to the call (defaults to current working directory).",
                },
                approve: {
                    type: "string",
                    enum: ["ask", "all", "reject"],
                    description: "Optional tool permission policy announced to the call.",
                },
            },
            required: ["link"],
        },
    },
    {
        name: "hyper_call_status",
        description: "Return the current Hyper call connection status, session ID, pending voice request (if any), and available meeting tools.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "hyper_call_wait_for_request",
        description: "Wait for the next spoken request from a participant in the connected Hyper call (or return immediately if one is already waiting).",
        inputSchema: {
            type: "object",
            properties: {
                timeout_ms: {
                    type: "number",
                    description: "Maximum time to wait in milliseconds (default 30000, max 120000).",
                },
            },
        },
    },
    {
        name: "hyper_call_report_tool",
        description: "Report live tool activity (start/complete/fail) to the Hyper call's agent activity card while working on a request.",
        inputSchema: {
            type: "object",
            properties: {
                turn_id: {
                    type: "string",
                    description: "Optional turn_id from the active Hyper call request (defaults to the current active turn).",
                },
                tool_call_id: {
                    type: "string",
                    description: "Identifier returned by a prior start call (omit on start to generate one).",
                },
                title: {
                    type: "string",
                    description: "Short human-readable description shown on the agent tile (e.g. 'Reading auth.ts').",
                },
                kind: {
                    type: "string",
                    enum: ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"],
                    description: "Activity category icon.",
                },
                status: {
                    type: "string",
                    enum: ["in_progress", "completed", "failed"],
                    description: "Tool execution phase.",
                },
            },
            required: ["status"],
        },
    },
    {
        name: "hyper_call_reply",
        description: "Send the final concise spoken/text response for the active Hyper call request and mark the turn complete.",
        inputSchema: {
            type: "object",
            properties: {
                answer: {
                    type: "string",
                    description: "Concise, conversational plain-text response (avoid raw markdown unless requested).",
                },
                turn_id: {
                    type: "string",
                    description: "Optional turn_id from the active Hyper call request (defaults to the current active turn).",
                },
            },
            required: ["answer"],
        },
    },
    {
        name: "hyper_call_tool",
        description: "Invoke any live Hyper meeting tool directly by name (e.g. `post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`). Useful when the host does not dynamically reload MCP tool lists.",
        inputSchema: {
            type: "object",
            properties: {
                name: {
                    type: "string",
                    description: "Name of the `hyper-call` meeting tool to invoke.",
                },
                arguments: {
                    type: "object",
                    description: "JSON arguments object for the tool.",
                },
            },
            required: ["name"],
        },
    },
    {
        name: "hyper_call_leave",
        description: "Disconnect this session cleanly from the current Hyper video call.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
];
const BUILTIN_TOOL_NAMES = new Set(BUILTIN_TOOLS.map((t) => t.name));
export class HyperMcpServer {
    options;
    input;
    output;
    log;
    session = null;
    remoteTools = [];
    pendingTurns = new Map();
    unconsumedTurnIds = [];
    waiters = [];
    rl = null;
    constructor(options) {
        this.options = options;
        this.input = options.input ?? process.stdin;
        this.output = options.output ?? process.stdout;
        this.log = options.log ?? ((line) => process.stderr.write(`[hyper-mcp] ${line}\n`));
    }
    start() {
        this.rl = createInterface({
            input: this.input,
            crlfDelay: Infinity,
        });
        this.rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed)
                return;
            let msg;
            try {
                msg = JSON.parse(trimmed);
            }
            catch (err) {
                this.log(`Ignoring invalid JSON-RPC line: ${err instanceof Error ? err.message : String(err)}`);
                return;
            }
            void this.handleMessage(msg);
        });
        this.rl.on("close", () => {
            this.close();
        });
    }
    close() {
        this.cleanupSession("MCP server closed");
        if (this.rl) {
            this.rl.close();
            this.rl = null;
        }
    }
    /** Programmatically join a call (useful for CLI auto-join or tests). */
    async joinCall(args) {
        this.cleanupSession("Replaced by new Hyper call connection");
        let readyResolve;
        let readyReject;
        const readyPromise = new Promise((resolve, reject) => {
            readyResolve = resolve;
            readyReject = reject;
        });
        const session = await HyperCallSession.connect({
            link: args.link,
            envToken: args.token ?? process.env.HYPER_AGENT_LINK_TOKEN,
            identity: this.options.identity,
            cwd: args.cwd ?? this.options.defaultCwd ?? process.cwd(),
            approve: args.approve ?? this.options.defaultApprove ?? "ask",
            onReady: (info) => {
                this.remoteTools = info.tools.filter((t) => !BUILTIN_TOOL_NAMES.has(t.name));
                this.sendNotification("notifications/tools/list_changed", {});
                readyResolve(info);
            },
            onPrompt: (turn) => this.handleIncomingTurn(turn),
            onCancel: (sessionId) => {
                if (this.options.mode === "claude-channel") {
                    this.sendNotification("notifications/claude/channel", {
                        content: "A participant asked you to stop the current Hyper call request. Halt work on the active turn.",
                        meta: {
                            session_id: sessionId,
                            type: "cancel",
                        },
                    });
                }
            },
        });
        this.session = session;
        session.on("close", (_code, reason) => {
            readyReject(new Error(`Call closed before ready: ${reason || "disconnected"}`));
            if (this.session === session) {
                this.cleanupSession(reason || "Call closed", false);
                this.sendNotification("notifications/tools/list_changed", {});
                if (this.options.mode === "claude-channel") {
                    this.sendNotification("notifications/claude/channel", {
                        content: `Disconnected from Hyper call (${reason || "session ended"}).`,
                        meta: { type: "disconnected" },
                    });
                }
            }
        });
        // Wait briefly for the worker's initialize + session/new handshake (up to 15s).
        const timeout = new Promise((resolve) => {
            const t = setTimeout(() => resolve(null), 15_000);
            t.unref?.();
        });
        const ready = await Promise.race([readyPromise, timeout]);
        return {
            sessionId: ready?.sessionId ?? session.currentSessionId,
            systemInstructions: ready?.systemInstructions ?? session.instructions,
            meetingTools: this.remoteTools.map((t) => t.name),
        };
    }
    handleIncomingTurn(context) {
        const turnId = `turn-${randomUUID().slice(0, 8)}`;
        return new Promise((resolve, reject) => {
            const pending = {
                turnId,
                context,
                receivedAt: new Date().toISOString(),
                resolve,
                reject,
                activeTools: new Map(),
            };
            this.pendingTurns.set(turnId, pending);
            const onAbort = () => {
                if (this.pendingTurns.delete(turnId)) {
                    this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
                    reject(new Error("Cancelled by call participant"));
                }
            };
            context.signal.addEventListener("abort", onAbort, { once: true });
            // Wake any caller blocked inside `hyper_call_wait_for_request`.
            const waiter = this.waiters.shift();
            if (waiter) {
                clearTimeout(waiter.timer);
                waiter.resolve(pending);
            }
            else {
                this.unconsumedTurnIds.push(turnId);
            }
            if (this.options.mode === "claude-channel") {
                this.sendNotification("notifications/claude/channel", {
                    content: context.prompt,
                    meta: {
                        turn_id: turnId,
                        session_id: context.sessionId,
                        type: "prompt",
                    },
                });
            }
        });
    }
    cleanupSession(reason, disconnect = true) {
        const session = this.session;
        this.session = null;
        this.remoteTools = [];
        for (const [, pending] of this.pendingTurns) {
            pending.reject(new Error(reason));
        }
        this.pendingTurns.clear();
        this.unconsumedTurnIds = [];
        while (this.waiters.length > 0) {
            const waiter = this.waiters.shift();
            clearTimeout(waiter.timer);
            waiter.resolve(null);
        }
        if (disconnect && session) {
            session.disconnect(0);
        }
    }
    write(msg) {
        this.output.write(`${JSON.stringify(msg)}\n`);
    }
    sendResult(id, result) {
        this.write({ jsonrpc: "2.0", id, result });
    }
    sendError(id, code, message) {
        this.write({ jsonrpc: "2.0", id, error: { code, message } });
    }
    sendNotification(method, params) {
        this.write({ jsonrpc: "2.0", method, params });
    }
    buildInstructions() {
        if (this.options.mode === "claude-channel") {
            return [
                "Hyper Call Channel is active.",
                "To connect to a live meeting, call `hyper_call_join` with the pairing code (`hyper_link_v1...`) from the Hyper 'Connect local agent' dialog.",
                'Incoming spoken requests from call participants arrive as `<channel source="hyper" turn_id="...">` events.',
                "When a request arrives:",
                "1. Do the requested work locally and/or with the meeting's `hyper-call` tools (`post_chat`, open-canvas tools, etc.).",
                "2. Optionally report milestones with `hyper_call_report_tool` so participants see live progress.",
                "3. ALWAYS finish by calling `hyper_call_reply` with the `turn_id` and a concise, conversational plain-text `answer`.",
                "When done with the call, call `hyper_call_leave`.",
            ].join("\n");
        }
        return [
            "Hyper Call MCP bridge.",
            "Call `hyper_call_join` with a pairing code (`hyper_link_v1...`) to connect to a live Hyper call.",
            "Call `hyper_call_wait_for_request` to receive spoken requests from participants, use `hyper_call_report_tool` for live progress and `hyper_call_tool` (or the proxied meeting tools) for meeting actions like `post_chat` or open-canvas edits, and finish each request with `hyper_call_reply`.",
        ].join("\n");
    }
    async handleMessage(msg) {
        const { id, method, params } = msg;
        if (!method)
            return;
        if (method === "initialize" && id !== undefined) {
            const capabilities = {
                tools: { listChanged: true },
            };
            if (this.options.mode === "claude-channel") {
                capabilities.experimental = { "claude/channel": {} };
            }
            this.sendResult(id, {
                protocolVersion: "2024-11-05",
                capabilities,
                serverInfo: {
                    name: this.options.serverName ?? "hyper",
                    version: this.options.serverVersion ?? "0.1.0",
                },
                instructions: this.buildInstructions(),
            });
            return;
        }
        if (method === "notifications/initialized" || method === "notifications/cancelled") {
            return;
        }
        if (method === "ping" && id !== undefined) {
            this.sendResult(id, {});
            return;
        }
        if (method === "tools/list" && id !== undefined) {
            this.sendResult(id, {
                tools: [...BUILTIN_TOOLS, ...this.remoteTools],
            });
            return;
        }
        if (method === "tools/call" && id !== undefined) {
            const name = typeof params?.name === "string" ? params.name : "";
            const args = params?.arguments && typeof params.arguments === "object"
                ? params.arguments
                : {};
            try {
                const result = await this.dispatchTool(name, args);
                this.sendResult(id, result);
            }
            catch (err) {
                this.sendResult(id, {
                    isError: true,
                    content: [
                        {
                            type: "text",
                            text: err instanceof Error ? err.message : String(err),
                        },
                    ],
                });
            }
            return;
        }
        if (id !== undefined) {
            this.sendError(id, -32601, `Method not found: ${method}`);
        }
    }
    isConnected() {
        return this.session !== null && this.session.phase !== "closed";
    }
    resolveActiveTurn(turnId) {
        if (typeof turnId === "string" && turnId.trim()) {
            return this.pendingTurns.get(turnId.trim()) ?? null;
        }
        const first = this.pendingTurns.values().next();
        return first.done ? null : first.value;
    }
    async dispatchTool(name, args) {
        switch (name) {
            case "hyper_call_join": {
                const link = typeof args.link === "string" ? args.link : "";
                if (!link.trim()) {
                    throw new Error("`link` is required (paste the pairing code from Hyper's 'Connect local agent' dialog).");
                }
                const info = await this.joinCall({
                    link,
                    token: typeof args.token === "string" ? args.token : undefined,
                    cwd: typeof args.cwd === "string" ? args.cwd : undefined,
                    approve: args.approve === "ask" || args.approve === "all" || args.approve === "reject"
                        ? args.approve
                        : undefined,
                });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                connected: true,
                                sessionId: info.sessionId,
                                meetingTools: info.meetingTools,
                                systemInstructions: info.systemInstructions,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_status": {
                const pending = [...this.pendingTurns.values()].map((t) => ({
                    turn_id: t.turnId,
                    received_at: t.receivedAt,
                    prompt_preview: t.context.prompt.slice(0, 200),
                }));
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                connected: this.session !== null && this.session.phase !== "closed",
                                phase: this.session?.phase ?? "closed",
                                sessionId: this.session?.currentSessionId ?? null,
                                pendingTurns: pending,
                                meetingTools: this.remoteTools.map((t) => t.name),
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_wait_for_request": {
                if (!this.session || this.session.phase === "closed") {
                    throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
                }
                const rawTimeout = typeof args.timeout_ms === "number" ? args.timeout_ms : 30_000;
                const timeoutMs = Math.max(100, Math.min(120_000, rawTimeout));
                // Return immediately if an unconsumed turn is already queued.
                while (this.unconsumedTurnIds.length > 0) {
                    const nextId = this.unconsumedTurnIds.shift();
                    const turn = this.pendingTurns.get(nextId);
                    if (turn) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify({
                                        has_request: true,
                                        turn_id: turn.turnId,
                                        session_id: turn.context.sessionId,
                                        prompt: turn.context.prompt,
                                    }, null, 2),
                                },
                            ],
                        };
                    }
                }
                const awaited = await new Promise((resolve) => {
                    const waiter = {
                        resolve,
                        timer: setTimeout(() => {
                            this.waiters = this.waiters.filter((w) => w !== waiter);
                            resolve(null);
                        }, timeoutMs),
                    };
                    waiter.timer.unref?.();
                    this.waiters.push(waiter);
                });
                if (!awaited) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    has_request: false,
                                    connected: this.isConnected(),
                                }),
                            },
                        ],
                    };
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                has_request: true,
                                turn_id: awaited.turnId,
                                session_id: awaited.context.sessionId,
                                prompt: awaited.context.prompt,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_report_tool": {
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn to report tool progress against.");
                }
                const status = args.status;
                const title = typeof args.title === "string" ? args.title : undefined;
                const kind = (typeof args.kind === "string" ? args.kind : "other");
                let toolCallId = typeof args.tool_call_id === "string" ? args.tool_call_id : undefined;
                if (status === "in_progress" && (!toolCallId || !turn.activeTools.has(toolCallId))) {
                    toolCallId = turn.context.emitToolStart(title ?? "Working", kind, toolCallId);
                    turn.activeTools.set(toolCallId, title ?? "Working");
                }
                else {
                    const resolvedId = toolCallId ?? [...turn.activeTools.keys()].at(-1) ?? `tool-${randomUUID().slice(0, 8)}`;
                    turn.context.emitToolUpdate(resolvedId, status, title);
                    if (status === "completed" || status === "failed") {
                        turn.activeTools.delete(resolvedId);
                    }
                    toolCallId = resolvedId;
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({ ok: true, tool_call_id: toolCallId, status }),
                        },
                    ],
                };
            }
            case "hyper_call_reply": {
                const rawAnswer = typeof args.answer === "string"
                    ? args.answer
                    : typeof args.text === "string"
                        ? args.text
                        : "";
                if (!rawAnswer.trim()) {
                    throw new Error("`answer` must be a non-empty string.");
                }
                const answer = rawAnswer;
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn is waiting for a reply.");
                }
                this.pendingTurns.delete(turn.turnId);
                this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turn.turnId);
                turn.resolve(answer);
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({ ok: true, turn_id: turn.turnId }),
                        },
                    ],
                };
            }
            case "hyper_call_tool": {
                if (!this.session || this.session.phase === "closed") {
                    throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
                }
                const toolName = typeof args.name === "string" ? args.name : "";
                if (!toolName) {
                    throw new Error("`name` is required.");
                }
                const toolArgs = args.arguments && typeof args.arguments === "object"
                    ? args.arguments
                    : {};
                const result = await this.session.callMeetingTool(toolName, toolArgs);
                return {
                    content: [...result.content],
                    isError: result.isError,
                    structuredContent: result.structuredContent,
                };
            }
            case "hyper_call_leave": {
                this.cleanupSession("Left call by user request");
                this.sendNotification("notifications/tools/list_changed", {});
                return {
                    content: [{ type: "text", text: JSON.stringify({ disconnected: true }) }],
                };
            }
            default: {
                // Proxy any dynamic `hyper-call` meeting tool (e.g. `post_chat`, `hyper_get_open_canvas`, ...).
                if (!this.session || this.session.phase === "closed") {
                    throw new Error(`Unknown tool "${name}" (not connected to a Hyper call).`);
                }
                const result = await this.session.callMeetingTool(name, args);
                return {
                    content: [...result.content],
                    isError: result.isError,
                    structuredContent: result.structuredContent,
                };
            }
        }
    }
}
//# sourceMappingURL=mcp-server.js.map