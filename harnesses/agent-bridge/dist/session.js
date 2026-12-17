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
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { resolveHyperAccessToken } from "./auth.js";
import { HyperHeadlessProcess, } from "./headless-cli.js";
import { HyperLiteMcpClient, } from "./hyper-mcp-client.js";
export class HyperCallSession extends EventEmitter {
    proc;
    mcp;
    options;
    activeTurns = new Map();
    transcriptBuffer = [];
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
            this.options.onState?.(ev);
            this.emit("state", ev);
        });
        proc.on("transcript", (ev) => {
            if (ev.is_final) {
                this.transcriptBuffer.push(ev);
                if (this.transcriptBuffer.length > 50) {
                    this.transcriptBuffer.shift();
                }
            }
            this.options.onTranscript?.(ev);
            this.emit("transcript", ev);
        });
        proc.on("task_received", (ev) => {
            void this.handleTask(ev);
        });
        proc.on("error", (err) => {
            const error = err instanceof Error
                ? err
                : typeof err === "object" && err !== null && "message" in err
                    ? new Error(String(err.message))
                    : new Error(String(err));
            if (this.listenerCount("error") > 0) {
                this.emit("error", error);
            }
        });
        proc.on("close", (code, reason) => {
            this.setPhase("closed");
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
                await mcpClient.initialize();
                tools = await mcpClient.listTools();
            }
            catch (err) {
                session.emit("warning", `Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`);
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
        session.setPhase("ready");
        session.emit("ready", info);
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
    get recentTranscript() {
        return this.transcriptBuffer;
    }
    /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
    say(text) {
        if (!text.trim())
            return;
        this.proc.sendSay(text.trim());
    }
    /** Updates the agent tile display name and optional wake-word aliases. */
    setName(name, wakeNames) {
        if (!name.trim())
            return;
        this.proc.setName(name.trim(), wakeNames);
    }
    /** Reports live progress for a specific task ID onto the agent tile. */
    reportProgress(taskId, step) {
        this.proc.sendProgress(taskId, step);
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
        for (const [, controller] of this.activeTurns) {
            controller.abort(new Error("Disconnected by user"));
        }
        this.activeTurns.clear();
        this.mcp?.close();
        this.proc.leave();
        this.setPhase("closed");
    }
    setPhase(phase) {
        if (this._phase === phase)
            return;
        this._phase = phase;
        this.emit("phase", phase);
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
        const controller = new AbortController();
        this.activeTurns.set(ev.task_id, controller);
        this.setPhase("working");
        let answered = false;
        const emitProgress = (step) => {
            if (!step.trim() || controller.signal.aborted)
                return;
            this.proc.sendProgress(ev.task_id, step.trim());
        };
        const emitAnswer = (text, tileSummary) => {
            if (!text.trim() || answered || controller.signal.aborted)
                return;
            answered = true;
            this.proc.sendReply(ev.task_id, text.trim(), tileSummary);
        };
        const emitToolStart = (title, _kind = "other", toolCallId = `tool-${randomUUID().slice(0, 8)}`) => {
            emitProgress(title);
            return toolCallId;
        };
        const emitToolUpdate = (_toolCallId, status, title) => {
            if (title) {
                emitProgress(title);
            }
            else if (status === "failed") {
                emitProgress("Tool step failed");
            }
        };
        try {
            const promptText = ev.recent_transcript.trim()
                ? `${ev.speaker} asked: ${ev.request}\n\nRecent transcript:\n${ev.recent_transcript}`
                : `${ev.speaker} asked: ${ev.request}`;
            const raw = await this.options.onPrompt({
                taskId: ev.task_id,
                sessionId: this._readyInfo?.sessionId ?? "hyper",
                speakerId: ev.speaker_id,
                speaker: ev.speaker,
                prompt: promptText,
                recentTranscript: ev.recent_transcript,
                systemInstructions: this.buildSystemInstructions(),
                signal: controller.signal,
                emitProgress,
                emitAnswer,
                emitToolStart,
                emitToolUpdate,
                callMeetingTool: (name, args) => this.callMeetingTool(name, args),
                listMeetingTools: () => this.listMeetingTools(),
            });
            if (controller.signal.aborted) {
                return;
            }
            if (typeof raw === "string") {
                if (raw.trim() && !answered) {
                    emitAnswer(raw);
                }
            }
            else if (raw && typeof raw === "object") {
                if (raw.stopReason !== "cancelled" && raw.answer?.trim() && !answered) {
                    emitAnswer(raw.answer, raw.tileSummary);
                }
            }
        }
        catch (err) {
            if (!controller.signal.aborted && !answered) {
                const message = err instanceof Error ? err.message : String(err);
                this.proc.sendFailed(ev.task_id, message);
            }
        }
        finally {
            this.activeTurns.delete(ev.task_id);
            if (this._phase !== "closed" && this.activeTurns.size === 0) {
                this.setPhase("ready");
            }
        }
    }
}
//# sourceMappingURL=session.js.map