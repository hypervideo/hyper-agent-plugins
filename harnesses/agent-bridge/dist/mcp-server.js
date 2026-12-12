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
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { loadStoredAuth, pollDeviceLogin, requestZeroArgCallJoin, startDeviceLogin, } from "./auth.js";
import { HyperCallSession } from "./session.js";
function detectVendorFromIdentity(identity) {
    const hay = `${identity.name} ${identity.title ?? ""} ${identity.program ?? ""}`.toLowerCase();
    if (hay.includes("claude") || hay.includes("anthropic"))
        return "claude";
    if (hay.includes("codex") || hay.includes("openai") || hay.includes("chatgpt"))
        return "openai";
    if (hay.includes("gemini") || hay.includes("antigravity") || hay.includes("google")) {
        return "gemini";
    }
    return "unknown";
}
function isDirectLinkInput(raw) {
    const trimmed = raw.trim();
    return (trimmed.startsWith("hyper_link_v1.") ||
        trimmed.startsWith("hyper-agent://") ||
        trimmed.startsWith("ws://") ||
        trimmed.startsWith("wss://") ||
        trimmed.startsWith("http://") ||
        trimmed.startsWith("https://") ||
        trimmed.includes("HYPER_AGENT_LINK") ||
        trimmed.includes("hyper_link_v1.") ||
        trimmed.includes("wss://"));
}
/**
 * Infers CODEX_HOME from env, from a plugin cache directory path
 * (`<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>`), or `~/.codex`.
 */
export function inferCodexHome(cwdHint) {
    if (process.env.CODEX_HOME?.trim()) {
        return process.env.CODEX_HOME.trim();
    }
    const probe = resolve(cwdHint || process.cwd());
    const marker = `${join("plugins", "cache")}`;
    const idx = probe.indexOf(marker);
    if (idx > 0) {
        return probe.slice(0, idx).replace(/[/\\]+$/, "");
    }
    return join(homedir(), ".codex");
}
function isPluginCachePath(pathStr) {
    const normalized = pathStr.replaceAll("\\", "/");
    return normalized.includes("/plugins/cache/");
}
function readFirstLine(filePath) {
    let fd = null;
    try {
        fd = openSync(filePath, "r");
        const buf = Buffer.alloc(4096);
        const bytes = readSync(fd, buf, 0, buf.length, 0);
        const chunk = buf.toString("utf8", 0, bytes);
        const nl = chunk.indexOf("\n");
        return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
    }
    catch {
        return null;
    }
    finally {
        if (fd !== null) {
            try {
                closeSync(fd);
            }
            catch {
                // Ignore close errors.
            }
        }
    }
}
function findLatestCodexRollout(codexHome, preferredCwd) {
    const sessionsRoot = join(codexHome, "sessions");
    const candidates = [];
    const collect = (dir, depth) => {
        if (depth > 4)
            return;
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                collect(full, depth + 1);
            }
            else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
                try {
                    candidates.push({ path: full, mtimeMs: statSync(full).mtimeMs });
                }
                catch {
                    // Ignore races.
                }
            }
        }
    };
    collect(sessionsRoot, 0);
    if (candidates.length === 0)
        return null;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let latestAny = null;
    const limit = Math.min(candidates.length, 15);
    for (let i = 0; i < limit; i++) {
        const line = readFirstLine(candidates[i].path);
        if (!line)
            continue;
        try {
            const parsed = JSON.parse(line);
            const id = parsed.payload?.id ?? parsed.payload?.session_id;
            const rolloutCwd = parsed.payload?.cwd;
            if (typeof id !== "string" || !id)
                continue;
            const found = {
                threadId: id,
                ...(typeof rolloutCwd === "string" && rolloutCwd ? { cwd: rolloutCwd } : {}),
                codexHome,
            };
            if (!latestAny)
                latestAny = found;
            if (preferredCwd && rolloutCwd && resolve(rolloutCwd) === resolve(preferredCwd)) {
                return found;
            }
        }
        catch {
            // Skip unreadable rollout header.
        }
    }
    return latestAny;
}
export function resolveActiveCodexSession(cwd, codexHomeHint) {
    const codexHome = codexHomeHint ?? inferCodexHome(cwd);
    const effectiveCwd = cwd && !isPluginCachePath(cwd) ? cwd : undefined;
    if (process.env.CODEX_THREAD_ID?.trim()) {
        return {
            threadId: process.env.CODEX_THREAD_ID.trim(),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            codexHome,
        };
    }
    const statePath = process.env.HYPER_CODEX_THREAD_FILE?.trim() ||
        join(homedir(), ".hyper", "codex-threads.json");
    try {
        const raw = JSON.parse(readFileSync(statePath, "utf8"));
        if (effectiveCwd && raw.byCwd && typeof raw.byCwd[effectiveCwd] === "string" && raw.byCwd[effectiveCwd]) {
            return { threadId: raw.byCwd[effectiveCwd], cwd: effectiveCwd, codexHome };
        }
        if (typeof raw.latest === "string" && raw.latest) {
            return {
                threadId: raw.latest,
                ...(typeof raw.latestCwd === "string" && raw.latestCwd ? { cwd: raw.latestCwd } : effectiveCwd ? { cwd: effectiveCwd } : {}),
                codexHome,
            };
        }
    }
    catch {
        // Ignore missing/unreadable thread map and fall back to Codex rollout sessions.
    }
    return findLatestCodexRollout(codexHome, effectiveCwd);
}
const BUILTIN_TOOLS = [
    {
        name: "hyper_call_login",
        description: "Sign in to your Hyper account once (RFC 8628 device flow) so you can join any active call with zero arguments via `hyper_call_join` and 1-click in-call approval.",
        inputSchema: {
            type: "object",
            properties: {
                api_url: {
                    type: "string",
                    description: "Optional Hyper API origin (defaults to https://api.hyper.video or HYPER_API_URL).",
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
        name: "hyper_call_join",
        description: "Connect this coding-agent session to a live Hyper video call. Call with NO arguments (if signed in via `hyper_call_login` / `hyper-agent login`) to pop a 1-click Approve prompt inside your active call, or pass a one-time pairing code (`hyper_link_v1...`) / meeting code.",
        inputSchema: {
            type: "object",
            properties: {
                link: {
                    type: "string",
                    description: "Optional. Omit when signed in to auto-find your active Hyper call (1-click approve), pass a meeting code (e.g. `xsyp-vjaq-ehba`), or paste a one-time `hyper_link_v1...` pairing code.",
                },
                meeting_code: {
                    type: "string",
                    description: "Optional meeting short code when signed in and present in multiple calls.",
                },
                api_url: {
                    type: "string",
                    description: "Optional Hyper API origin override.",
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
        if (this.options.mode === "codex-queue") {
            this.pinnedCodexSession = resolveActiveCodexSession(args.cwd ?? this.options.defaultCwd);
            const rawCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
            this.activeJoinCwd =
                this.pinnedCodexSession?.cwd ??
                    (isPluginCachePath(rawCwd) ? undefined : rawCwd);
        }
        else {
            this.activeJoinCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
        }
        const session = await HyperCallSession.connect({
            link: args.link,
            envToken: args.token ?? process.env.HYPER_AGENT_LINK_TOKEN,
            identity: this.options.identity,
            cwd: this.activeJoinCwd,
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
            else if (this.options.mode === "codex-queue") {
                this.queueIntoCodexThread(turnId, context.prompt);
            }
        });
    }
    queueIntoCodexThread(turnId, prompt) {
        const resolved = this.pinnedCodexSession ?? resolveActiveCodexSession(this.activeJoinCwd);
        if (!resolved) {
            this.log(`No active Codex thread ID found for turn ${turnId}; call hyper_call_wait_for_request or ensure Codex session rollouts exist.`);
            return;
        }
        const message = [
            `[Hyper Call Voice Request — turn_id: ${turnId}]`,
            prompt,
            "",
            `Handle this request and ALWAYS finish by calling the MCP tool \`hyper_call_reply\` with turn_id="${turnId}" and a concise plain-text answer.`,
        ].join("\n");
        const codexBin = process.env.HYPER_CODEX_BIN?.trim() || "codex";
        const childEnv = {
            ...process.env,
            ...(resolved.codexHome ? { CODEX_HOME: resolved.codexHome } : {}),
        };
        const child = spawn(codexBin, ["queue", "--thread", resolved.threadId, "--message", message, "--resume"], {
            stdio: ["ignore", "pipe", "pipe"],
            env: childEnv,
        });
        child.stderr.on("data", (chunk) => {
            const text = chunk.toString("utf8").trim();
            if (text)
                this.log(`[codex queue] ${text}`);
        });
        child.on("error", (err) => {
            this.log(`[codex queue] failed to spawn ${codexBin}: ${err.message}`);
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
                "To connect to your live meeting, call `hyper_call_join` with NO arguments (if signed in via `/hyper:login` or `hyper-agent login`) for 1-click approval inside the call, or pass a one-time pairing code (`hyper_link_v1...`).",
                'Incoming spoken requests from call participants arrive as `<channel source="hyper" turn_id="...">` events.',
                "When a request arrives:",
                "1. Do the requested work locally and/or with the meeting's `hyper-call` tools (`post_chat`, open-canvas tools, etc.).",
                "2. Optionally report milestones with `hyper_call_report_tool` so participants see live progress.",
                "3. ALWAYS finish by calling `hyper_call_reply` with the `turn_id` and a concise, conversational plain-text `answer`.",
                "When done with the call, call `hyper_call_leave`.",
            ].join("\n");
        }
        if (this.options.mode === "codex-queue") {
            return [
                "Hyper Call Codex Plugin is active.",
                "To connect to your live Hyper meeting, call `hyper_call_join` with NO arguments (if signed in via `hyper_call_login` or `hyper-agent login`) for 1-click in-call approval, or pass a `hyper_link_v1...` pairing code.",
                "Incoming spoken requests from call participants are queued directly into your active Codex thread with a `turn_id`.",
                "When a Hyper call request arrives, do the work, optionally call `hyper_call_report_tool` for live tile progress, and ALWAYS finish by calling `hyper_call_reply` with the `turn_id` and a concise plain-text `answer`.",
                "When done with the call, call `hyper_call_leave`.",
            ].join("\n");
        }
        return [
            "Hyper Call MCP bridge.",
            "Call `hyper_call_join` with NO arguments (if signed in via `hyper_call_login` / `hyper-agent login`) for 1-click approval in your active call, or pass a pairing code (`hyper_link_v1...`).",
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
            case "hyper_call_login": {
                const apiUrl = typeof args.api_url === "string" ? args.api_url : undefined;
                const authUrl = typeof args.auth_url === "string" ? args.auth_url : undefined;
                const wait = args.wait === true;
                const start = await startDeviceLogin({ apiUrl, authUrl });
                const pending = {
                    start,
                    completed: false,
                    error: null,
                    promise: Promise.resolve(),
                };
                pending.promise = pollDeviceLogin(start)
                    .then(() => {
                    pending.completed = true;
                })
                    .catch((err) => {
                    pending.error = err instanceof Error ? err.message : String(err);
                });
                this.pendingLogin = pending;
                if (wait) {
                    await pending.promise;
                    if (pending.error) {
                        throw new Error(pending.error);
                    }
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    signedIn: true,
                                    apiUrl: start.apiUrl,
                                    message: "Signed in to Hyper. You can now call `hyper_call_join` with no arguments.",
                                }, null, 2),
                            },
                        ],
                    };
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                signedIn: false,
                                userCode: start.userCode,
                                verificationUrl: start.verificationUriComplete,
                                expiresInSeconds: start.expiresInSeconds,
                                message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, call \`hyper_call_join\` with no arguments.`,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_join": {
                const rawLink = typeof args.link === "string" ? args.link.trim() : "";
                let resolvedLink = rawLink;
                let resolvedToken = typeof args.token === "string" ? args.token : undefined;
                let meetingName;
                const codexSession = this.options.mode === "codex-queue"
                    ? resolveActiveCodexSession(typeof args.cwd === "string" ? args.cwd : this.options.defaultCwd)
                    : null;
                if (codexSession) {
                    this.pinnedCodexSession = codexSession;
                }
                const explicitCwd = typeof args.cwd === "string" ? args.cwd : undefined;
                const candidateCwd = explicitCwd ??
                    codexSession?.cwd ??
                    this.options.defaultCwd ??
                    process.cwd();
                const effectiveCwd = isPluginCachePath(candidateCwd) ? undefined : candidateCwd;
                if (!rawLink || !isDirectLinkInput(rawLink)) {
                    const meetingCode = typeof args.meeting_code === "string" && args.meeting_code.trim()
                        ? args.meeting_code.trim()
                        : rawLink || undefined;
                    const approved = await requestZeroArgCallJoin({
                        agentName: this.options.identity.title ?? this.options.identity.name,
                        vendor: detectVendorFromIdentity(this.options.identity),
                        cwd: effectiveCwd,
                        meetingCode,
                        apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
                        onStatus: (msg) => this.log(msg),
                    });
                    resolvedLink = approved.url;
                    resolvedToken = approved.token;
                    meetingName = approved.meetingName;
                }
                const info = await this.joinCall({
                    link: resolvedLink,
                    token: resolvedToken,
                    cwd: effectiveCwd,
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
                                ...(meetingName ? { meetingName } : {}),
                                sessionId: info.sessionId,
                                meetingTools: info.meetingTools,
                                systemInstructions: info.systemInstructions,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_status": {
                const storedAuth = loadStoredAuth();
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
                                signedIn: storedAuth !== null && storedAuth.expiresAtMs > Date.now(),
                                pendingLogin: this.pendingLogin && !this.pendingLogin.completed && !this.pendingLogin.error
                                    ? {
                                        userCode: this.pendingLogin.start.userCode,
                                        verificationUrl: this.pendingLogin.start.verificationUriComplete,
                                    }
                                    : null,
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