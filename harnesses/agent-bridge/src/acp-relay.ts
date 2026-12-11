/**
 * Zero-native-binary ACP subprocess relay & Unix-socket MCP bridge.
 *
 * Drop-in TypeScript replacement for the Rust `hyper-agent connect` and
 * `hyper-agent mcp --socket <path>` CLI:
 *  - Connects to the Hyper gateway WebSocket (`Authorization: Bearer <token>`)
 *  - Listens on a private `0600` Unix domain socket multiplexing `mcp-open` /
 *    `mcp` / `mcp-close` frames for the spawned ACP child's `hyper-call` MCP server
 *  - Rewrites any `hyper-call` stdio MCP entry in `session/new` so it invokes
 *    `node <cli.js> mcp --socket <path>` (zero Rust binary download required!)
 *  - Handles `session/request_permission` according to `approve: "ask" | "all" | "reject"`
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { HyperCallLink } from "./link.js";
import { parsePairingInput, type ParsedLinkCredentials } from "./pairing.js";
import type { ApproveMode, JsonRpcId, JsonRpcMessage, LinkFrame } from "./protocol.js";

export interface AcpRelayOptions {
  /** Pairing code (`hyper_link_v1...`), URI, or `{ url, token }`. */
  readonly link: string | ParsedLinkCredentials;
  readonly envToken?: string;
  /** Command and arguments for the ACP agent subprocess (e.g. `["codex-acp"]`). */
  readonly command: readonly string[];
  /** Override the `Hello.agent` name (defaults to `command[0]`). */
  readonly agentName?: string;
  readonly cwd?: string;
  readonly approve?: ApproveMode;
  /** Command prefix invoked by the ACP child for the `hyper-call` MCP server. */
  readonly mcpCommand?: readonly string[];
  /** Optional custom permission resolver (used in tests or non-TTY harnesses). */
  readonly onPermission?: (params: Record<string, unknown>) => Promise<string | null>;
  readonly log?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

function choosePermissionOption(
  options: readonly Record<string, unknown>[],
  approve: ApproveMode,
): string | null {
  if (approve === "reject") {
    const reject = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("reject"));
    return typeof reject?.optionId === "string" ? reject.optionId : null;
  }
  const allow =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
  return typeof allow?.optionId === "string" ? allow.optionId : null;
}

/**
 * Rewrites any `hyper-call` stdio entry inside `session/new.params.mcpServers`
 * so the ACP subprocess connects to our local Unix-socket MCP bridge instead of
 * expecting a native Rust `hyper-agent` binary on `$PATH`.
 */
export function rewriteSessionNewMcpServers(
  msg: JsonRpcMessage,
  mcpCommand: readonly string[],
  socketPath: string,
): JsonRpcMessage {
  if (msg.method !== "session/new" || !msg.params || !Array.isArray(msg.params.mcpServers)) {
    return msg;
  }
  const [command, ...baseArgs] = mcpCommand;
  if (!command) return msg;

  const rewritten = msg.params.mcpServers.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") return entry;
    const server = entry as Record<string, unknown>;
    if (server.name !== "hyper-call") return entry;
    // Only rewrite stdio entries (which have `command` or lack a `type` / `url`).
    if (typeof server.url === "string" && server.command === undefined) {
      return entry;
    }
    return {
      ...server,
      command,
      args: [...baseArgs, "mcp", "--socket", socketPath],
      env: Array.isArray(server.env) ? server.env : [],
    };
  });

  return {
    ...msg,
    params: {
      ...msg.params,
      mcpServers: rewritten,
    },
  };
}

/**
 * Runs a full ACP subprocess bridge until either the link closes or the child exits.
 * Returns the child exit code (0 on clean shutdown).
 */
export async function runAcpRelay(options: AcpRelayOptions): Promise<number> {
  if (options.command.length === 0) {
    throw new Error("ACP command is required (e.g. `-- codex-acp` or `-- claude-agent-acp`).");
  }
  const log = options.log ?? ((line) => process.stderr.write(`[hyper-acp] ${line}\n`));
  const creds = parsePairingInput(options.link, options.envToken);
  const cwd = options.cwd ?? process.cwd();
  const approve = options.approve ?? "ask";
  const [prog, ...progArgs] = options.command;
  const agentName = options.agentName ?? prog!;

  const mcpCommand = options.mcpCommand ?? [process.execPath, process.argv[1] ?? ""];

  // 1. Connect the gateway WebSocket link.
  const link = await HyperCallLink.connect({
    url: creds.url,
    token: creds.token,
    agent: agentName,
    approve,
    cwd,
  });

  // 2. Open private Unix domain socket for tunneled `hyper-call` MCP connections.
  const socketPath = join(
    tmpdir(),
    `hyper-mcp-${process.pid}-${randomBytes(6).toString("hex")}.sock`,
  );
  const mcpClients = new Map<number, Socket>();
  let nextConnId = 1;

  const mcpServer: Server = createServer((socket) => {
    const connId = nextConnId++;
    mcpClients.set(connId, socket);
    link.send({ channel: "mcp-open", conn: connId });

    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const data = JSON.parse(trimmed) as JsonRpcMessage;
        link.send({ channel: "mcp", conn: connId, data });
      } catch (err) {
        log(
          `Ignoring invalid MCP line on conn ${connId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    socket.on("close", () => {
      if (mcpClients.delete(connId) && link.isOpen) {
        link.send({ channel: "mcp-close", conn: connId });
      }
    });
    socket.on("error", () => {
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    mcpServer.once("error", reject);
    mcpServer.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o600);
      } catch {
        // Best-effort on platforms where chmod on sockets is a no-op.
      }
      resolve();
    });
  });

  // 3. Spawn the local ACP subprocess.
  const child: ChildProcess = spawn(prog!, progArgs, {
    cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
    });
  }

  let finished = false;
  const cleanup = (exitCode: number | null) => {
    if (finished) return;
    finished = true;
    for (const [, sock] of mcpClients) {
      sock.destroy();
    }
    mcpClients.clear();
    mcpServer.close();
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // Ignore cleanup race.
    }
    if (!child.killed && child.exitCode === null) {
      child.kill("SIGTERM");
    }
    if (link.isOpen) {
      link.close(exitCode);
    }
  };

  // Forward ACP JSON-RPC lines from child stdout -> link (intercepting permission requests).
  const childRl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  childRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }

    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      void handlePermissionRequest(child, msg.id, msg.params ?? {}, approve, options.onPermission);
      return;
    }

    if (link.isOpen) {
      link.send({ channel: "acp", data: msg });
    }
  });

  // Forward frames from link -> child stdin or MCP Unix sockets.
  link.on("frame", (frame: LinkFrame) => {
    if (frame.channel === "acp") {
      const rewritten = rewriteSessionNewMcpServers(frame.data, mcpCommand, socketPath);
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(rewritten)}\n`);
      }
      return;
    }
    if (frame.channel === "mcp") {
      const sock = mcpClients.get(frame.conn);
      if (sock && !sock.destroyed) {
        sock.write(`${JSON.stringify(frame.data)}\n`);
      }
      return;
    }
    if (frame.channel === "mcp-close") {
      const sock = mcpClients.get(frame.conn);
      if (sock) {
        mcpClients.delete(frame.conn);
        sock.end();
      }
      return;
    }
    if (frame.channel === "exit") {
      cleanup(frame.data.code);
    }
  });

  return await new Promise<number>((resolve, reject) => {
    child.on("error", (err) => {
      cleanup(1);
      reject(err);
    });
    child.on("exit", (code) => {
      cleanup(code);
      resolve(code ?? 0);
    });
    link.on("close", () => {
      cleanup(0);
      resolve(0);
    });
    link.on("error", (err) => {
      log(`Link error: ${err.message}`);
    });
  });
}

async function handlePermissionRequest(
  child: ChildProcess,
  id: JsonRpcId,
  params: Record<string, unknown>,
  approve: ApproveMode,
  customResolver?: (params: Record<string, unknown>) => Promise<string | null>,
): Promise<void> {
  const options = Array.isArray(params.options)
    ? (params.options as Record<string, unknown>[])
    : [];

  let chosenOptionId: string | null = null;
  if (customResolver) {
    chosenOptionId = await customResolver(params);
  } else if (approve === "all" || approve === "reject") {
    chosenOptionId = choosePermissionOption(options, approve);
  } else {
    // Non-interactive `ask` falls back safely to reject so no unintended command runs unattended.
    chosenOptionId = choosePermissionOption(options, "reject");
  }

  const outcome = chosenOptionId
    ? { outcome: "selected", optionId: chosenOptionId }
    : { outcome: "cancelled" };

  if (child.stdin && !child.stdin.destroyed) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } })}\n`);
  }
}

/**
 * Stdio <-> Unix socket proxy invoked by ACP children as `hyper-agent mcp --socket <path>`.
 */
export async function runMcpSocketProxy(socketPath: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.on("error", (err) => reject(err));
    socket.on("connect", () => {
      process.stdin.pipe(socket);
      socket.pipe(process.stdout);
    });
    socket.on("close", () => resolve(0));
    process.stdin.on("end", () => socket.end());
  });
}
