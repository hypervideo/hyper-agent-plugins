/**
 * High-level Hyper Call session host backed by `hyper-headless-cli` + `hyper-lite`
 * canonical `/mcp`.
 *
 * Bridges any coding-agent harness (Claude Code, OpenCode, Antigravity, Pi,
 * Codex, Hermes) to a live Hyper video call:
 *  - Spawns `hyper-headless-cli join --stdio-bridge` for attested `Agent`
 *    workload admission, canonical transcription wake-word, local duplex voice,
 *    and Hyper Core bidirectional tile signaling (`agent` / `agent-control`).
 *  - Opens `HyperLiteMcpClient` against `${apiUrl}/mcp` so meeting tools (chat,
 *    canvas, docs, meeting context) execute through Hyper's canonical MCP API.
 *  - Delivers incoming `task_received` events to the harness's `onPrompt`
 *    handler and forwards live progress (`task_progress`), spoken answers
 *    (`task_reply`), and failures (`task_failed`) back to the tile & voice model.
 */
import { EventEmitter } from "node:events";
import { resolveHyperAccessToken } from "./auth.js";
import { HyperHeadlessProcess, } from "./headless-cli.js";
import { HyperLiteMcpClient, } from "./hyper-mcp-client.js";
export class HyperCallSession extends EventEmitter {
    proc;
    mcp;
    options;
    activeTurns = new Map();
    promptQueue = Promise.resolve();
    _phase = "connecting";
    _readyInfo = null;
    _tileState = "idle";
    _listening = false;
    _listenMode = "manual";
    _wakeWordAvailable = false;
    _tasks = [];
    constructor(proc, mcp, options) {
        super();
        this.proc = proc;
        this.mcp = mcp;
        this.options = options;
        proc.on("state", (ev) => {
            this._tileState = ev.state;
            this._listening = ev.listening;
            this._listenMode = ev.listen_mode;
            this._wakeWordAvailable = ev.wake_word_available;
            this._tasks = ev.tasks;
        });
        proc.on("task_received", (ev) => {
            if (this.options.serializePrompts) {
                this.promptQueue = this.promptQueue
                    .then(() => this.handleTask(ev))
                    .catch(() => undefined);
            }
            else {
                void this.handleTask(ev);
            }
        });
        proc.on("error", (err) => {
            if (this.listenerCount("error") > 0) {
                this.emit("error", err);
            }
        });
        proc.on("bridgeError", (ev) => {
            this.log(`hyper-headless-cli bridge error: ${ev.message}`);
            if (this.listenerCount("error") > 0) {
                this.emit("error", new Error(ev.message));
            }
        });
        proc.on("close", (code, reason) => {
            this._phase = "closed";
            for (const [, controller] of this.activeTurns) {
                controller.abort(new Error(`Hyper call ended: ${reason}`));
            }
            this.activeTurns.clear();
            this.mcp?.close();
            this.emit("close", code, reason);
        });
    }
    static async connect(options) {
        const cliOpts = {
            cliBin: options.cliBin,
            command: options.cliCommand,
            displayName: options.identity.title || options.identity.name,
            wakeNames: options.identity.wakeNames,
            apiUrl: options.apiUrl,
            sessionId: options.sessionId,
            meetingCode: options.meetingCode,
            configPath: options.configPath,
            authPath: options.authPath,
            voiceProvider: options.voiceProvider,
            cwd: options.cwd,
            onStderr: options.log,
        };
        const proc = HyperHeadlessProcess.spawn(cliOpts);
        let mcpClient = null;
        if (options.mcpClient !== undefined) {
            mcpClient = options.mcpClient;
        }
        else {
            const creds = resolveHyperAccessToken({
                apiUrl: options.apiUrl,
                authPath: options.authPath,
            });
            const token = options.accessToken ?? creds?.accessToken;
            const mcpUrl = options.mcpUrl ?? (creds ? `${creds.apiUrl}/mcp` : null);
            if (token && mcpUrl) {
                mcpClient = new HyperLiteMcpClient({
                    url: mcpUrl,
                    accessToken: token,
                    clientName: options.identity.name,
                    clientVersion: options.identity.version,
                });
            }
        }
        const session = new HyperCallSession(proc, mcpClient, options);
        const readyEvent = await new Promise((resolve, reject) => {
            const timeoutMs = options.readyTimeoutMs ?? 30_000;
            const timer = setTimeout(() => {
                cleanup();
                proc.leave();
                reject(new Error(`Timed out waiting for hyper-headless-cli to join call (${timeoutMs}ms)`));
            }, timeoutMs);
            timer.unref?.();
            const onReady = (ev) => {
                cleanup();
                resolve(ev);
            };
            const onError = (err) => {
                cleanup();
                reject(err);
            };
            const onClose = (_code, reason) => {
                cleanup();
                reject(new Error(`hyper-headless-cli exited before joining call (${reason || proc.lastStderr || "unknown"})`));
            };
            const cleanup = () => {
                clearTimeout(timer);
                proc.off("ready", onReady);
                proc.off("error", onError);
                proc.off("close", onClose);
            };
            proc.once("ready", onReady);
            proc.once("error", onError);
            proc.once("close", onClose);
        });
        let tools = [];
        if (mcpClient) {
            try {
                tools = await mcpClient.listTools();
            }
            catch (err) {
                session.log(`Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        const info = {
            sessionId: readyEvent.session_id,
            meetingCode: readyEvent.meeting_code,
            meetingName: readyEvent.meeting_name,
            participantId: readyEvent.participant_id,
            ownerUserPublicId: readyEvent.owner_user_public_id,
            voiceEnabled: readyEvent.voice_enabled,
            wakeWordAvailable: readyEvent.wake_word_available,
            mcpUrl: mcpClient?.mcpUrl ?? null,
            tools,
        };
        session._readyInfo = info;
        session._wakeWordAvailable = readyEvent.wake_word_available;
        session._listenMode = readyEvent.wake_word_available ? "wakeWord" : "manual";
        session._phase = "ready";
        await options.onReady?.(info);
        return session;
    }
    get phase() {
        return this._phase;
    }
    get readyInfo() {
        return this._readyInfo;
    }
    get currentSessionId() {
        return this._readyInfo?.sessionId ?? null;
    }
    get tileState() {
        return this._tileState;
    }
    get listening() {
        return this._listening;
    }
    get listenMode() {
        return this._listenMode;
    }
    get wakeWordAvailable() {
        return this._wakeWordAvailable;
    }
    get tasks() {
        return this._tasks;
    }
    /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
    say(text) {
        if (!text.trim())
            return;
        this.proc.sendSay(text.trim());
    }
    /** Lists tools exposed by `hyper-lite`'s canonical `/mcp` server. */
    async listMeetingTools(refresh = false) {
        if (!this.mcp)
            return [];
        return await this.mcp.listTools({ refresh });
    }
    /** Invokes a tool on `hyper-lite`'s canonical `/mcp` server (chat, canvas, docs, etc.). */
    async callMeetingTool(name, args = {}) {
        if (!this.mcp) {
            throw new Error("Canonical Hyper MCP client is not configured (sign in with `hyper_call_login` first).");
        }
        return await this.mcp.callTool(name, args);
    }
    /** Gracefully leaves the call and shuts down `hyper-headless-cli`. */
    disconnect() {
        this._phase = "closed";
        for (const [, controller] of this.activeTurns) {
            controller.abort(new Error("Disconnected by user"));
        }
        this.activeTurns.clear();
        this.mcp?.close();
        this.proc.leave();
    }
    log(line) {
        this.options.log?.(line);
    }
    buildSystemInstructions() {
        const meetingName = this._readyInfo?.meetingName || this._readyInfo?.meetingCode || "Hyper call";
        const lines = [
            `You are connected to the live Hyper video call "${meetingName}" (session ${this._readyInfo?.sessionId ?? "active"}).`,
            "Keep spoken replies concise, direct, and conversational (1–3 sentences unless asked for detail).",
            "Only write to meeting chat when explicitly asked or when sharing links/code/structured output.",
        ];
        if (this._readyInfo && !this._readyInfo.wakeWordAvailable) {
            lines.push("Room transcription is currently off; the agent tile is in manual Listen mode until a participant enables captions.");
        }
        return lines.join(" ");
    }
    async handleTask(ev) {
        if (this._phase === "closed")
            return;
        const controller = new AbortController();
        this.activeTurns.set(ev.task_id, controller);
        this._phase = "working";
        const emitProgress = (step) => {
            if (!step.trim() || controller.signal.aborted)
                return;
            this.proc.sendProgress(ev.task_id, step.trim());
        };
        try {
            const promptText = ev.recent_transcript.trim()
                ? `${ev.speaker} asked: ${ev.request}\n\nRecent transcript:\n${ev.recent_transcript}`
                : `${ev.speaker} asked: ${ev.request}`;
            const raw = await this.options.onPrompt({
                taskId: ev.task_id,
                sessionId: this._readyInfo?.sessionId ?? "hyper",
                speaker: ev.speaker,
                prompt: promptText,
                systemInstructions: this.buildSystemInstructions(),
                signal: controller.signal,
                emitProgress,
            });
            if (controller.signal.aborted) {
                return;
            }
            if (typeof raw === "string") {
                if (raw.trim()) {
                    this.proc.sendReply(ev.task_id, raw.trim());
                }
            }
            else if (raw && typeof raw === "object") {
                if (raw.stopReason !== "cancelled" && raw.answer?.trim()) {
                    this.proc.sendReply(ev.task_id, raw.answer.trim(), raw.tileSummary);
                }
            }
        }
        catch (err) {
            if (!controller.signal.aborted) {
                const message = err instanceof Error ? err.message : String(err);
                this.proc.sendFailed(ev.task_id, message);
            }
        }
        finally {
            this.activeTurns.delete(ev.task_id);
            if (this.phase !== "closed" && this.activeTurns.size === 0) {
                this._phase = "ready";
            }
        }
    }
}
