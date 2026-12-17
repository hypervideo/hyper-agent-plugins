/**
 * Stdio MCP Server & Claude Code Channels Server for Hyper Calls.
 *
 * Zero external dependencies — implements newline-delimited JSON-RPC 2.0 over
 * stdin/stdout per the MCP stdio transport specification.
 *
 * Backed by `hyper-headless-cli join --stdio-bridge` (for local audio/media,
 * canonical transcription wake-word, local duplex voice, and bidirectional
 * Hyper Core agent tile signaling) + `hyper-lite`'s canonical `/mcp` server
 * (for meeting chat, canvas, docs, and context tools).
 *
 * Supports three modes:
 *  - `"claude-channel"`: Declares `capabilities.experimental["claude/channel"]`
 *    and pushes incoming voice requests directly into an active Claude Code
 *    session via `notifications/claude/channel`.
 *  - `"codex-queue"`: Queues incoming voice requests directly into the active
 *    Codex thread via `codex queue --thread <id> --resume`.
 *  - `"standard"`: Standard MCP server for Antigravity or any MCP host.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { listActiveCallSessions, loadStoredAuth, pollDeviceLogin, startDeviceLogin, } from "./auth.js";
import { HyperCallSession, } from "./session.js";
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
            else if (entry.isFile() &&
                entry.name.startsWith("rollout-") &&
                entry.name.endsWith(".jsonl")) {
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
        if (effectiveCwd &&
            raw.byCwd &&
            typeof raw.byCwd[effectiveCwd] === "string" &&
            raw.byCwd[effectiveCwd]) {
            return { threadId: raw.byCwd[effectiveCwd], cwd: effectiveCwd, codexHome };
        }
        if (typeof raw.latest === "string" && raw.latest) {
            return {
                threadId: raw.latest,
                ...(typeof raw.latestCwd === "string" && raw.latestCwd
                    ? { cwd: raw.latestCwd }
                    : effectiveCwd
                        ? { cwd: effectiveCwd }
                        : {}),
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
        description: "Report live progress on the active Hyper call task so participants see what you are working on in the agent tile's task list.",
        inputSchema: {
            type: "object",
            properties: {
                turn_id: {
                    type: "string",
                    description: "Task/turn ID from the incoming Hyper call request (defaults to active turn).",
                },
                tool_call_id: {
                    type: "string",
                    description: "Optional identifier for the tool step.",
                },
                title: {
                    type: "string",
                    description: "Short human-readable progress step shown on the agent tile.",
                },
                kind: {
                    type: "string",
                    enum: ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"],
                    description: "Activity category.",
                },
                status: {
                    type: "string",
                    enum: ["in_progress", "completed", "failed"],
                    description: "Step execution phase.",
                },
            },
            required: ["status"],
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
        description: "Invoke any tool on Hyper's canonical `/mcp` server (meeting chat, open canvas, docs, meeting context) by name.",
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
    async joinCall(args = {}) {
        this.cleanupSession("Replaced by new Hyper call connection");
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
        const session = await HyperCallSession.connect({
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
            log: this.log,
            onReady: (info) => {
                this.remoteTools = info.tools.filter((t) => !BUILTIN_TOOL_NAMES.has(t.name));
                this.sendNotification("notifications/tools/list_changed", {});
            },
            onPrompt: (turn) => this.handleIncomingTurn(turn),
        });
        this.session = session;
        session.on("close", (_code, reason) => {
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
        return session.readyInfo;
    }
    handleIncomingTurn(context) {
        const turnId = context.taskId;
        return new Promise((resolve, reject) => {
            const pending = {
                turnId,
                context,
                receivedAt: new Date().toISOString(),
                resolve,
                reject,
            };
            this.pendingTurns.set(turnId, pending);
            const onAbort = () => {
                if (this.pendingTurns.delete(turnId)) {
                    this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
                    reject(new Error("Call ended before task completed"));
                }
            };
            context.signal.addEventListener("abort", onAbort, { once: true });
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
                        task_id: context.taskId,
                        session_id: context.sessionId,
                        speaker: context.speaker,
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
            `Handle this request and ALWAYS finish by calling \`hyper_call_reply\` with turn_id="${turnId}" and a concise plain-text spoken answer.`,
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
            session.disconnect();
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
                "While working, report milestones with `hyper_call_report_tool` so the tile's task list stays up to date.",
                "Use canonical Hyper MCP tools (chat, canvas, docs) only when requested or needed, and ALWAYS finish each task by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`.",
                "Call `hyper_call_leave` when done.",
            ].join("\n");
        }
        if (this.options.mode === "codex-queue") {
            return [
                "Hyper Call Codex Plugin is active (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
                "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
                "Incoming spoken requests are queued directly into your active Codex thread with a `turn_id`.",
                "Optionally report tile progress with `hyper_call_report_tool`, and ALWAYS finish by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`.",
            ].join("\n");
        }
        return [
            "Hyper Call MCP bridge (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
            "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
            "Use `hyper_call_wait_for_request` to receive spoken requests, `hyper_call_report_tool` to update the tile task list, `hyper_call_tool` (or proxied Hyper MCP tools) for chat/canvas/docs, and finish each request with `hyper_call_reply`.",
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
                const start = await startDeviceLogin({
                    apiUrl,
                    authUrl,
                    authPath: this.options.authPath,
                });
                const pending = {
                    start,
                    completed: false,
                    error: null,
                    promise: Promise.resolve(),
                };
                pending.promise = pollDeviceLogin(start, { authPath: this.options.authPath })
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
            case "hyper_call_sessions": {
                const sessions = await listActiveCallSessions({
                    apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
                    meetingCode: typeof args.meeting_code === "string" ? args.meeting_code : undefined,
                    authPath: this.options.authPath,
                });
                return {
                    content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }],
                };
            }
            case "hyper_call_join": {
                const info = await this.joinCall({
                    meetingCode: typeof args.meeting_code === "string" && args.meeting_code.trim()
                        ? args.meeting_code.trim()
                        : typeof args.link === "string" && args.link.trim()
                            ? args.link.trim()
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
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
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
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_status": {
                const storedAuth = loadStoredAuth(this.options.authPath);
                const pending = [...this.pendingTurns.values()].map((t) => ({
                    turn_id: t.turnId,
                    speaker: t.context.speaker,
                    received_at: t.receivedAt,
                    prompt_preview: t.context.prompt.slice(0, 200),
                }));
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                connected: this.isConnected(),
                                signedIn: storedAuth !== null && storedAuth.expiresAtMs > Date.now(),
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
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_wait_for_request": {
                if (!this.isConnected()) {
                    throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
                }
                const rawTimeout = typeof args.timeout_ms === "number" ? args.timeout_ms : 30_000;
                const timeoutMs = Math.max(100, Math.min(120_000, rawTimeout));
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
                                        speaker: turn.context.speaker,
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
                                speaker: awaited.context.speaker,
                                prompt: awaited.context.prompt,
                            }, null, 2),
                        },
                    ],
                };
            }
            case "hyper_call_report_tool": {
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn to report progress against.");
                }
                const status = args.status;
                const title = typeof args.title === "string" ? args.title : undefined;
                const kind = (typeof args.kind === "string" ? args.kind : "other");
                let toolCallId = typeof args.tool_call_id === "string" ? args.tool_call_id : undefined;
                if (status === "in_progress") {
                    toolCallId = turn.context.emitToolStart(title ?? "Working…", kind, toolCallId);
                }
                else {
                    const id = toolCallId ?? "step";
                    turn.context.emitToolUpdate(id, status, title);
                    toolCallId = id;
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
                const tileSummary = typeof args.tile_summary === "string" && args.tile_summary.trim()
                    ? args.tile_summary.trim()
                    : undefined;
                const turn = this.resolveActiveTurn(args.turn_id);
                if (!turn) {
                    throw new Error("No active Hyper call turn is waiting for a reply.");
                }
                this.pendingTurns.delete(turn.turnId);
                this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turn.turnId);
                turn.resolve({ answer: rawAnswer, tileSummary });
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({ ok: true, turn_id: turn.turnId }),
                        },
                    ],
                };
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
                return {
                    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                };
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
                this.cleanupSession("Left call by user request");
                this.sendNotification("notifications/tools/list_changed", {});
                return {
                    content: [{ type: "text", text: JSON.stringify({ disconnected: true }) }],
                };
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
//# sourceMappingURL=mcp-server.js.map