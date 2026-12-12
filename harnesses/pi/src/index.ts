/**
 * Native Pi Coding Agent extension for Hyper Video Calls (`@hypervideo/pi-hyper`).
 *
 * Install:
 *   pi install npm:@hypervideo/pi-hyper
 *
 * Usage inside Pi:
 *   /hyper join hyper_link_v1.<pairing-code>
 *   /hyper status
 *   /hyper leave
 *
 * Integrates natively with Pi's ExtensionAPI:
 *  - Registers `/hyper` slash command + `hyper_call_join`, `hyper_call_leave`,
 *    `hyper_post_chat`, and `hyper_call_tool` (open-canvas, transcript, etc.)
 *  - Displays live connection state in Pi's TUI via `ctx.ui.setStatus` & `setWidget`
 *  - Feeds spoken call requests straight into Pi via `pi.sendUserMessage(...)`
 *  - Streams `tool_execution_start` / `tool_execution_end` live to the call tile
 *  - Aborts running turns immediately via `ctx.abort()` on spoken "stop"
 */

import {
  type AcpToolKind,
  type ApproveMode,
  HyperCallSession,
  pollDeviceLogin,
  type PromptTurnContext,
  requestZeroArgCallJoin,
  startDeviceLogin,
} from "@hypervideo/agent-bridge";

function isDirectLinkInput(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith("hyper_link_v1.") ||
    trimmed.startsWith("hyper-agent://") ||
    trimmed.startsWith("ws://") ||
    trimmed.startsWith("wss://") ||
    trimmed.includes("HYPER_AGENT_LINK") ||
    trimmed.includes("hyper_link_v1.") ||
    trimmed.includes("wss://")
  );
}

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

function classifyToolKind(toolName: string): AcpToolKind {
  const lower = toolName.toLowerCase();
  if (lower.includes("read")) return "read";
  if (lower.includes("edit") || lower.includes("write")) return "edit";
  if (lower.includes("grep") || lower.includes("find") || lower.includes("search")) return "search";
  if (lower.includes("bash") || lower.includes("exec")) return "execute";
  return "other";
}

function extractAssistantText(message: PiEventPayload["message"] | undefined): string {
  if (!message || message.role !== "assistant") return "";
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

export default function hyperPiExtension(pi: PiExtensionAPI): void {
  let session: HyperCallSession | null = null;
  let latestCtx: PiExtensionContext | null = null;
  let approveMode: ApproveMode = "ask";
  let activeTurn: {
    readonly context: PromptTurnContext;
    readonly resolve: (answer: string) => void;
    lastAssistantText: string;
  } | null = null;
  const inflightTools = new Map<string, string>();
  let turnQueue: Promise<void> = Promise.resolve();
  let meetingToolNames: string[] = [];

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
      `${badge}${meetingToolNames.length > 0 ? ` — ${meetingToolNames.length} meeting tools` : ""}`,
    ];
    if (detail) {
      widgetLines.push(`  ${detail}`);
    }
    ui.setWidget?.("hyper", widgetLines);
  };

  const loginHyper = async (apiUrl: string | undefined, ctx: PiExtensionContext): Promise<string> => {
    latestCtx = ctx;
    const start = await startDeviceLogin({ apiUrl });
    ctx.ui?.notify?.(
      `Sign in to Hyper: ${start.verificationUriComplete} (code ${start.userCode})`,
      "info",
    );
    void pollDeviceLogin(start)
      .then((stored) => {
        latestCtx?.ui?.notify?.(
          `Signed in to ${stored.apiUrl}! Run /hyper join with no arguments.`,
          "info",
        );
      })
      .catch((err) => {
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

  const joinCall = async (linkInput: string, ctx: PiExtensionContext): Promise<string> => {
    latestCtx = ctx;
    if (session) {
      session.disconnect(0);
      session = null;
    }

    updateUi("connecting");

    const trimmedLink = linkInput.trim();
    let resolvedLink = trimmedLink;
    let resolvedToken = process.env.HYPER_AGENT_LINK_TOKEN;
    let meetingName: string | undefined;

    if (!trimmedLink || !isDirectLinkInput(trimmedLink)) {
      try {
        const approved = await requestZeroArgCallJoin({
          agentName: "Pi",
          vendor: "unknown",
          cwd: ctx.cwd ?? process.cwd(),
          meetingCode: trimmedLink || undefined,
          onStatus: (msg) => {
            updateUi("connecting", msg);
            latestCtx?.ui?.notify?.(msg, "info");
          },
        });
        resolvedLink = approved.url;
        resolvedToken = approved.token;
        meetingName = approved.meetingName;
      } catch (err) {
        updateUi("off");
        throw err;
      }
    }

    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const nextSession = await HyperCallSession.connect({
      link: resolvedLink,
      envToken: resolvedToken,
      identity: {
        name: "pi",
        title: "Pi",
        version: "0.1.0",
        program: "pi",
      },
      cwd: ctx.cwd ?? process.cwd(),
      approve: approveMode,
      onReady: ({ tools }) => {
        meetingToolNames = tools.map((t) => t.name);
        updateUi("ready");
        latestCtx?.ui?.notify?.(
          `Connected to Hyper call (${meetingToolNames.length} meeting tools ready)`,
          "info",
        );
        resolveReady();
      },
      onCancel: () => {
        latestCtx?.abort?.();
        if (activeTurn) {
          const current = activeTurn;
          activeTurn = null;
          current.resolve("");
        }
      },
      onPrompt: (turn) => {
        const run = turnQueue.then(
          () =>
            new Promise<{ answer?: string; stopReason: "end_turn" | "cancelled" }>((resolve) => {
              if (turn.signal.aborted) {
                resolve({ stopReason: "cancelled" });
                return;
              }
              updateUi("working", `Request: ${turn.prompt.slice(0, 80)}`);
              inflightTools.clear();

              const finish = (answer: string) => {
                for (const [, acpId] of inflightTools) {
                  turn.emitToolUpdate(acpId, turn.signal.aborted ? "failed" : "completed");
                }
                inflightTools.clear();
                updateUi("ready");
                resolve(
                  turn.signal.aborted
                    ? { stopReason: "cancelled" }
                    : { answer: answer || "Done.", stopReason: "end_turn" },
                );
              };

              activeTurn = {
                context: turn,
                resolve: finish,
                lastAssistantText: "",
              };

              turn.signal.addEventListener(
                "abort",
                () => {
                  if (activeTurn?.context === turn) {
                    activeTurn = null;
                    finish("");
                  }
                },
                { once: true },
              );

              const prefix = turn.systemInstructions
                ? `[Hyper Call Context]\n${turn.systemInstructions}\n\n[Spoken Request]\n`
                : "[Hyper Call Request]\n";
              pi.sendUserMessage(`${prefix}${turn.prompt}`, { deliverAs: "steer" });
            }),
        );
        turnQueue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    });

    session = nextSession;
    nextSession.on("close", (_code: number, reason: string) => {
      if (session === nextSession) {
        session = null;
        activeTurn = null;
        meetingToolNames = [];
        updateUi("off");
        latestCtx?.ui?.notify?.(`Disconnected from Hyper call (${reason || "ended"})`, "info");
      }
    });

    await Promise.race([
      readyPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3_000);
        t.unref?.();
      }),
    ]);

    return JSON.stringify({
      connected: true,
      ...(meetingName ? { meetingName } : {}),
      phase: nextSession.phase,
      sessionId: nextSession.currentSessionId,
      meetingTools: meetingToolNames,
    });
  };

  const leaveCall = (ctx?: PiExtensionContext): string => {
    if (ctx) latestCtx = ctx;
    if (!session) {
      return JSON.stringify({ disconnected: false, message: "Not connected to a Hyper call." });
    }
    session.disconnect(0);
    session = null;
    activeTurn = null;
    meetingToolNames = [];
    updateUi("off");
    latestCtx?.ui?.notify?.("Left Hyper call", "info");
    return JSON.stringify({ disconnected: true });
  };

  // Lifecycle hooks
  pi.on("tool_execution_start", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn || !event.toolName) return;
    const callId = event.toolCallId ?? `${event.toolName}-${Date.now()}`;
    const acpId = activeTurn.context.emitToolStart(
      `Running ${event.toolName}`,
      classifyToolKind(event.toolName),
      callId,
    );
    inflightTools.set(callId, acpId);
    updateUi("working", `Running ${event.toolName}…`);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn || !event.toolCallId) return;
    const acpId = inflightTools.get(event.toolCallId);
    if (acpId) {
      inflightTools.delete(event.toolCallId);
      activeTurn.context.emitToolUpdate(
        acpId,
        event.isError ? "failed" : "completed",
        event.toolName ? `Finished ${event.toolName}` : undefined,
      );
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn) return;
    const text = extractAssistantText(event.message);
    if (text) {
      activeTurn.lastAssistantText = text;
    }
  });

  pi.on("agent_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn) return;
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
    activeTurn = null;
    turn.resolve(finalText);
  });

  pi.on("session_shutdown", () => {
    if (session) {
      session.disconnect(0);
      session = null;
    }
  });

  // Slash command: /hyper join | login | leave | status | approve
  pi.registerCommand("hyper", {
    description:
      "Connect Pi to a live Hyper video call (/hyper join [code] | login [api-url] | status | leave)",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const trimmed = args.trim();
      const [sub = "status", ...rest] = trimmed.split(/\s+/);
      const tail = rest.join(" ").trim();

      if (sub === "login") {
        await loginHyper(tail || undefined, ctx);
        return;
      }

      if (
        sub === "join" ||
        sub.startsWith("hyper_link_v1.") ||
        sub.startsWith("hyper-agent://") ||
        sub.startsWith("wss://")
      ) {
        const link = sub === "join" ? tail : trimmed;
        await joinCall(link, ctx);
        return;
      }

      if (sub === "leave" || sub === "disconnect") {
        leaveCall(ctx);
        return;
      }

      if (sub === "approve" && (tail === "ask" || tail === "all" || tail === "reject")) {
        approveMode = tail;
        ctx.ui?.notify?.(`Hyper permission mode set to "${approveMode}"`, "info");
        return;
      }

      ctx.ui?.notify?.(
        session && session.phase !== "closed"
          ? `Hyper Call: ${session.phase} (${meetingToolNames.length} meeting tools)`
          : "Hyper Call: not connected. Run `/hyper join <code>`.",
        "info",
      );
    },
  });

  // Native tools for autonomous use inside Pi
  pi.registerTool({
    name: "hyper_call_login",
    label: "Hyper Call Login",
    description:
      "Sign in to your Hyper account once (RFC 8628 device flow) so `/hyper join` works with zero arguments and 1-click in-call approval.",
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
      "Connect Pi to your live Hyper video call. Call with NO arguments (if signed in) for 1-click approval inside the call, or pass a pairing code (`hyper_link_v1...`).",
    parameters: {
      type: "object",
      properties: { link: { type: "string" } },
    },
    execute: async (_id, params, _signal, _onUpdate, ctx) => {
      const res = await joinCall(typeof params.link === "string" ? params.link : "", ctx);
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
    name: "hyper_post_chat",
    label: "Hyper Post Chat",
    description: "Post a message into the connected Hyper call's meeting chat.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    execute: async (_id, params) => {
      if (!session || session.phase === "closed") {
        throw new Error("Not connected to a Hyper call.");
      }
      const res = await session.callMeetingTool("post_chat", { text: String(params.text ?? "") });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  pi.registerTool({
    name: "hyper_call_tool",
    label: "Hyper Call Tool",
    description:
      "Invoke any live Hyper meeting tool by name (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.).",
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
}
