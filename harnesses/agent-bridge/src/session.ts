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
import {
  type HeadlessCliJoinOptions,
  HyperHeadlessProcess,
  type ReadyBridgeEvent,
  type StateBridgeEvent,
  type TaskReceivedBridgeEvent,
  type TranscriptBridgeEvent,
} from "./headless-cli.js";
import {
  HyperLiteMcpClient,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./hyper-mcp-client.js";
import type {
  AcpToolKind,
  AcpToolStatus,
  AgentIdentity,
  AgentTask,
  AgentTileState,
  ListenMode,
} from "./protocol.js";

export interface PromptTurnContext {
  readonly taskId: string;
  readonly sessionId: string;
  readonly speakerId: string;
  readonly speaker: string;
  readonly prompt: string;
  readonly recentTranscript: string;
  readonly systemInstructions: string;
  readonly signal: AbortSignal;
  /** Reports a live progress step shown on the Hyper agent tile task list. */
  readonly emitProgress: (step: string) => void;
  /** Emits the concise spoken/tile answer for this task. */
  readonly emitAnswer: (text: string, tileSummary?: string) => void;
  /** Reports a tool start (mapped to `task_progress` on the Hyper agent tile). */
  readonly emitToolStart: (title: string, kind?: AcpToolKind, toolCallId?: string) => string;
  /** Reports a tool update (mapped to `task_progress` on the Hyper agent tile). */
  readonly emitToolUpdate: (toolCallId: string, status: AcpToolStatus, title?: string) => void;
  /** Calls any canonical `hyper-lite` `/mcp` tool (chat, canvas, docs, etc.). */
  readonly callMeetingTool: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<McpToolCallResult>;
  /** Lists currently available `hyper-lite` `/mcp` tools. */
  readonly listMeetingTools: () => Promise<readonly McpToolDefinition[]>;
}

export interface HarnessTurnResult {
  readonly answer?: string;
  readonly tileSummary?: string;
  readonly stopReason?: "end_turn" | "cancelled";
}

export interface HyperCallSessionReadyInfo {
  readonly sessionId: string;
  readonly meetingCode: string;
  readonly meetingName: string;
  readonly participantId: string;
  readonly ownerUserPublicId: string;
  readonly voiceEnabled: boolean;
  readonly wakeWordAvailable: boolean;
  readonly mcpUrl: string | null;
  readonly tools: readonly McpToolDefinition[];
}

export interface HyperCallSessionOptions {
  /** Agent identity shown on the call tile and used for wake-word matching. */
  readonly identity: AgentIdentity;
  /** Optional Hyper API origin override (defaults to stored auth or `https://api.prod.hyper.video`). */
  readonly apiUrl?: string;
  /** Optional meeting short code when in multiple calls. */
  readonly meetingCode?: string;
  /** Optional specific meeting session short ID. */
  readonly sessionId?: string;
  /** Optional path to `~/.config/hyper/agent.toml`. */
  readonly configPath?: string;
  /** Optional path to `~/.hyper/auth.json`. */
  readonly authPath?: string;
  /** Optional voice provider override (`openai-realtime` | `none`). */
  readonly voiceProvider?: "openai-realtime" | "none";
  /** Override path to `hyper-headless-cli` binary. */
  readonly cliBin?: string;
  /** Full custom command argv for `hyper-headless-cli` (primarily for tests). */
  readonly cliCommand?: readonly string[];
  /** Working directory. */
  readonly cwd?: string;
  /** Optional custom canonical MCP client (primarily for tests). */
  readonly mcpClient?: HyperLiteMcpClient | null;
  /** Optional explicit MCP endpoint URL override. */
  readonly mcpUrl?: string;
  /** Optional explicit access token override for canonical MCP. */
  readonly accessToken?: string;
  /** Called once `hyper-headless-cli` emits `ready` and MCP tools are discovered. */
  readonly onReady?: (info: HyperCallSessionReadyInfo) => void | Promise<void>;
  /** Handles each incoming spoken/voice-delegated task from the call. */
  readonly onPrompt: (turn: PromptTurnContext) => Promise<HarnessTurnResult | string | void>;
  /** Called whenever the agent tile state updates. */
  readonly onState?: (state: StateBridgeEvent) => void;
  /** Called on live room transcript lines (when room transcription is enabled). */
  readonly onTranscript?: (line: TranscriptBridgeEvent) => void;
  /** Ready handshake timeout in milliseconds (default 30s). */
  readonly readyTimeoutMs?: number;
  /** Optional stderr logger from `hyper-headless-cli`. */
  readonly log?: (line: string) => void;
}

export type SessionPhase = "connecting" | "ready" | "working" | "closed";

export class HyperCallSession extends EventEmitter {
  private readonly proc: HyperHeadlessProcess;
  private readonly mcp: HyperLiteMcpClient | null;
  private readonly options: HyperCallSessionOptions;
  private readonly activeTurns = new Map<string, AbortController>();
  private readonly transcriptBuffer: TranscriptBridgeEvent[] = [];

  private _phase: SessionPhase = "connecting";
  private _readyInfo: HyperCallSessionReadyInfo | null = null;
  private _tileState: AgentTileState = "idle";
  private _listening = false;
  private _listenMode: ListenMode = "manual";
  private _wakeWordAvailable = false;
  private _tasks: readonly AgentTask[] = [];

  private constructor(
    proc: HyperHeadlessProcess,
    mcp: HyperLiteMcpClient | null,
    options: HyperCallSessionOptions,
  ) {
    super();
    this.proc = proc;
    this.mcp = mcp;
    this.options = options;

    proc.on("state", (ev: StateBridgeEvent) => {
      this._tileState = ev.state;
      this._listening = ev.listening;
      this._listenMode = ev.listen_mode;
      this._wakeWordAvailable = ev.wake_word_available;
      this._tasks = ev.tasks;
      this.options.onState?.(ev);
      this.emit("state", ev);
    });

    proc.on("transcript", (ev: TranscriptBridgeEvent) => {
      if (ev.is_final) {
        this.transcriptBuffer.push(ev);
        if (this.transcriptBuffer.length > 50) {
          this.transcriptBuffer.shift();
        }
      }
      this.options.onTranscript?.(ev);
      this.emit("transcript", ev);
    });

    proc.on("task_received", (ev: TaskReceivedBridgeEvent) => {
      void this.handleTask(ev);
    });

    proc.on("error", (err: unknown) => {
      const error =
        err instanceof Error
          ? err
          : typeof err === "object" && err !== null && "message" in err
            ? new Error(String((err as { message: unknown }).message))
            : new Error(String(err));
      if (this.listenerCount("error") > 0) {
        this.emit("error", error);
      }
    });

    proc.on("close", (code: number, reason: string) => {
      this.setPhase("closed");
      for (const [, controller] of this.activeTurns) {
        controller.abort(new Error(`Hyper call ended: ${reason}`));
      }
      this.activeTurns.clear();
      this.mcp?.close();
      this.emit("close", code, reason);
    });
  }

  static async connect(options: HyperCallSessionOptions): Promise<HyperCallSession> {
    const cliOpts: HeadlessCliJoinOptions = {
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

    let mcpClient: HyperLiteMcpClient | null = null;
    if (options.mcpClient !== undefined) {
      mcpClient = options.mcpClient;
    } else {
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

    const readyEvent = await new Promise<ReadyBridgeEvent>((resolve, reject) => {
      const timeoutMs = options.readyTimeoutMs ?? 30_000;
      const timer = setTimeout(() => {
        cleanup();
        proc.leave();
        reject(new Error(`Timed out waiting for hyper-headless-cli to join call (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      const onReady = (ev: ReadyBridgeEvent) => {
        cleanup();
        resolve(ev);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = (_code: number, reason: string) => {
        cleanup();
        reject(
          new Error(
            `hyper-headless-cli exited before joining call (${reason || proc.lastStderr || "unknown"})`,
          ),
        );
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

    let tools: readonly McpToolDefinition[] = [];
    if (mcpClient) {
      try {
        await mcpClient.initialize();
        tools = await mcpClient.listTools();
      } catch (err) {
        session.emit(
          "warning",
          `Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const info: HyperCallSessionReadyInfo = {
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

  get phase(): SessionPhase {
    return this._phase;
  }

  get readyInfo(): HyperCallSessionReadyInfo | null {
    return this._readyInfo;
  }

  get currentSessionId(): string | null {
    return this._readyInfo?.sessionId ?? null;
  }

  get tileState(): AgentTileState {
    return this._tileState;
  }

  get listening(): boolean {
    return this._listening;
  }

  get listenMode(): ListenMode {
    return this._listenMode;
  }

  get wakeWordAvailable(): boolean {
    return this._wakeWordAvailable;
  }

  get tasks(): readonly AgentTask[] {
    return this._tasks;
  }

  get recentTranscript(): readonly TranscriptBridgeEvent[] {
    return this.transcriptBuffer;
  }

  /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
  say(text: string): void {
    if (!text.trim()) return;
    this.proc.sendSay(text.trim());
  }

  /** Updates the agent tile display name and optional wake-word aliases. */
  setName(name: string, wakeNames?: readonly string[]): void {
    if (!name.trim()) return;
    this.proc.setName(name.trim(), wakeNames);
  }

  /** Reports live progress for a specific task ID onto the agent tile. */
  reportProgress(taskId: string, step: string): void {
    this.proc.sendProgress(taskId, step);
  }

  /** Lists tools exposed by `hyper-lite`'s canonical `/mcp` server. */
  async listMeetingTools(refresh = false): Promise<readonly McpToolDefinition[]> {
    if (!this.mcp) return [];
    return await this.mcp.listTools({ refresh });
  }

  /** Invokes a tool on `hyper-lite`'s canonical `/mcp` server (chat, canvas, docs, etc.). */
  async callMeetingTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpToolCallResult> {
    if (!this.mcp) {
      throw new Error(
        "Canonical Hyper MCP client is not configured (sign in with `hyper_call_login` first).",
      );
    }
    return await this.mcp.callTool(name, args);
  }

  /** Gracefully leaves the call and shuts down `hyper-headless-cli`. */
  disconnect(): void {
    for (const [, controller] of this.activeTurns) {
      controller.abort(new Error("Disconnected by user"));
    }
    this.activeTurns.clear();
    this.mcp?.close();
    this.proc.leave();
    this.setPhase("closed");
  }

  private setPhase(phase: SessionPhase): void {
    if (this._phase === phase) return;
    this._phase = phase;
    this.emit("phase", phase);
  }

  private buildSystemInstructions(): string {
    const meetingName = this._readyInfo?.meetingName || this._readyInfo?.meetingCode || "Hyper call";
    const lines = [
      `You are connected to the live Hyper video call "${meetingName}" (session ${this._readyInfo?.sessionId ?? "active"}).`,
      "Keep spoken replies concise, direct, and conversational (1–3 sentences unless asked for detail).",
      "Only write to meeting chat when explicitly asked or when sharing links/code/structured output.",
    ];
    if (this._readyInfo && !this._readyInfo.wakeWordAvailable) {
      lines.push(
        "Room transcription is currently off; the agent tile is in manual Listen mode until a participant enables captions.",
      );
    }
    return lines.join(" ");
  }

  private async handleTask(ev: TaskReceivedBridgeEvent): Promise<void> {
    const controller = new AbortController();
    this.activeTurns.set(ev.task_id, controller);
    this.setPhase("working");

    let answered = false;
    const emitProgress = (step: string) => {
      if (!step.trim() || controller.signal.aborted) return;
      this.proc.sendProgress(ev.task_id, step.trim());
    };
    const emitAnswer = (text: string, tileSummary?: string) => {
      if (!text.trim() || answered || controller.signal.aborted) return;
      answered = true;
      this.proc.sendReply(ev.task_id, text.trim(), tileSummary);
    };
    const emitToolStart = (
      title: string,
      _kind: AcpToolKind = "other",
      toolCallId = `tool-${randomUUID().slice(0, 8)}`,
    ): string => {
      emitProgress(title);
      return toolCallId;
    };
    const emitToolUpdate = (
      _toolCallId: string,
      status: AcpToolStatus,
      title?: string,
    ) => {
      if (title) {
        emitProgress(title);
      } else if (status === "failed") {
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
      } else if (raw && typeof raw === "object") {
        if (raw.stopReason !== "cancelled" && raw.answer?.trim() && !answered) {
          emitAnswer(raw.answer, raw.tileSummary);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted && !answered) {
        const message = err instanceof Error ? err.message : String(err);
        this.proc.sendFailed(ev.task_id, message);
      }
    } finally {
      this.activeTurns.delete(ev.task_id);
      if (this._phase !== "closed" && this.activeTurns.size === 0) {
        this.setPhase("ready");
      }
    }
  }
}
