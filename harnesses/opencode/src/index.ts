/**
 * Native OpenCode plugin for Hyper Video Calls (`@hypervideo/opencode-plugin`).
 *
 * Install via `opencode.json`:
 *   { "plugin": ["@hypervideo/opencode-plugin"] }
 *
 * Usage inside OpenCode:
 *   /hyper login
 *   /hyper join [meeting-code]
 *   /hyper status
 *   /hyper leave
 *
 * Drives local `hyper-headless-cli join --stdio-bridge` + `hyper-lite`'s
 * canonical `/mcp` server via `HyperCallSession`:
 *  - Serializes incoming spoken tasks safely into `client.session.prompt(...)`
 *  - Streams live `tool.execute.before` / `tool.execute.after` progress to the
 *    Hyper agent tile task list
 *  - Exposes `hyper_call_login`, `hyper_call_join`, `hyper_call_leave`,
 *    `hyper_call_status`, `hyper_call_say`, `hyper_post_chat`, and
 *    `hyper_call_tool` (canonical Hyper MCP) as native OpenCode tools
 */

import {
  type AcpToolKind,
  HyperCallSession,
  type HyperLiteMcpClient,
  pollDeviceLogin,
  type PromptTurnContext,
  startDeviceLogin,
} from "@hypervideo/agent-bridge";

/** Structural subset of `@opencode-ai/plugin`'s `PluginInput` so no runtime dep is required. */
export interface OpenCodeSessionClient {
  create?: (input?: { readonly body?: { readonly title?: string } }) => Promise<{
    readonly data?: { readonly id?: string };
    readonly id?: string;
  }>;
  prompt: (input: {
    readonly path: { readonly id: string };
    readonly body: {
      readonly system?: string;
      readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
    };
  }) => Promise<{
    readonly data?: {
      readonly parts?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
      readonly info?: { readonly error?: { readonly message?: string } };
    };
    readonly parts?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  }>;
  abort?: (input: { readonly path: { readonly id: string } }) => Promise<unknown>;
}

export interface OpenCodePluginInput {
  readonly directory?: string;
  readonly worktree?: string;
  readonly client: {
    readonly session: OpenCodeSessionClient;
    readonly tui?: {
      readonly showToast?: (input: {
        readonly body: {
          readonly title?: string;
          readonly message: string;
          readonly variant?: "info" | "success" | "warning" | "error";
        };
      }) => Promise<unknown>;
    };
  };
}

export interface OpenCodeToolDefinition {
  readonly description: string;
  readonly args?: Record<string, unknown>;
  readonly execute: (
    args: Record<string, unknown>,
    context: { readonly sessionID?: string },
  ) => Promise<string>;
}

export interface OpenCodeHooks {
  readonly config?: (config: Record<string, unknown>) => Promise<void> | void;
  readonly event?: (input: {
    readonly event: { readonly type: string; readonly properties?: Record<string, unknown> };
  }) => Promise<void> | void;
  readonly "command.execute.before"?: (
    input: { readonly command: string; readonly sessionID?: string; readonly arguments?: string },
    output: { readonly parts: Array<{ readonly type: string; readonly text?: string }> },
  ) => Promise<void> | void;
  readonly "tool.execute.before"?: (
    input: { readonly tool: string; readonly sessionID?: string; readonly callID?: string },
    output: { readonly args?: Record<string, unknown> },
  ) => Promise<void> | void;
  readonly "tool.execute.after"?: (
    input: { readonly tool: string; readonly sessionID?: string; readonly callID?: string },
    output: {
      readonly title?: string;
      readonly output?: string;
      readonly metadata?: Record<string, unknown>;
    },
  ) => Promise<void> | void;
  readonly tool?: Record<string, OpenCodeToolDefinition>;
}

function classifyToolKind(toolName: string): AcpToolKind {
  const lower = toolName.toLowerCase();
  if (lower.includes("read") || lower.includes("view") || lower.includes("cat")) return "read";
  if (lower.includes("edit") || lower.includes("write") || lower.includes("patch")) return "edit";
  if (lower.includes("delete") || lower.includes("rm")) return "delete";
  if (
    lower.includes("grep") ||
    lower.includes("glob") ||
    lower.includes("search") ||
    lower.includes("find")
  ) {
    return "search";
  }
  if (
    lower.includes("bash") ||
    lower.includes("shell") ||
    lower.includes("exec") ||
    lower.includes("run")
  ) {
    return "execute";
  }
  if (lower.includes("fetch") || lower.includes("web") || lower.includes("http")) return "fetch";
  return "other";
}

function extractResponseText(
  response: Awaited<ReturnType<OpenCodeSessionClient["prompt"]>>,
): string {
  const parts = response?.data?.parts ?? response?.parts ?? [];
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      texts.push(part.text);
    }
  }
  return texts.join("\n").trim();
}

export interface HyperOpenCodePluginOptions {
  readonly title?: string;
  readonly cliBin?: string;
  readonly cliCommand?: readonly string[];
  readonly mcpClient?: HyperLiteMcpClient | null;
}

export function createHyperOpenCodePlugin(pluginOptions: HyperOpenCodePluginOptions = {}) {
  return async function hyperOpenCodePlugin(ctx: OpenCodePluginInput): Promise<OpenCodeHooks> {
    let session: HyperCallSession | null = null;
    let activeOpenCodeSessionId: string | null = null;
    let activeTurn: PromptTurnContext | null = null;
    const inflightTools = new Map<string, string>();
    let turnQueue: Promise<void> = Promise.resolve();
    const cwd = ctx.worktree ?? ctx.directory ?? process.cwd();

    const notify = async (
      message: string,
      variant: "info" | "success" | "warning" | "error" = "info",
    ) => {
      try {
        await ctx.client.tui?.showToast?.({
          body: { title: "Hyper Call", message, variant },
        });
      } catch {
        // Toast is best-effort (headless OpenCode runs have no TUI).
      }
    };

    const ensureOpenCodeSessionId = async (): Promise<string> => {
      if (activeOpenCodeSessionId) return activeOpenCodeSessionId;
      if (ctx.client.session.create) {
        const created = await ctx.client.session.create({
          body: { title: "Hyper Video Call" },
        });
        const id = created?.data?.id ?? created?.id;
        if (id) {
          activeOpenCodeSessionId = id;
          return id;
        }
      }
      throw new Error(
        "No active OpenCode session ID yet. Send a message or run `/hyper join` inside a session.",
      );
    };

    const loginHyper = async (apiUrl?: string): Promise<string> => {
      const start = await startDeviceLogin({ apiUrl });
      void notify(
        `Open ${start.verificationUriComplete} and approve code ${start.userCode}`,
        "info",
      );
      void pollDeviceLogin(start)
        .then((stored) => {
          void notify(`Signed in to ${stored.apiUrl} — run /hyper join anytime`, "success");
        })
        .catch((err) => {
          void notify(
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

    const joinCall = async (
      meetingArg: string,
      opts: {
        readonly sessionID?: string;
        readonly apiUrl?: string;
        readonly meetingCode?: string;
      } = {},
    ): Promise<string> => {
      if (opts.sessionID) {
        activeOpenCodeSessionId = opts.sessionID;
      }
      if (session) {
        session.disconnect();
        session = null;
      }

      const meetingCode = opts.meetingCode ?? (meetingArg.trim() || undefined);

      const nextSession = await HyperCallSession.connect({
        identity: {
          name: "opencode",
          title: pluginOptions.title ?? "OpenCode",
          version: "0.2.0",
          program: "opencode",
        },
        meetingCode,
        apiUrl: opts.apiUrl,
        cliBin: pluginOptions.cliBin,
        cliCommand: pluginOptions.cliCommand,
        mcpClient: pluginOptions.mcpClient,
        cwd,
        onReady: (info) => {
          const modeNote = info.wakeWordAvailable ? "wake word ready" : "manual listen mode";
          void notify(
            `Connected to ${info.meetingName || info.meetingCode} (${modeNote}, ${info.tools.length} MCP tools)`,
            "success",
          );
        },
        onPrompt: (turn) => {
          const run = turnQueue.then(async () => {
            if (turn.signal.aborted) {
              return { stopReason: "cancelled" as const };
            }
            activeTurn = turn;
            inflightTools.clear();
            try {
              const targetSessionId = await ensureOpenCodeSessionId();
              const response = await ctx.client.session.prompt({
                path: { id: targetSessionId },
                body: {
                  system: turn.systemInstructions,
                  parts: [{ type: "text", text: turn.prompt }],
                },
              });
              if (turn.signal.aborted) {
                return { stopReason: "cancelled" as const };
              }
              const errMsg = response?.data?.info?.error?.message;
              if (errMsg) {
                throw new Error(errMsg);
              }
              const answer = extractResponseText(response);
              return { answer: answer || "Done.", stopReason: "end_turn" as const };
            } finally {
              for (const [, acpToolId] of inflightTools) {
                turn.emitToolUpdate(acpToolId, turn.signal.aborted ? "failed" : "completed");
              }
              inflightTools.clear();
              if (activeTurn === turn) {
                activeTurn = null;
              }
            }
          });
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
          void notify(`Disconnected from Hyper call (${reason || "session ended"})`, "info");
        }
      });

      const info = nextSession.readyInfo;
      return JSON.stringify({
        connected: true,
        phase: nextSession.phase,
        sessionId: info?.sessionId ?? null,
        meetingCode: info?.meetingCode ?? null,
        meetingName: info?.meetingName ?? null,
        voiceEnabled: info?.voiceEnabled ?? false,
        wakeWordAvailable: info?.wakeWordAvailable ?? false,
        openCodeSessionId: activeOpenCodeSessionId,
        meetingTools: (info?.tools ?? []).map((t) => t.name),
      });
    };

    const leaveCall = async (): Promise<string> => {
      if (!session) {
        return JSON.stringify({
          disconnected: false,
          message: "Not currently connected to a Hyper call.",
        });
      }
      session.disconnect();
      session = null;
      activeTurn = null;
      await notify("Left Hyper call", "info");
      return JSON.stringify({ disconnected: true });
    };

    const getStatus = (): string =>
      JSON.stringify({
        connected: session !== null && session.phase !== "closed",
        phase: session?.phase ?? "closed",
        tileState: session?.tileState ?? "idle",
        wakeWordAvailable: session?.wakeWordAvailable ?? false,
        sessionId: session?.currentSessionId ?? null,
        openCodeSessionId: activeOpenCodeSessionId,
      });

    return {
      config(config) {
        const commands = (config.command ?? {}) as Record<string, unknown>;
        if (!commands.hyper) {
          commands.hyper = {
            description:
              "Connect or disconnect this OpenCode session from a live Hyper video call (/hyper join [meeting-code] | login [api-url] | status | leave)",
            template: "Handle the Hyper call command: $ARGUMENTS",
          };
          config.command = commands;
        }
      },

      event({ event }) {
        const props = event.properties ?? {};
        const info = props.info as { id?: string } | undefined;
        const sid =
          typeof props.sessionID === "string"
            ? props.sessionID
            : typeof info?.id === "string"
              ? info.id
              : undefined;
        if (sid && (event.type === "session.created" || event.type === "session.updated")) {
          activeOpenCodeSessionId = sid;
        }
        if (event.type === "server.instance.disposed" && session) {
          session.disconnect();
          session = null;
        }
      },

      async "command.execute.before"(input, output) {
        if (input.sessionID) {
          activeOpenCodeSessionId = input.sessionID;
        }
        if (input.command !== "hyper") return;

        const rawArgs = (input.arguments ?? "").trim();
        const [sub = "status", ...rest] = rawArgs.split(/\s+/);
        const tail = rest.join(" ").trim();

        if (sub === "login") {
          const result = await loginHyper(tail || undefined);
          output.parts.splice(0, output.parts.length, {
            type: "text",
            text: `Hyper sign-in started. Present this verification URL and code clearly for the user without calling tools: ${result}`,
          });
          return;
        }

        if (sub === "join") {
          const result = await joinCall(tail, { sessionID: input.sessionID });
          output.parts.splice(0, output.parts.length, {
            type: "text",
            text: `Hyper call connected. Summarize this status concisely for the user without calling tools: ${result}`,
          });
          return;
        }

        if (sub === "leave" || sub === "disconnect") {
          const result = await leaveCall();
          output.parts.splice(0, output.parts.length, {
            type: "text",
            text: `Hyper call disconnected. Confirm concisely: ${result}`,
          });
          return;
        }

        const status = getStatus();
        output.parts.splice(0, output.parts.length, {
          type: "text",
          text: `Current Hyper call status: ${status}. Report this concisely to the user.`,
        });
      },

      "tool.execute.before"(input) {
        if (!activeTurn) return;
        const callKey = input.callID ?? `${input.tool}-${Date.now()}`;
        const acpToolId = activeTurn.emitToolStart(
          `Running ${input.tool}`,
          classifyToolKind(input.tool),
          callKey,
        );
        inflightTools.set(callKey, acpToolId);
      },

      "tool.execute.after"(input, output) {
        if (!activeTurn || !input.callID) return;
        const acpToolId = inflightTools.get(input.callID);
        if (acpToolId) {
          inflightTools.delete(input.callID);
          activeTurn.emitToolUpdate(
            acpToolId,
            "completed",
            output.title || `Finished ${input.tool}`,
          );
        }
      },

      tool: {
        hyper_call_login: {
          description:
            "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json) so `/hyper join` works with zero arguments.",
          args: {
            api_url: {
              type: "string",
              description: "Optional Hyper API origin (defaults to https://api.prod.hyper.video).",
            },
          },
          execute: async (args) => {
            const apiUrl = typeof args.api_url === "string" ? args.api_url : undefined;
            return await loginHyper(apiUrl);
          },
        },
        hyper_call_join: {
          description:
            "Join your live Hyper video call via `hyper-headless-cli` as an attested Agent tile. Call with NO arguments to auto-join your active call, or pass `meeting_code`.",
          args: {
            meeting_code: {
              type: "string",
              description: "Optional meeting short code when in multiple calls.",
            },
          },
          execute: async (args, context) => {
            const meetingCode =
              typeof args.meeting_code === "string"
                ? args.meeting_code
                : typeof args.link === "string"
                  ? args.link
                  : "";
            return await joinCall(meetingCode, { sessionID: context.sessionID });
          },
        },
        hyper_call_leave: {
          description: "Leave the currently connected Hyper video call.",
          execute: async () => await leaveCall(),
        },
        hyper_call_status: {
          description: "Check whether this OpenCode session is connected to a Hyper video call.",
          execute: async () => getStatus(),
        },
        hyper_call_say: {
          description: "Speak or queue a short announcement into the live Hyper video call.",
          args: {
            text: { type: "string", description: "Short spoken announcement." },
          },
          execute: async (args) => {
            if (!session || session.phase === "closed") {
              throw new Error("Not connected to a Hyper call. Run `/hyper join` first.");
            }
            session.say(String(args.text ?? ""));
            return JSON.stringify({ ok: true });
          },
        },
        hyper_post_chat: {
          description: "Post a message into the live Hyper video call chat via canonical Hyper MCP.",
          args: {
            text: { type: "string", description: "Message text to post to the call chat." },
          },
          execute: async (args) => {
            if (!session || session.phase === "closed") {
              throw new Error("Not connected to a Hyper call. Run `/hyper join` first.");
            }
            const res = await session.callMeetingTool("post_chat", {
              text: String(args.text ?? ""),
            });
            return JSON.stringify(res);
          },
        },
        hyper_call_tool: {
          description:
            "Call any canonical Hyper MCP tool by name (meeting chat, open canvas, docs, meeting context).",
          args: {
            name: { type: "string", description: "Canonical Hyper MCP tool name." },
            arguments: { type: "object", description: "JSON arguments for the tool." },
          },
          execute: async (args) => {
            if (!session || session.phase === "closed") {
              throw new Error("Not connected to a Hyper call. Run `/hyper join` first.");
            }
            const name = typeof args.name === "string" ? args.name : "";
            const toolArgs =
              args.arguments && typeof args.arguments === "object"
                ? (args.arguments as Record<string, unknown>)
                : {};
            const res = await session.callMeetingTool(name, toolArgs);
            return JSON.stringify(res);
          },
        },
      },
    };
  };
}

export const HyperOpenCodePlugin = createHyperOpenCodePlugin();
export default HyperOpenCodePlugin;
