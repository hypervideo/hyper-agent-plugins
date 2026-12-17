/**
 * Stdio MCP Server & Claude Code Channels Server for Hyper Calls.
 *
 * Zero external dependencies — implements newline-delimited JSON-RPC 2.0 over
 * stdin/stdout per the MCP stdio transport specification.
 *
 * Backed by `hyper-headless-cli join --stdio-bridge` (for local audio/media,
 * canonical transcription wake-word, local duplex voice, and bidirectional
 * Hyper Core agent tile signaling) + `hyper-lite`'s canonical `/mcp` server
 * (for documents, canvases, meetings, transcripts, summaries, links, files,
 * calendars, and workspaces).
 *
 * Supports three modes:
 *  - `"claude-channel"`: Declares `capabilities.experimental["claude/channel"]`
 *    and pushes incoming voice requests directly into an active Claude Code
 *    session via `notifications/claude/channel`.
 *  - `"codex-queue"`: Queues incoming voice requests directly into the active
 *    Codex thread via `codex queue --thread <id> --resume`.
 *  - `"standard"`: Standard MCP server for Antigravity or any MCP host
 *    (exposes `hyper_call_wait_for_request` for polling incoming turns).
 */
import { createInterface } from "node:readline";
import { listActiveCallSessions, pollDeviceLogin, resolveHyperAccessToken, startDeviceLogin, } from "./auth.js";
import { isPluginCachePath, queueIntoCodexThread, resolveActiveCodexSession, } from "./codex-queue.js";
import { HyperCallSession, } from "./session.js";
function textResult(data) {
    return {
        content: [
            {
                type: "text",
                text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
            },
        ],
    };
}
const WAIT_FOR_REQUEST_TOOL = {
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
};
const COMMON_BUILTIN_TOOLS = [
    {
        name: "hyper_call_login",
        description: "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json) so `hyper_call_join` and canonical Hyper MCP tools work with zero arguments.",
        inputSchema: {
            type: "object",
            properties: {
                api_url: {
                    type: "string",
                    description: "Optional Hyper API origin (defaults to https://api.prod.hyper.video or HYPER_API_URL).",
                },
                auth_url: {
                    type: "string",
                    description: "Optional Hyper Auth API origin (auto-discovered from api_url by default).",
                },
                wait: {
                    type: "boolean",
                    description: "If true, block until browser approval finishes; if false (default), return the verification URL immediately and keep polling in the background.",
                },
            },
        },
    },
    {
        name: "hyper_call_sessions",
        description: "List the signed-in user's currently active Hyper video calls (useful when participating in multiple calls).",
        inputSchema: {
            type: "object",
            properties: {
                api_url: { type: "string", description: "Optional Hyper API origin override." },
                meeting_code: { type: "string", description: "Optional meeting code filter." },
            },
        },
    },
    {
        name: "hyper_call_join",
        description: "Join your active Hyper video call via `hyper-headless-cli` as an attested Agent tile. Call with NO arguments to auto-join your active call, or pass `meeting_code` / `session_id`.",
        inputSchema: {
            type: "object",
            properties: {
                meeting_code: {
                    type: "string",
                    description: "Optional meeting short code (e.g. `xsyp-vjaq-ehba`).",
                },
                session_id: {
                    type: "string",
                    description: "Optional specific meeting session short ID.",
                },
                name: {
                    type: "string",
                    description: "Optional agent tile display name override.",
                },
                api_url: {
                    type: "string",
                    description: "Optional Hyper API origin override.",
                },
                config: {
                    type: "string",
                    description: "Optional path to `~/.config/hyper/agent.toml`.",
                },
                voice_provider: {
                    type: "string",
                    enum: ["openai-realtime", "none"],
                    description: "Optional duplex voice provider override.",
                },
                cwd: {
                    type: "string",
                    description: "Optional local workspace directory.",
                },
            },
        },
    },
    {
        name: "hyper_call_status",
        description: "Return the current Hyper call connection status, tile state, wake-word availability, active tasks, pending voice requests, and available canonical Hyper MCP tools.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
    {
        name: "hyper_call_report_tool",
        description: "Report a live progress step on the active Hyper call task so participants see what you are working on in the agent tile's task list.",
        inputSchema: {
            type: "object",
            properties: {
                turn_id: {
                    type: "string",
                    description: "Task/turn ID from the incoming Hyper call request (defaults to active turn).",
                },
                step: {
                    type: "string",
                    description: "Short human-readable progress step shown on the agent tile.",
                },
            },
            required: ["step"],
        },
    },
    {
        name: "hyper_call_reply",
        description: "Send the final concise spoken/tile response for an active Hyper call request and mark the task completed.",
        inputSchema: {
            type: "object",
            properties: {
                answer: {
                    type: "string",
                    description: "Concise, conversational plain-text spoken summary (1-3 sentences; avoid raw markdown unless requested).",
                },
                tile_summary: {
                    type: "string",
                    description: "Optional short one-line summary shown on the agent tile.",
                },
                turn_id: {
                    type: "string",
                    description: "Optional turn_id / task_id from the Hyper call request (defaults to the oldest active turn).",
                },
            },
            required: ["answer"],
        },
    },
    {
        name: "hyper_call_say",
        description: "Speak or queue a short proactive announcement into the live Hyper call via the local duplex voice model.",
        inputSchema: {
            type: "object",
            properties: {
                text: {
                    type: "string",
                    description: "Short spoken announcement for the call.",
                },
            },
            required: ["text"],
        },
    },
    {
        name: "hyper_call_tool",
        description: "Invoke any tool on Hyper's canonical `/mcp` server (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) by name.",
        inputSchema: {
            type: "object",
            properties: {
                name: {
                    type: "string",
                    description: "Canonical Hyper MCP tool name.",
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
        description: "Disconnect cleanly from the current Hyper video call.",
        inputSchema: {
            type: "object",
            properties: {},
        },
    },
];
const RESERVED_TOOL_NAMES = new Set([
    ...COMMON_BUILTIN_TOOLS.map((t) => t.name),
    WAIT_FOR_REQUEST_TOOL.name,
]);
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
    activeWaits = new Map();
    rl = null;
    closed = false;
    closePromise = null;
    joinGeneration = 0;
    joinQueue = Promise.resolve();
    connectAbortController = null;
    loginGeneration = 0;
    pendingLogin = null;
    activeJoinCwd;
    pinnedCodexSession = null;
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
            void this.close();
        });
    }
    enqueueJoinOp(fn) {
        const run = this.joinQueue.then(fn, fn);
        this.joinQueue = run.then(() => undefined, () => undefined);
        return run;
    }
    cancelPendingLogin() {
        this.loginGeneration += 1;
        if (this.pendingLogin) {
            this.pendingLogin.controller.abort();
            this.pendingLogin = null;
        }
    }
    close() {
        if (this.closePromise) {
            return this.closePromise;
        }
        this.closed = true;
        this.joinGeneration += 1;
        this.connectAbortController?.abort();
        this.cancelPendingLogin();
        const rl = this.rl;
        this.rl = null;
        this.closePromise = this.enqueueJoinOp(async () => {
            await this.cleanupSession("MCP server closed");
        });
        rl?.close();
        return this.closePromise;
    }
    joinCall(args = {}) {
        const gen = ++this.joinGeneration;
        this.connectAbortController?.abort();
        return this.enqueueJoinOp(() => this.joinCallSerialized(gen, args));
    }
    async joinCallSerialized(gen, args) {
        if (this.closed || gen !== this.joinGeneration) {
            throw new Error("Hyper call join was superseded or server closed.");
        }
        await this.cleanupSession("Replaced by new Hyper call connection");
        if (this.closed || gen !== this.joinGeneration) {
            throw new Error("Hyper call join was superseded or server closed.");
        }
        if (this.options.mode === "codex-queue") {
            this.pinnedCodexSession = resolveActiveCodexSession(args.cwd ?? this.options.defaultCwd);
            const rawCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
            this.activeJoinCwd =
                this.pinnedCodexSession?.cwd ?? (isPluginCachePath(rawCwd) ? undefined : rawCwd);
        }
        else {
            this.activeJoinCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
        }
        const identity = args.displayName?.trim()
            ? { ...this.options.identity, title: args.displayName.trim() }
            : this.options.identity;
        const connectController = new AbortController();
        this.connectAbortController = connectController;
        let attachedSession = null;
        let closedBeforeAttachReason = null;
        let publishedToolsForJoin = false;
        const handleSessionClose = (reason) => {
            if (attachedSession && this.session === attachedSession) {
                void this.cleanupSession(reason || "Call closed", false);
                if (!this.closed) {
                    this.sendNotification("notifications/tools/list_changed", {});
                    if (this.options.mode === "claude-channel") {
                        this.sendNotification("notifications/claude/channel", {
                            content: `Disconnected from Hyper call (${reason || "session ended"}).`,
                            meta: { type: "disconnected" },
                        });
                    }
                }
            }
        };
        let session;
        try {
            session = await HyperCallSession.connect({
                identity,
                apiUrl: args.apiUrl,
                meetingCode: args.meetingCode,
                sessionId: args.sessionId,
                configPath: args.configPath ?? this.options.configPath,
                authPath: this.options.authPath,
                voiceProvider: args.voiceProvider,
                cliBin: this.options.cliBin,
                cliCommand: this.options.cliCommand,
                mcpClient: this.options.mcpClient,
                cwd: this.activeJoinCwd,
                signal: connectController.signal,
                log: this.log,
                onReady: (info) => {
                    if (this.closed || gen !== this.joinGeneration) {
                        return;
                    }
                    publishedToolsForJoin = true;
                    this.remoteTools = info.tools.filter((t) => !RESERVED_TOOL_NAMES.has(t.name));
                    this.sendNotification("notifications/tools/list_changed", {});
                },
                onClose: (_code, reason) => {
                    if (attachedSession) {
                        handleSessionClose(reason);
                    }
                    else {
                        closedBeforeAttachReason = reason;
                    }
                },
                onPrompt: (turn) => this.handleIncomingTurn(turn),
            });
        }
        catch (err) {
            if (publishedToolsForJoin && !this.session && gen === this.joinGeneration) {
                this.remoteTools = [];
                if (!this.closed) {
                    this.sendNotification("notifications/tools/list_changed", {});
                }
            }
            throw err;
        }
        finally {
            if (this.connectAbortController === connectController) {
                this.connectAbortController = null;
            }
        }
        if (this.closed || gen !== this.joinGeneration) {
            if (publishedToolsForJoin && !this.session) {
                this.remoteTools = [];
                if (!this.closed) {
                    this.sendNotification("notifications/tools/list_changed", {});
                }
            }
            await session.disconnect();
            throw new Error("Hyper call join was cancelled or superseded while connecting.");
        }
        if (closedBeforeAttachReason !== null || session.phase === "closed") {
            if (publishedToolsForJoin && !this.session) {
                this.remoteTools = [];
                if (!this.closed) {
                    this.sendNotification("notifications/tools/list_changed", {});
                }
            }
            await session.disconnect();
            throw new Error(`hyper-headless-cli exited while finalizing session (${closedBeforeAttachReason || "closed"})`);
        }
        this.session = session;
        attachedSession = session;
        return session.readyInfo;
    }
    builtinTools() {
        if (this.options.mode === "standard") {
            return [...COMMON_BUILTIN_TOOLS, WAIT_FOR_REQUEST_TOOL];
        }
        return COMMON_BUILTIN_TOOLS;
    }
    handleIncomingTurn(context) {
        const turnId = context.taskId;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                if (this.pendingTurns.delete(turnId)) {
                    this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
                    reject(new Error("Call ended before task completed"));
                }
            };
            const pending = {
                turnId,
                context,
                receivedAt: new Date().toISOString(),
                resolve,
                reject,
                cleanup: () => {
                    context.signal.removeEventListener("abort", onAbort);
                },
            };
            this.pendingTurns.set(turnId, pending);
            context.signal.addEventListener("abort", onAbort, { once: true });
            if (this.options.mode === "standard") {
                const waiter = this.waiters.shift();
                if (waiter) {
                    clearTimeout(waiter.timer);
                    const state = this.activeWaits.get(waiter.requestId);
                    if (state) {
                        state.waiter = null;
                    }
                    waiter.resolve(pending);
                }
                else {
                    this.unconsumedTurnIds.push(turnId);
                }
            }
            else if (this.options.mode === "claude-channel") {
                this.sendNotification("notifications/claude/channel", {
                    content: context.prompt,
                    meta: {
                        turn_id: turnId,
                        task_id: context.taskId,
                        session_id: context.sessionId,
                        speaker: context.speaker,
                        type: "prompt",
                    },
                });
            }
            else if (this.options.mode === "codex-queue") {
                void queueIntoCodexThread({
                    resolved: this.pinnedCodexSession,
                    turnId,
                    prompt: context.prompt,
                    fallbackCwd: this.activeJoinCwd,
                    log: this.log,
                }).catch((err) => {
                    const error = err instanceof Error ? err : new Error(String(err));
                    if (this.pendingTurns.delete(turnId)) {
                        this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
                        pending.cleanup();
                        reject(error);
                    }
                });
            }
        });
    }
    async cleanupSession(reason, disconnect = true) {
        const session = this.session;
        this.session = null;
        this.remoteTools = [];
        for (const [, pending] of this.pendingTurns) {
            pending.cleanup();
            pending.reject(new Error(reason));
        }
        this.pendingTurns.clear();
        this.unconsumedTurnIds = [];
        while (this.waiters.length > 0) {
            const waiter = this.waiters.shift();
            clearTimeout(waiter.timer);
            const state = this.activeWaits.get(waiter.requestId);
            if (state) {
                state.waiter = null;
            }
            waiter.resolve(null);
        }
        if (disconnect && session) {
            await session.disconnect();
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
                "Hyper Call Channel is active (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
                "Sign in once with `/hyper:login` (`hyper_call_login`), then call `hyper_call_join` with NO arguments to join your active Hyper call as an Agent tile.",
                'Incoming spoken requests arrive as `<channel source="hyper" turn_id="...">` events.',
                "While working, report milestones with `hyper_call_report_tool` (`{ turn_id, step }`) so the tile's task list stays up to date.",
                "Use canonical Hyper MCP tools (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) only when requested or needed, and ALWAYS finish each task by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`.",
                "Call `hyper_call_leave` when done.",
            ].join("\n");
        }
        if (this.options.mode === "codex-queue") {
            return [
                "Hyper Call Codex Plugin is active (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
                "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
                "Incoming spoken requests are queued directly into your active Codex thread with a `turn_id`.",
                "Optionally report tile progress with `hyper_call_report_tool` (`{ turn_id, step }`), and ALWAYS finish by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`.",
            ].join("\n");
        }
        return [
            "Hyper Call MCP bridge (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
            "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
            "Use `hyper_call_wait_for_request` to receive spoken requests, `hyper_call_report_tool` (`{ turn_id, step }`) to update the tile task list, `hyper_call_tool` (or proxied Hyper MCP tools) for documents, canvases, meetings, transcripts, summaries, links, files, calendars, and workspaces, and finish each request with `hyper_call_reply`.",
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
                    version: this.options.serverVersion ?? "0.2.0",
                },
                instructions: this.buildInstructions(),
            });
            return;
        }
        if (method === "notifications/initialized") {
            return;
        }
        if (method === "notifications/cancelled") {
            const requestId = params?.requestId;
            if (requestId !== undefined) {
                const state = this.activeWaits.get(requestId);
                if (state) {
                    state.cancelled = true;
                    if (state.waiter) {
                        const waiter = state.waiter;
                        state.waiter = null;
                        this.waiters = this.waiters.filter((w) => w !== waiter);
                        clearTimeout(waiter.timer);
                        waiter.resolve(null);
                    }
                }
            }
            return;
        }
        if (method === "ping" && id !== undefined) {
            this.sendResult(id, {});
            return;
        }
        if (method === "tools/list" && id !== undefined) {
            this.sendResult(id, {
                tools: [...this.builtinTools(), ...this.remoteTools],
            });
            return;
        }
        if (method === "tools/call" && id !== undefined) {
            const name = typeof params?.name === "string" ? params.name : "";
            const args = params?.arguments && typeof params.arguments === "object"
                ? params.arguments
                : {};
            try {
                const result = await this.dispatchTool(name, args, id);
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
    async dispatchTool(name, args, requestId) {
        switch (name) {
            case "hyper_call_login": {
                const apiUrl = typeof args.api_url === "string" ? args.api_url : undefined;
                const authUrl = typeof args.auth_url === "string" ? args.auth_url : undefined;
                const wait = args.wait === true;
                if (this.closed) {
                    throw new Error("MCP server is closed.");
                }
                this.cancelPendingLogin();
                const gen = ++this.loginGeneration;
                const start = await startDeviceLogin({
                    apiUrl,
                    authUrl,
                    authPath: this.options.authPath,
                });
                if (this.closed || gen !== this.loginGeneration) {
                    throw new Error("Hyper login was cancelled or superseded.");
                }
                if (this.pendingLogin) {
                    this.pendingLogin.controller.abort();
                    this.pendingLogin = null;
                }
                const controller = new AbortController();
                const pending = {
                    start,
                    controller,
                    completed: false,
                    error: null,
                    promise: Promise.resolve(),
                };
                pending.promise = pollDeviceLogin(start, {
                    authPath: this.options.authPath,
                    signal: controller.signal,
                })
                    .then(() => {
                    pending.completed = true;
                })
                    .catch((err) => {
                    if (!controller.signal.aborted) {
                        pending.error = err instanceof Error ? err.message : String(err);
                    }
                });
                this.pendingLogin = pending;
                if (wait) {
                    await pending.promise;
                    if (this.closed || gen !== this.loginGeneration || controller.signal.aborted) {
                        throw new Error("Hyper login was cancelled or superseded.");
                    }
                    if (pending.error) {
                        throw new Error(pending.error);
                    }
                    return textResult({
                        signedIn: true,
                        apiUrl: start.apiUrl,
                        message: "Signed in to Hyper. You can now call `hyper_call_join` with no arguments.",
                    });
                }
                return textResult({
                    signedIn: false,
                    userCode: start.userCode,
                    verificationUrl: start.verificationUriComplete,
                    expiresInSeconds: start.expiresInSeconds,
                    message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, call \`hyper_call_join\` with no arguments.`,
                });
            }
            case "hyper_call_sessions": {
                const sessions = await listActiveCallSessions({
                    apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
                    meetingCode: typeof args.meeting_code === "string" ? args.meeting_code : undefined,
                    authPath: this.options.authPath,
                });
                return textResult({ sessions });
            }
            case "hyper_call_join": {
                const info = await this.joinCall({
                    meetingCode: typeof args.meeting_code === "string" && args.meeting_code.trim()
                        ? args.meeting_code.trim()
                        : undefined,
                    sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
                    displayName: typeof args.name === "string" ? args.name : undefined,
                    apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
                    configPath: typeof args.config === "string" ? args.config : undefined,
                    voiceProvider: args.voice_provider === "openai-realtime" || args.voice_provider === "none"
                        ? args.voice_provider
                        : undefined,
                    cwd: typeof args.cwd === "string" ? args.cwd : undefined,
                });
                return textResult({
                    connected: true,
                    sessionId: info.sessionId,
                    meetingCode: info.meetingCode,
                    meetingName: info.meetingName,
                    participantId: info.participantId,
                    voiceEnabled: info.voiceEnabled,
                    wakeWordAvailable: info.wakeWordAvailable,
                    listenMode: info.wakeWordAvailable ? "wakeWord" : "manual",
                    mcpUrl: info.mcpUrl,
                    meetingTools: this.remoteTools.map((t) => t.name),
                });
            }
            case "hyper_call_status": {
                let signedIn = false;
                let authError = null;
                try {
                    signedIn = resolveHyperAccessToken({ authPath: this.options.authPath }) !== null;
                }
                catch (err) {
                    signedIn = false;
                    authError = err instanceof Error ? err.message : String(err);
                }
                const pending = [...this.pendingTurns.values()].map((t) => ({
                    turn_id: t.turnId,
                    speaker: t.context.speaker,
                    received_at: t.receivedAt,
                    prompt_preview: t.context.prompt.slice(0, 200),
                }));
                return textResult({
                    connected: this.isConnected(),
                    signedIn,
                    ...(authError ? { authError } : {}),
                    pendingLogin: this.pendingLogin && !this.pendingLogin.completed && !this.pendingLogin.error
                        ? {
                            userCode: this.pendingLogin.start.userCode,
                            verificationUrl: this.pendingLogin.start.verificationUriComplete,
                        }
                        : null,
                    phase: this.session?.phase ?? "closed",
                    tileState: this.session?.tileState ?? "idle",
                    listening: this.session?.listening ?? false,
                    listenMode: this.session?.listenMode ?? "manual",
                    wakeWordAvailable: this.session?.wakeWordAvailable ?? false,
                    voiceEnabled: this.session?.readyInfo?.voiceEnabled ?? false,
                    sessionId: this.session?.currentSessionId ?? null,
                    meetingCode: this.session?.readyInfo?.meetingCode ?? null,
                    meetingName: this.session?.readyInfo?.meetingName ?? null,
                    tasks: this.session?.tasks ?? [],
                    pendingTurns: pending,
                    meetingTools: this.remoteTools.map((t) => t.name),
                });
            }
            case "hyper_call_wait_for_request": {
                if (this.options.mode !== "standard") {
                    throw new Error("`hyper_call_wait_for_request` is only available in standard MCP mode.");
                }
                if (!this.isConnected()) {
                    throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
                }
                const rawTimeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
                    ? args.timeout_ms
                    : 30_000;
                const timeoutMs = Math.max(100, Math.min(120_000, rawTimeout));
                while (this.unconsumedTurnIds.length > 0) {
                    const nextId = this.unconsumedTurnIds.shift();
                    const turn = this.pendingTurns.get(nextId);
                    if (turn) {
                        return textResult({
                            has_request: true,
                            turn_id: turn.turnId,
                            session_id: turn.context.sessionId,
                            speaker: turn.context.speaker,
                            prompt: turn.context.prompt,
                        });
                    }
                }
                const waitState = { waiter: null, cancelled: false };
                this.activeWaits.set(requestId, waitState);
                let awaited = null;
                try {
                    awaited = await new Promise((resolve) => {
                        const waiter = {
                            requestId,
                            resolve,
                            timer: setTimeout(() => {
                                waitState.waiter = null;
                                this.waiters = this.waiters.filter((w) => w !== waiter);
                                resolve(null);
                            }, timeoutMs),
                        };
                        waiter.timer.unref?.();
                        waitState.waiter = waiter;
                        this.waiters.push(waiter);
                    });
                }
                finally {
                    this.activeWaits.delete(requestId);
                }
                if (waitState.cancelled) {
                    if (awaited &&
                        this.pendingTurns.has(awaited.turnId) &&
                        !this.unconsumedTurnIds.includes(awaited.turnId)) {
                        this.unconsumedTurnIds.unshift(awaited.turnId);
                    }
                    return textResult({
                        has_request: false,
                        cancelled: true,
                        connected: this.isConnected(),
                    });
                }
                if (!awaited) {
                    return textResult({
                        has_request: false,
                        connected: this.isConnected(),
                    });
                }
                return textResult({
                    has_request: true,
                    turn_id: awaited.turnId,
                    session_id: awaited.context.sessionId,
                    speaker: awaited.context.speaker,
                    prompt: awaited.context.prompt,
                });
            }
            case "hyper_call_report_tool": {
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn to report progress against.");
                }
                const step = typeof args.step === "string" ? args.step.trim() : "";
                if (!step) {
                    throw new Error("`step` must be a non-empty string.");
                }
                turn.context.emitProgress(step);
                return textResult({ ok: true, turn_id: turn.turnId, step });
            }
            case "hyper_call_reply": {
                const rawAnswer = typeof args.answer === "string" ? args.answer : "";
                if (!rawAnswer.trim()) {
                    throw new Error("`answer` must be a non-empty string.");
                }
                const tileSummary = typeof args.tile_summary === "string" && args.tile_summary.trim()
                    ? args.tile_summary.trim()
                    : undefined;
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn is waiting for a reply.");
                }
                this.pendingTurns.delete(turn.turnId);
                this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turn.turnId);
                turn.cleanup();
                turn.resolve({ answer: rawAnswer, tileSummary });
                return textResult({ ok: true, turn_id: turn.turnId });
            }
            case "hyper_call_say": {
                if (!this.isConnected() || !this.session) {
                    throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
                }
                const text = typeof args.text === "string" ? args.text.trim() : "";
                if (!text) {
                    throw new Error("`text` must be a non-empty string.");
                }
                this.session.say(text);
                return textResult({ ok: true });
            }
            case "hyper_call_tool": {
                if (!this.isConnected() || !this.session) {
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
                this.joinGeneration += 1;
                this.connectAbortController?.abort();
                await this.enqueueJoinOp(async () => {
                    await this.cleanupSession("Left call by user request");
                });
                if (!this.closed) {
                    this.sendNotification("notifications/tools/list_changed", {});
                }
                return textResult({ disconnected: true });
            }
            default: {
                if (!this.isConnected() || !this.session) {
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
