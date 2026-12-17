/**
 * High-level Hyper Call session host backed by `hyper-headless-cli` + `hyper-lite`
 * canonical `/mcp`.
 *
 * Bridges any coding-agent harness (Claude Code, OpenCode, Antigravity, Pi,
 * Codex, Hermes) to a live Hyper video call:
 *  - Spawns `hyper-headless-cli join --stdio-bridge` for attested `Agent`
 *    workload admission, canonical transcription wake-word, local duplex voice,
 *    and Hyper Core bidirectional tile signaling (`agent` / `agent-control`).
 *  - Opens `HyperLiteMcpClient` against `${apiUrl}/mcp` so canonical Hyper tools
 *    (documents, canvases, meetings, transcripts, summaries, links, files,
 *    calendars, workspaces) execute through Hyper's canonical MCP API.
 *  - Delivers incoming `task_received` events to the harness's `onPrompt`
 *    handler and forwards live progress (`task_progress`), spoken answers
 *    (`task_reply`), and failures (`task_failed`) back to the tile & voice model.
 */

import { EventEmitter } from "node:events";
import {
  DEFAULT_HYPER_API_URL,
  normalizeOrigin,
  resolveHyperAccessToken,
} from "./auth.js";
import {
  type ErrorBridgeEvent,
  type HeadlessCliJoinOptions,
  HyperHeadlessProcess,
  type ReadyBridgeEvent,
  type StateBridgeEvent,
  type TaskReceivedBridgeEvent,
} from "./headless-cli.js";
import {
  HyperLiteMcpClient,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./hyper-mcp-client.js";
import type {
  AgentIdentity,
  AgentTask,
  AgentTileState,
  ListenMode,
} from "./protocol.js";

export interface PromptTurnContext {
  readonly taskId: string;
  readonly sessionId: string;
  readonly speaker: string;
  readonly prompt: string;
  readonly systemInstructions: string;
  readonly signal: AbortSignal;
  /** Reports a live progress step shown on the Hyper agent tile task list. */
  readonly emitProgress: (step: string) => void;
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
  /** Serialize incoming `onPrompt` invocations one at a time (FIFO). */
  readonly serializePrompts?: boolean;
  /** Called once `hyper-headless-cli` emits `ready` and MCP tools are discovered. */
  readonly onReady?: (info: HyperCallSessionReadyInfo) => void | Promise<void>;
  /** Called if the underlying `hyper-headless-cli` process closes (including during `connect()`). */
  readonly onClose?: (code: number, reason: string) => void;
  /** Optional AbortSignal to cancel an in-flight `connect()` attempt. */
  readonly signal?: AbortSignal;
  /** Handles each incoming spoken/voice-delegated task from the call. */
  readonly onPrompt: (turn: PromptTurnContext) => Promise<HarnessTurnResult | string | void>;
  /** Ready handshake timeout in milliseconds (default 30s). */
  readonly readyTimeoutMs?: number;
  /** Optional diagnostic logger (receives stderr lines and bridge warnings). */
  readonly log?: (line: string) => void;
}

export type SessionPhase = "connecting" | "ready" | "working" | "closed";

export class HyperCallSession extends EventEmitter {
  private readonly proc: HyperHeadlessProcess;
  private readonly mcp: HyperLiteMcpClient | null;
  private readonly options: HyperCallSessionOptions;
  private readonly activeTurns = new Map<string, AbortController>();
  private promptQueue: Promise<void> = Promise.resolve();
  private pendingTasks: TaskReceivedBridgeEvent[] = [];

  private _phase: SessionPhase = "connecting";
  private _readyInfo: HyperCallSessionReadyInfo | null = null;
  private _tileState: AgentTileState = "idle";
  private _listening = false;
  private _listenMode: ListenMode = "manual";
  private _wakeWordAvailable = false;
  private _tasks: readonly AgentTask[] = [];
  private receivedStateEvent = false;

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
      this.receivedStateEvent = true;
      this._tileState = ev.state;
      this._listening = ev.listening;
      this._listenMode = ev.listen_mode;
      this._wakeWordAvailable = ev.wake_word_available;
      this._tasks = ev.tasks;
    });

    proc.on("task_received", (ev: TaskReceivedBridgeEvent) => {
      if (this._phase === "closed") {
        return;
      }
      if (this._phase === "connecting") {
        this.pendingTasks.push(ev);
        return;
      }
      this.dispatchTask(ev);
    });

    proc.on("error", (err: Error) => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
    });

    proc.on("bridgeError", (ev: ErrorBridgeEvent) => {
      this.log(`hyper-headless-cli bridge error: ${ev.message}`);
      if (this.listenerCount("error") > 0) {
        this.emit("error", new Error(ev.message));
      }
    });

    proc.on("close", (code: number, reason: string) => {
      this._phase = "closed";
      this.pendingTasks = [];
      for (const [, controller] of this.activeTurns) {
        controller.abort(new Error(`Hyper call ended: ${reason}`));
      }
      this.activeTurns.clear();
      this.mcp?.close();
      this.emit("close", code, reason);
      try {
        this.options.onClose?.(code, reason);
      } catch {
        // Best-effort close callback.
      }
    });
  }

  static async connect(options: HyperCallSessionOptions): Promise<HyperCallSession> {
    if (options.signal?.aborted) {
      throw new Error("Hyper call connect was aborted.");
    }

    const rawApiUrl = options.apiUrl?.trim() || undefined;
    const validatedApiUrl = rawApiUrl ? normalizeOrigin(rawApiUrl) : undefined;
    const rawMcpUrl = options.mcpUrl?.trim() || undefined;
    const validatedMcpOrigin = rawMcpUrl ? normalizeOrigin(rawMcpUrl) : undefined;
    const explicitToken = options.accessToken?.trim() || undefined;

    let mcpClient: HyperLiteMcpClient | null = null;
    if (options.mcpClient !== undefined) {
      mcpClient = options.mcpClient;
    } else if (explicitToken) {
      const envApiUrl = process.env.HYPER_API_URL?.trim() || undefined;
      const targetOrigin =
        validatedApiUrl ?? (envApiUrl ? normalizeOrigin(envApiUrl) : DEFAULT_HYPER_API_URL);
      const mcpUrl = rawMcpUrl ?? `${targetOrigin}/mcp`;
      mcpClient = new HyperLiteMcpClient({
        url: mcpUrl,
        accessToken: explicitToken,
        clientName: options.identity.name,
        clientVersion: options.identity.version,
      });
    } else {
      const creds = resolveHyperAccessToken({
        apiUrl: validatedApiUrl,
        authPath: options.authPath,
      });
      const mcpUrl = rawMcpUrl ?? (creds ? `${creds.apiUrl}/mcp` : null);
      if (creds && mcpUrl) {
        if (validatedMcpOrigin && validatedMcpOrigin !== creds.apiUrl) {
          throw new Error(
            `Refusing to send stored Hyper credentials for ${creds.apiUrl} to different MCP origin ${validatedMcpOrigin}.`,
          );
        }
        mcpClient = new HyperLiteMcpClient({
          url: mcpUrl,
          accessToken: creds.accessToken,
          clientName: options.identity.name,
          clientVersion: options.identity.version,
        });
      }
    }

    const cliOpts: HeadlessCliJoinOptions = {
      cliBin: options.cliBin,
      command: options.cliCommand,
      displayName: options.identity.title || options.identity.name,
      wakeNames: options.identity.wakeNames,
      apiUrl: validatedApiUrl,
      sessionId: options.sessionId,
      meetingCode: options.meetingCode,
      configPath: options.configPath,
      authPath: options.authPath,
      voiceProvider: options.voiceProvider,
      cwd: options.cwd,
      onStderr: options.log,
    };

    const proc = HyperHeadlessProcess.spawn(cliOpts);
    const session = new HyperCallSession(proc, mcpClient, options);

    const connectAbortError = () => new Error("Hyper call connect was aborted.");
    let abortConnectReject: ((err: Error) => void) | null = null;
    const onConnectAbort = () => {
      void session.disconnect();
      abortConnectReject?.(connectAbortError());
    };
    options.signal?.addEventListener("abort", onConnectAbort, { once: true });

    try {
      const readyEvent = await new Promise<ReadyBridgeEvent>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(connectAbortError());
          return;
        }
        const timeoutMs = options.readyTimeoutMs ?? 30_000;
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(`Timed out waiting for hyper-headless-cli to join call (${timeoutMs}ms)`),
          );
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
        const onAbortReject = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          clearTimeout(timer);
          if (abortConnectReject === onAbortReject) {
            abortConnectReject = null;
          }
          proc.off("ready", onReady);
          proc.off("error", onError);
          proc.off("close", onClose);
        };

        abortConnectReject = onAbortReject;
        proc.once("ready", onReady);
        proc.once("error", onError);
        proc.once("close", onClose);
      });

      let tools: readonly McpToolDefinition[] = [];
      if (mcpClient) {
        try {
          if (options.signal) {
            tools = await new Promise<readonly McpToolDefinition[]>((resolve, reject) => {
              if (options.signal!.aborted) {
                reject(connectAbortError());
                return;
              }
              abortConnectReject = reject;
              mcpClient.listTools().then(
                (result) => {
                  if (abortConnectReject === reject) {
                    abortConnectReject = null;
                  }
                  resolve(result);
                },
                (err) => {
                  if (abortConnectReject === reject) {
                    abortConnectReject = null;
                  }
                  reject(err);
                },
              );
            });
          } else {
            tools = await mcpClient.listTools();
          }
        } catch (err) {
          if (options.signal?.aborted) {
            throw connectAbortError();
          }
          session.log(
            `Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (options.signal?.aborted) {
        throw connectAbortError();
      }
      if (session.isClosed()) {
        throw new Error(
          `hyper-headless-cli exited before session became ready (${proc.lastStderr || "closed"})`,
        );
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
      if (!session.receivedStateEvent) {
        session._wakeWordAvailable = readyEvent.wake_word_available;
        session._listenMode = readyEvent.wake_word_available ? "wakeWord" : "manual";
      }

      await options.onReady?.(info);

      if (options.signal?.aborted) {
        throw connectAbortError();
      }
      if (session.isClosed()) {
        throw new Error(
          `hyper-headless-cli exited while finalizing session (${proc.lastStderr || "closed"})`,
        );
      }

      session._phase = "ready";
      session.drainPendingTasks();
      return session;
    } catch (err) {
      await session.disconnect();
      throw err;
    } finally {
      abortConnectReject = null;
      options.signal?.removeEventListener("abort", onConnectAbort);
    }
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

  /** Speaks or queues a short announcement into the call via `hyper-headless-cli`. */
  say(text: string): void {
    if (!text.trim()) return;
    this.proc.sendSay(text.trim());
  }

  /** Lists tools exposed by `hyper-lite`'s canonical `/mcp` server. */
  async listMeetingTools(refresh = false): Promise<readonly McpToolDefinition[]> {
    if (!this.mcp) return [];
    return await this.mcp.listTools({ refresh });
  }

  /** Invokes a tool on `hyper-lite`'s canonical `/mcp` server (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces). */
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
  disconnect(): Promise<void> {
    this._phase = "closed";
    this.pendingTasks = [];
    for (const [, controller] of this.activeTurns) {
      controller.abort(new Error("Disconnected by user"));
    }
    this.activeTurns.clear();
    this.mcp?.close();
    return this.proc.leave();
  }

  private isClosed(): boolean {
    return this._phase === "closed";
  }

  private dispatchTask(ev: TaskReceivedBridgeEvent): void {
    if (this._phase === "closed") {
      return;
    }
    if (this.options.serializePrompts) {
      this.promptQueue = this.promptQueue
        .then(() => this.handleTask(ev))
        .catch(() => undefined);
    } else {
      void this.handleTask(ev);
    }
  }

  private drainPendingTasks(): void {
    if (this._phase === "closed" || this.pendingTasks.length === 0) {
      this.pendingTasks = [];
      return;
    }
    const queued = this.pendingTasks;
    this.pendingTasks = [];
    for (const ev of queued) {
      this.dispatchTask(ev);
    }
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  private buildSystemInstructions(): string {
    const meetingName = this._readyInfo?.meetingName || this._readyInfo?.meetingCode || "Hyper call";
    const lines = [
      `You are connected to the live Hyper video call "${meetingName}" (session ${this._readyInfo?.sessionId ?? "active"}).`,
      "Keep spoken replies concise, direct, and conversational (1–3 sentences unless asked for detail).",
      "Use canonical Hyper MCP tools (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) only when requested or needed to look up or share structured context.",
    ];
    if (this._readyInfo && !this._readyInfo.wakeWordAvailable) {
      lines.push(
        "Room transcription is currently off; the agent tile is in manual Listen mode until a participant enables captions.",
      );
    }
    return lines.join(" ");
  }

  private async handleTask(ev: TaskReceivedBridgeEvent): Promise<void> {
    if (this._phase === "closed") return;
    const controller = new AbortController();
    this.activeTurns.set(ev.task_id, controller);
    this._phase = "working";

    const emitProgress = (step: string) => {
      if (!step.trim() || controller.signal.aborted) return;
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
        } else {
          this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
        }
      } else if (raw && typeof raw === "object") {
        if (raw.stopReason === "cancelled") {
          return;
        }
        if (raw.answer?.trim()) {
          this.proc.sendReply(ev.task_id, raw.answer.trim(), raw.tileSummary);
        } else {
          this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
        }
      } else {
        this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        this.proc.sendFailed(ev.task_id, message);
      }
    } finally {
      this.activeTurns.delete(ev.task_id);
      if (this.phase !== "closed" && this.activeTurns.size === 0) {
        this._phase = "ready";
      }
    }
  }
}
