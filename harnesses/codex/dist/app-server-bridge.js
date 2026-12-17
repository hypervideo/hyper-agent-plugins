/**
 * Native bridge connecting Hyper Video Calls (`HyperCallSession` over
 * `hyper-headless-cli`) directly onto OpenAI Codex CLI's built-in JSON-RPC
 * `codex app-server` subprocess.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { HyperCallSession, } from "@hypervideo/agent-bridge";
function mapApproveToCodexPolicy(approve) {
    switch (approve) {
        case "all":
            return "never";
        case "reject":
            return "untrusted";
        default:
            return "on-request";
    }
}
function classifyCodexItemKind(itemType) {
    const lower = itemType.toLowerCase();
    if (lower.includes("command") || lower.includes("exec"))
        return "execute";
    if (lower.includes("file") || lower.includes("patch") || lower.includes("edit"))
        return "edit";
    if (lower.includes("search") || lower.includes("web"))
        return "search";
    if (lower.includes("reason") || lower.includes("think"))
        return "think";
    return "other";
}
function describeCodexItem(item) {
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
export async function connectCodexAppServer(options = {}) {
    const cwd = options.cwd ?? process.cwd();
    const approve = options.approve ?? "ask";
    const log = options.log ?? ((line) => process.stderr.write(`[hyper-codex] ${line}\n`));
    const command = options.command ?? ["codex", "app-server"];
    const [prog, ...progArgs] = command;
    if (!prog) {
        throw new Error("Codex app-server command cannot be empty");
    }
    const child = spawn(prog, progArgs, {
        cwd,
        env: options.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.stderr) {
        child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    }
    let nextRpcId = 1;
    const pendingRpc = new Map();
    let threadId = null;
    let activeTurnId = null;
    let activeHyperTurn = null;
    const sendToCodex = (msg) => {
        if (child.stdin && !child.stdin.destroyed) {
            child.stdin.write(`${JSON.stringify(msg)}\n`);
        }
    };
    const rpc = (method, params = {}) => {
        const id = nextRpcId++;
        return new Promise((resolve, reject) => {
            pendingRpc.set(id, { resolve, reject });
            sendToCodex({ jsonrpc: "2.0", id, method, params });
        });
    };
    const handleNotification = (msg) => {
        const method = msg.method;
        const params = (msg.params ?? {});
        if (method === "item/started" && activeHyperTurn) {
            const item = (params.item ?? {});
            const itemId = String(item.id ?? `item-${Date.now()}`);
            const itemType = String(item.type ?? "other");
            if (itemType === "agentMessage" || itemType === "userMessage")
                return;
            const acpId = activeHyperTurn.context.emitToolStart(describeCodexItem(item), classifyCodexItemKind(itemType), itemId);
            activeHyperTurn.items.set(itemId, acpId);
            return;
        }
        if (method === "item/completed" && activeHyperTurn) {
            const item = (params.item ?? {});
            const itemId = String(item.id ?? "");
            const itemType = String(item.type ?? "");
            if (itemType === "agentMessage") {
                const text = typeof item.text === "string"
                    ? item.text
                    : Array.isArray(item.content)
                        ? item.content.map((c) => c.text ?? "").join("")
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
            const status = String(params.turn?.status ?? params.status ?? "completed");
            if (status === "interrupted" || status === "cancelled" || turn.context.signal.aborted) {
                turn.resolve({ stopReason: "cancelled" });
            }
            else {
                turn.resolve({
                    answer: turn.textBuffer || "Done.",
                    stopReason: "end_turn",
                });
            }
        }
    };
    const handleServerRequest = (msg) => {
        if (msg.id === undefined)
            return;
        const decision = approve === "all" ? "accept" : "decline";
        sendToCodex({ jsonrpc: "2.0", id: msg.id, result: { decision } });
    };
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        }
        catch {
            return;
        }
        if (typeof msg.id === "number" && !msg.method) {
            const entry = pendingRpc.get(msg.id);
            if (!entry)
                return;
            pendingRpc.delete(msg.id);
            if (msg.error) {
                entry.reject(new Error(`Codex app-server error (${msg.error.code}): ${msg.error.message}`));
            }
            else {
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
    let resolveDone;
    const done = new Promise((resolve) => {
        resolveDone = resolve;
    });
    const cleanup = (code) => {
        if (closed)
            return;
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
                }));
                threadId = res?.thread?.id ?? res?.threadId ?? null;
            }
            catch (err) {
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
                }));
                threadId = res?.thread?.id ?? res?.threadId ?? "default";
            }
            return await new Promise((resolve, reject) => {
                activeHyperTurn = {
                    context: turn,
                    resolve,
                    reject,
                    items: new Map(),
                    textBuffer: "",
                };
                turn.signal.addEventListener("abort", () => {
                    if (threadId && activeTurnId) {
                        void rpc("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => { });
                    }
                }, { once: true });
                void rpc("turn/start", {
                    threadId,
                    input: [{ type: "text", text: turn.prompt }],
                })
                    .then((res) => {
                    const r = res;
                    activeTurnId = r?.turn?.id ?? r?.turnId ?? null;
                })
                    .catch((err) => {
                    if (activeHyperTurn?.context === turn) {
                        activeHyperTurn = null;
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                });
            });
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
//# sourceMappingURL=app-server-bridge.js.map