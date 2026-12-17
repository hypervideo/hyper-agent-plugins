/**
 * Native Pi Coding Agent extension for Hyper Video Calls (`@hypervideo/pi-hyper`).
 *
 * Install:
 *   pi install git:github.com/hypervideo/hyper-agent-plugins
 *
 * Usage inside Pi:
 *   /hyper login
 *   /hyper join [meeting-code]
 *   /hyper status
 *   /hyper leave
 *
 * Drives local `hyper-headless-cli join --stdio-bridge` + `hyper-lite`'s
 * canonical `/mcp` server via `HyperCallSession`.
 */

import {
  HyperCallSession,
  type HyperLiteMcpClient,
  pollDeviceLogin,
  type PromptTurnContext,
  startDeviceLogin,
} from "@hypervideo/agent-bridge";

/** Structural subset of Pi's `ExtensionContext` / `ExtensionAPI` (zero runtime peer dep). */
export interface PiUiContext {
  readonly notify?: (message: string, level?: "info" | "warning" | "error") => void;
  readonly setStatus?: (key: string, text: string | undefined) => void;
  readonly setWidget?: (key: string, lines: readonly string[] | undefined) => void;
}

export interface PiExtensionContext {
  readonly cwd?: string;
  readonly ui?: PiUiContext;
  readonly abort?: () => void;
  readonly isIdle?: () => boolean;
}

export interface PiToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly details?: Record<string, unknown>;
}

export interface PiToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiExtensionContext,
  ) => Promise<PiToolResult>;
}

export interface PiEventPayload {
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  readonly message?: {
    readonly role?: string;
    readonly content?: string | ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  };
  readonly messages?: ReadonlyArray<{
    readonly role?: string;
    readonly content?: string | ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  }>;
}

export interface PiExtensionAPI {
  readonly on: (
    event: string,
    handler: (event: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>,
  ) => void;
  readonly registerCommand: (
    name: string,
    def: {
      readonly description: string;
      readonly handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ) => void;
  readonly registerTool: (def: PiToolDefinition) => void;
  readonly sendUserMessage: (
    content: string,
    options?: { readonly deliverAs?: "steer" | "followUp" },
  ) => void;
}

export interface HyperPiExtensionOptions {
  readonly cliBin?: string;
  readonly cliCommand?: readonly string[];
  readonly mcpClient?: HyperLiteMcpClient | null;
  /** Maximum time to wait for Pi to emit `agent_end` before failing the turn (default 300000ms). */
  readonly turnTimeoutMs?: number;
}

function extractMessageText(message: PiEventPayload["message"] | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      chunks.push(part.text.trim());
    }
  }
  return chunks.join("\n").trim();
}

function extractAssistantText(message: PiEventPayload["message"] | undefined): string {
  if (!message || message.role !== "assistant") return "";
  return extractMessageText(message);
}

export function createHyperPiExtension(extOptions: HyperPiExtensionOptions = {}) {
  return function hyperPiExtension(pi: PiExtensionAPI): void {
    let session: HyperCallSession | null = null;
    let latestCtx: PiExtensionContext | null = null;
    let loginAbortController: AbortController | null = null;
    let shutdown = false;
    let agentBusy = false;
    let joinGeneration = 0;
    let joinQueue: Promise<unknown> = Promise.resolve();
    let activeTurn: {
      readonly context: PromptTurnContext;
      readonly marker: string;
      readonly resolve: (answer: string) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
      awaitingOwnRun: boolean;
      lastAssistantText: string;
    } | null = null;
    let meetingToolNames: string[] = [];

    const cancelPendingLogin = () => {
      if (loginAbortController) {
        loginAbortController.abort();
        loginAbortController = null;
      }
    };

    const clearActiveTurn = () => {
      if (activeTurn) {
        clearTimeout(activeTurn.timer);
        activeTurn = null;
      }
    };

    const updateUi = (phase: "off" | "connecting" | "ready" | "working", detail?: string) => {
      const ui = latestCtx?.ui;
      if (!ui) return;
      if (phase === "off") {
        ui.setStatus?.("hyper", undefined);
        ui.setWidget?.("hyper", undefined);
        return;
      }
      const badge =
        phase === "working"
          ? "● Hyper Call (working)"
          : phase === "ready"
            ? "● Hyper Call (live)"
            : "○ Hyper Call (connecting)";
      ui.setStatus?.("hyper", badge);
      const widgetLines = [
        `${badge}${meetingToolNames.length > 0 ? ` — ${meetingToolNames.length} MCP tools` : ""}`,
      ];
      if (detail) {
        widgetLines.push(`  ${detail}`);
      }
      ui.setWidget?.("hyper", widgetLines);
    };

    const loginHyper = async (apiUrl: string | undefined, ctx: PiExtensionContext): Promise<string> => {
      latestCtx = ctx;
      cancelPendingLogin();
      const start = await startDeviceLogin({ apiUrl });
      const controller = new AbortController();
      loginAbortController = controller;
      ctx.ui?.notify?.(
        `Sign in to Hyper: ${start.verificationUriComplete} (code ${start.userCode})`,
        "info",
      );
      void pollDeviceLogin(start, { signal: controller.signal })
        .then((stored) => {
          if (loginAbortController === controller) {
            loginAbortController = null;
          }
          latestCtx?.ui?.notify?.(
            `Signed in to ${stored.apiUrl}! Run /hyper join with no arguments.`,
            "info",
          );
        })
        .catch((err) => {
          if (loginAbortController === controller) {
            loginAbortController = null;
          }
          if (controller.signal.aborted) {
            return;
          }
          latestCtx?.ui?.notify?.(
            `Hyper login failed: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        });
      return JSON.stringify({
        signedIn: false,
        userCode: start.userCode,
        verificationUrl: start.verificationUriComplete,
        message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, run /hyper join with no arguments.`,
      });
    };

    const joinCallSerialized = async (
      gen: number,
      meetingArg: string,
      ctx: PiExtensionContext,
    ): Promise<string> => {
      latestCtx = ctx;
      if (shutdown || gen !== joinGeneration) {
        throw new Error("Hyper call join was cancelled or superseded.");
      }
      if (session) {
        const prev = session;
        session = null;
        await prev.disconnect();
        clearActiveTurn();
      }
      if (shutdown || gen !== joinGeneration) {
        throw new Error("Hyper call join was cancelled or superseded.");
      }

      updateUi("connecting");

      try {
        const nextSession = await HyperCallSession.connect({
          identity: {
            name: "pi",
            title: "Pi",
            version: "0.2.0",
          },
          meetingCode: meetingArg.trim() || undefined,
          cliBin: extOptions.cliBin,
          cliCommand: extOptions.cliCommand,
          mcpClient: extOptions.mcpClient,
          cwd: ctx.cwd ?? process.cwd(),
          serializePrompts: true,
          onReady: (info) => {
            if (shutdown || gen !== joinGeneration) return;
            meetingToolNames = info.tools.map((t) => t.name);
            updateUi("ready");
            latestCtx?.ui?.notify?.(
              `Connected to ${info.meetingName || info.meetingCode} (${meetingToolNames.length} MCP tools ready)`,
              "info",
            );
          },
          onPrompt: (turn) =>
            new Promise<{ answer?: string; stopReason: "end_turn" | "cancelled" }>(
              (resolve, reject) => {
                if (turn.signal.aborted) {
                  resolve({ stopReason: "cancelled" });
                  return;
                }
                updateUi("working", `Request: ${turn.prompt.slice(0, 80)}`);

                let settled = false;
                const finish = (answer: string) => {
                  if (settled) return;
                  settled = true;
                  if (activeTurn?.context === turn) {
                    clearActiveTurn();
                  }
                  updateUi(session && session.phase !== "closed" ? "ready" : "off");
                  resolve(
                    turn.signal.aborted
                      ? { stopReason: "cancelled" }
                      : { answer: answer || "Done.", stopReason: "end_turn" },
                  );
                };

                const fail = (err: Error) => {
                  if (settled) return;
                  settled = true;
                  if (activeTurn?.context === turn) {
                    clearActiveTurn();
                  }
                  updateUi(session && session.phase !== "closed" ? "ready" : "off");
                  reject(err);
                };

                const timeoutMs = extOptions.turnTimeoutMs ?? 300_000;
                const timer = setTimeout(() => {
                  fail(new Error(`Timed out waiting for Pi response (${timeoutMs}ms)`));
                }, timeoutMs);
                timer.unref?.();

                const marker = `[Hyper Call Task ${turn.taskId}]`;
                const wasAlreadyBusy = agentBusy || latestCtx?.isIdle?.() === false;
                activeTurn = {
                  context: turn,
                  marker,
                  resolve: finish,
                  reject: fail,
                  timer,
                  awaitingOwnRun: wasAlreadyBusy,
                  lastAssistantText: "",
                };

                turn.signal.addEventListener(
                  "abort",
                  () => {
                    if (activeTurn?.context === turn) {
                      try {
                        latestCtx?.abort?.();
                      } catch {
                        // Best-effort abort.
                      }
                      finish("");
                    }
                  },
                  { once: true },
                );

                try {
                  pi.sendUserMessage(
                    `${marker}\n[Hyper Call Context]\n${turn.systemInstructions}\n\n[Spoken Request]\n${turn.prompt}`,
                    { deliverAs: "steer" },
                  );
                } catch (err) {
                  fail(err instanceof Error ? err : new Error(String(err)));
                }
              },
            ),
        });

        if (shutdown || gen !== joinGeneration) {
          await nextSession.disconnect();
          throw new Error("Hyper call join was cancelled or superseded while connecting.");
        }

        session = nextSession;
        nextSession.on("close", (_code: number, reason: string) => {
          if (session === nextSession) {
            session = null;
            clearActiveTurn();
            meetingToolNames = [];
            updateUi("off");
            latestCtx?.ui?.notify?.(`Disconnected from Hyper call (${reason || "ended"})`, "info");
          }
        });

        const info = nextSession.readyInfo;
        return JSON.stringify({
          connected: true,
          phase: nextSession.phase,
          sessionId: info?.sessionId ?? null,
          meetingCode: info?.meetingCode ?? null,
          meetingName: info?.meetingName ?? null,
          wakeWordAvailable: info?.wakeWordAvailable ?? false,
          meetingTools: meetingToolNames,
        });
      } catch (err) {
        if (!session) {
          updateUi("off");
        }
        throw err;
      }
    };

    const joinCall = (meetingArg: string, ctx: PiExtensionContext): Promise<string> => {
      const gen = ++joinGeneration;
      const run = joinQueue.then(
        () => joinCallSerialized(gen, meetingArg, ctx),
        () => joinCallSerialized(gen, meetingArg, ctx),
      );
      joinQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };

    const leaveCall = (ctx?: PiExtensionContext): string => {
      if (ctx) latestCtx = ctx;
      joinGeneration += 1;
      if (!session) {
        return JSON.stringify({ disconnected: false, message: "Not connected to a Hyper call." });
      }
      const prev = session;
      session = null;
      meetingToolNames = [];
      void prev.disconnect();
      clearActiveTurn();
      updateUi("off");
      latestCtx?.ui?.notify?.("Left Hyper call", "info");
      return JSON.stringify({ disconnected: true });
    };

    pi.on("agent_start", (_event, ctx) => {
      latestCtx = ctx;
      agentBusy = true;
      if (activeTurn?.awaitingOwnRun) {
        activeTurn.awaitingOwnRun = false;
      }
    });

    pi.on("tool_execution_start", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn || activeTurn.awaitingOwnRun || !event.toolName) return;
      activeTurn.context.emitProgress(`Running ${event.toolName}`);
      updateUi("working", `Running ${event.toolName}…`);
    });

    pi.on("tool_execution_end", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn || activeTurn.awaitingOwnRun || !event.toolName) return;
      activeTurn.context.emitProgress(
        event.isError ? `Failed ${event.toolName}` : `Finished ${event.toolName}`,
      );
    });

    pi.on("message_start", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn) return;
      if (
        event.message?.role === "user" &&
        extractMessageText(event.message).includes(activeTurn.marker)
      ) {
        activeTurn.awaitingOwnRun = false;
      }
    });

    pi.on("message_end", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn) return;
      if (
        event.message?.role === "user" &&
        extractMessageText(event.message).includes(activeTurn.marker)
      ) {
        activeTurn.awaitingOwnRun = false;
        return;
      }
      if (activeTurn.awaitingOwnRun) return;
      const text = extractAssistantText(event.message);
      if (text) {
        activeTurn.lastAssistantText = text;
      }
    });

    pi.on("agent_end", (event, ctx) => {
      latestCtx = ctx;
      agentBusy = false;
      if (!activeTurn) return;
      if (activeTurn.awaitingOwnRun) {
        const steeredIntoCurrentRun =
          Array.isArray(event.messages) &&
          event.messages.some(
            (m) => m.role === "user" && extractMessageText(m).includes(activeTurn!.marker),
          );
        if (!steeredIntoCurrentRun) {
          // Ignore completion of an unrelated prior run; our queued turn runs next.
          activeTurn.awaitingOwnRun = false;
          return;
        }
        activeTurn.awaitingOwnRun = false;
      }
      let finalText = activeTurn.lastAssistantText;
      if (!finalText && Array.isArray(event.messages)) {
        for (let i = event.messages.length - 1; i >= 0; i--) {
          const text = extractAssistantText(event.messages[i]);
          if (text) {
            finalText = text;
            break;
          }
        }
      }
      const turn = activeTurn;
      clearActiveTurn();
      turn.resolve(finalText);
    });

    pi.on("session_shutdown", () => {
      shutdown = true;
      joinGeneration += 1;
      cancelPendingLogin();
      if (session) {
        const prev = session;
        session = null;
        void prev.disconnect();
      }
      clearActiveTurn();
    });

    pi.registerCommand("hyper", {
      description:
        "Connect Pi to a live Hyper video call (/hyper join [meeting-code] | login [api-url] | status | leave)",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        try {
          const trimmed = args.trim();
          const [sub = "status", ...rest] = trimmed.split(/\s+/);
          const tail = rest.join(" ").trim();

          if (sub === "login") {
            await loginHyper(tail || undefined, ctx);
            return;
          }

          if (sub === "join") {
            await joinCall(tail, ctx);
            return;
          }

          if (sub === "leave" || sub === "disconnect") {
            leaveCall(ctx);
            return;
          }

          ctx.ui?.notify?.(
            session && session.phase !== "closed"
              ? `Hyper Call: ${session.phase} (${meetingToolNames.length} MCP tools)`
              : "Hyper Call: not connected. Run `/hyper join`.",
            "info",
          );
        } catch (err) {
          ctx.ui?.notify?.(
            `Hyper command failed: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
      },
    });

    pi.registerTool({
      name: "hyper_call_login",
      label: "Hyper Call Login",
      description:
        "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json) so `/hyper join` works with zero arguments.",
      parameters: {
        type: "object",
        properties: { api_url: { type: "string" } },
      },
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const apiUrl = typeof params.api_url === "string" ? params.api_url : undefined;
        const res = await loginHyper(apiUrl, ctx);
        return { content: [{ type: "text", text: res }] };
      },
    });

    pi.registerTool({
      name: "hyper_call_join",
      label: "Hyper Call Join",
      description:
        "Join your live Hyper video call via `hyper-headless-cli`. Call with NO arguments to auto-join your active call, or pass `meeting_code`.",
      parameters: {
        type: "object",
        properties: { meeting_code: { type: "string" } },
      },
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const meeting = typeof params.meeting_code === "string" ? params.meeting_code : "";
        const res = await joinCall(meeting, ctx);
        return { content: [{ type: "text", text: res }] };
      },
    });

    pi.registerTool({
      name: "hyper_call_leave",
      label: "Hyper Call Leave",
      description: "Disconnect Pi from the current Hyper video call.",
      parameters: { type: "object", properties: {} },
      execute: async (_id, _params, _signal, _onUpdate, ctx) => ({
        content: [{ type: "text", text: leaveCall(ctx) }],
      }),
    });

    pi.registerTool({
      name: "hyper_call_tool",
      label: "Hyper Call Tool",
      description:
        "Invoke any canonical Hyper MCP tool by name (documents, meetings, transcripts, files, links, calendars, workspaces).",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["name"],
      },
      execute: async (_id, params) => {
        if (!session || session.phase === "closed") {
          throw new Error("Not connected to a Hyper call.");
        }
        const res = await session.callMeetingTool(
          String(params.name ?? ""),
          (params.arguments as Record<string, unknown> | undefined) ?? {},
        );
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      },
    });
  };
}

export default createHyperPiExtension();
