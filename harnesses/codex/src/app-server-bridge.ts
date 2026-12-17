/**
 * Native bridge connecting Hyper Video Calls (`HyperCallSession` over
 * `hyper-headless-cli`) directly onto OpenAI Codex CLI's built-in JSON-RPC
 * `codex app-server` subprocess.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  type AcpToolKind,
  type ApproveMode,
  HyperCallSession,
  type HyperLiteMcpClient,
  type JsonRpcMessage,
  type PromptTurnContext,
} from "@hypervideo/agent-bridge";

export interface CodexAppServerBridgeOptions {
  /** Optional meeting short code when participating in multiple active calls. */
  readonly meetingCode?: string;
  /** Optional specific meeting session ID. */
  readonly sessionId?: string;
  readonly apiUrl?: string;
  readonly cwd?: string;
  readonly approve?: ApproveMode;
  /** Command to spawn Codex app-server (defaults to `["codex", "app-server"]`). */
  readonly command?: readonly string[];
  /** Override `hyper-headless-cli` binary path. */
  readonly cliBin?: string;
  /** Full custom command argv for `hyper-headless-cli` (used in tests). */
  readonly cliCommand?: readonly string[];
  /** Optional custom canonical MCP client (used in tests). */
  readonly mcpClient?: HyperLiteMcpClient | null;
  /** Optional model override passed to `thread/start`. */
  readonly model?: string;
  readonly log?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

function mapApproveToCodexPolicy(approve: ApproveMode): string {
  switch (approve) {
    case "all":
      return "never";
    case "reject":
      return "untrusted";
    default:
      return "on-request";
  }
}

function classifyCodexItemKind(itemType: string): AcpToolKind {
  const lower = itemType.toLowerCase();
  if (lower.includes("command") || lower.includes("exec")) return "execute";
  if (lower.includes("file") || lower.includes("patch") || lower.includes("edit")) return "edit";
  if (lower.includes("search") || lower.includes("web")) return "search";
  if (lower.includes("reason") || lower.includes("think")) return "think";
  return "other";
}

function describeCodexItem(item: Record<string, unknown>): string {
  const type = String(item.type ?? "action");
  if (typeof item.command === "string" && item.command.trim()) {
    return `Running: ${item.command.slice(0, 80)}`;
  }
  if (typeof item.path === "string" && item.path.trim()) {
    return `Editing ${item.path}`;
  }
  if (typeof item.name === "string" && item.name.trim()) {
    return `Calling ${item.name}`;
  }
  return `Codex ${type}`;
}

export interface RunningCodexBridge {
  readonly session: HyperCallSession;
  readonly done: Promise<number>;
  readonly close: () => void;
}

export async function connectCodexAppServer(
  options: CodexAppServerBridgeOptions = {},
): Promise<RunningCodexBridge> {
  const cwd = options.cwd ?? process.cwd();
  const approve = options.approve ?? "ask";
  const log = options.log ?? ((line) => process.stderr.write(`[hyper-codex] ${line}\n`));
  const command = options.command ?? ["codex", "app-server"];
  const [prog, ...progArgs] = command;
  if (!prog) {
    throw new Error("Codex app-server command cannot be empty");
  }

  const child: ChildProcess = spawn(prog, progArgs, {
    cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  }

  let nextRpcId = 1;
  const pendingRpc = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();

  let threadId: string | null = null;
  let activeTurnId: string | null = null;
  let activeHyperTurn: {
    readonly context: PromptTurnContext;
    readonly resolve: (res: { answer?: string; stopReason: "end_turn" | "cancelled" }) => void;
    readonly reject: (err: Error) => void;
    readonly items: Map<string, string>;
    textBuffer: string;
  } | null = null;

  const sendToCodex = (msg: Record<string, unknown>) => {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
  };

  const rpc = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
      sendToCodex({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handleNotification = (msg: JsonRpcMessage) => {
    const method = msg.method;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    if (method === "item/started" && activeHyperTurn) {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemId = String(item.id ?? `item-${Date.now()}`);
      const itemType = String(item.type ?? "other");
      if (itemType === "agentMessage" || itemType === "userMessage") return;
      const acpId = activeHyperTurn.context.emitToolStart(
        describeCodexItem(item),
        classifyCodexItemKind(itemType),
        itemId,
      );
      activeHyperTurn.items.set(itemId, acpId);
      return;
    }

    if (method === "item/completed" && activeHyperTurn) {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemId = String(item.id ?? "");
      const itemType = String(item.type ?? "");
      if (itemType === "agentMessage") {
        const text =
          typeof item.text === "string"
            ? item.text
            : Array.isArray(item.content)
              ? (item.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("")
              : "";
        if (text && !activeHyperTurn.textBuffer) {
          activeHyperTurn.textBuffer = text;
        }
        return;
      }
      const acpId = activeHyperTurn.items.get(itemId);
      if (acpId) {
        activeHyperTurn.items.delete(itemId);
        const failed = item.status === "failed" || Boolean(item.error);
        activeHyperTurn.context.emitToolUpdate(acpId, failed ? "failed" : "completed");
      }
      return;
    }

    if (method === "item/agentMessage/delta" && activeHyperTurn) {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        activeHyperTurn.textBuffer += delta;
      }
      return;
    }

    if (method === "turn/completed" && activeHyperTurn) {
      const turn = activeHyperTurn;
      activeHyperTurn = null;
      activeTurnId = null;
      for (const [, acpId] of turn.items) {
        turn.context.emitToolUpdate(acpId, "completed");
      }
      turn.items.clear();
      const status = String(
        (params.turn as { status?: string } | undefined)?.status ?? params.status ?? "completed",
      );
      if (status === "interrupted" || status === "cancelled" || turn.context.signal.aborted) {
        turn.resolve({ stopReason: "cancelled" });
      } else {
        turn.resolve({
          answer: turn.textBuffer || "Done.",
          stopReason: "end_turn",
        });
      }
    }
  };

  const handleServerRequest = (msg: JsonRpcMessage) => {
    if (msg.id === undefined) return;
    const decision = approve === "all" ? "accept" : "decline";
    sendToCodex({ jsonrpc: "2.0", id: msg.id, result: { decision } });
  };

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && !msg.method) {
      const entry = pendingRpc.get(msg.id);
      if (!entry) return;
      pendingRpc.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`Codex app-server error (${msg.error.code}): ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method && msg.id !== undefined) {
      handleServerRequest(msg);
      return;
    }

    if (msg.method) {
      handleNotification(msg);
    }
  });

  await rpc("initialize", {
    clientInfo: { name: "hyper-codex-plugin", version: "0.2.0" },
  });
  sendToCodex({ jsonrpc: "2.0", method: "initialized", params: {} });

  let closed = false;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const cleanup = (code: number) => {
    if (closed) return;
    closed = true;
    for (const [, p] of pendingRpc) {
      p.reject(new Error("Codex bridge closed"));
    }
    pendingRpc.clear();
    if (activeHyperTurn) {
      activeHyperTurn.resolve({ stopReason: "cancelled" });
      activeHyperTurn = null;
    }
    if (!child.killed && child.exitCode === null) {
      child.kill("SIGTERM");
    }
    resolveDone(code);
  };

  const session = await HyperCallSession.connect({
    identity: {
      name: "codex",
      title: "Codex",
      version: "0.2.0",
      program: "codex",
    },
    meetingCode: options.meetingCode,
    sessionId: options.sessionId,
    apiUrl: options.apiUrl,
    cliBin: options.cliBin,
    cliCommand: options.cliCommand,
    mcpClient: options.mcpClient,
    cwd,
    onReady: async () => {
      try {
        const res = (await rpc("thread/start", {
          cwd,
          approvalPolicy: mapApproveToCodexPolicy(approve),
          model: options.model,
        })) as { thread?: { id?: string }; threadId?: string };
        threadId = res?.thread?.id ?? res?.threadId ?? null;
      } catch (err) {
        log(`Failed to start Codex thread: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    onPrompt: async (turn) => {
      if (!threadId) {
        const res = (await rpc("thread/start", {
          cwd,
          approvalPolicy: mapApproveToCodexPolicy(approve),
          model: options.model,
          developerInstructions: turn.systemInstructions,
        })) as { thread?: { id?: string }; threadId?: string };
        threadId = res?.thread?.id ?? res?.threadId ?? "default";
      }

      return await new Promise<{ answer?: string; stopReason: "end_turn" | "cancelled" }>(
        (resolve, reject) => {
          activeHyperTurn = {
            context: turn,
            resolve,
            reject,
            items: new Map(),
            textBuffer: "",
          };

          turn.signal.addEventListener(
            "abort",
            () => {
              if (threadId && activeTurnId) {
                void rpc("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
              }
            },
            { once: true },
          );

          void rpc("turn/start", {
            threadId,
            input: [{ type: "text", text: turn.prompt }],
          })
            .then((res) => {
              const r = res as { turn?: { id?: string }; turnId?: string } | undefined;
              activeTurnId = r?.turn?.id ?? r?.turnId ?? null;
            })
            .catch((err: unknown) => {
              if (activeHyperTurn?.context === turn) {
                activeHyperTurn = null;
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            });
        },
      );
    },
  });

  session.on("close", () => cleanup(0));
  child.on("exit", (code) => {
    session.disconnect();
    cleanup(code ?? 0);
  });
  child.on("error", (err) => {
    log(`codex app-server error: ${err.message}`);
    session.disconnect();
    cleanup(1);
  });

  return {
    session,
    done,
    close: () => {
      session.disconnect();
      cleanup(0);
    },
  };
}
