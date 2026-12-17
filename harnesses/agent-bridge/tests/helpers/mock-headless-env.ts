import { chmodSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { McpToolCallResult, McpToolDefinition } from "../../src/hyper-mcp-client.js";
import type { BridgeCommand, BridgeEvent } from "../../src/protocol.js";

const FAKE_CLI_SCRIPT = resolve(fileURLToPath(new URL("./fake-headless-cli.mjs", import.meta.url)));

export interface MockMcpTool extends McpToolDefinition {
  readonly handler: (args: Record<string, unknown>) => McpToolCallResult | Promise<McpToolCallResult>;
}

export interface MockHeadlessEnvOptions {
  readonly autoReady?: boolean;
  readonly voiceEnabled?: boolean;
  readonly wakeWordAvailable?: boolean;
  readonly sessionId?: string;
  readonly meetingCode?: string;
  readonly meetingName?: string;
  readonly mcpTools?: readonly MockMcpTool[];
  readonly sseMcp?: boolean;
}

export interface MockHeadlessConnection {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly commands: BridgeCommand[];
  readonly emit: (event: BridgeEvent) => void;
  readonly waitForCommand: (
    pred: (cmd: BridgeCommand) => boolean,
    timeoutMs?: number,
  ) => Promise<BridgeCommand>;
  readonly exit: (code?: number) => void;
}

export class MockHeadlessEnv {
  private readonly options: MockHeadlessEnvOptions;
  private tcpServer: TcpServer | null = null;
  private httpServer: HttpServer | null = null;
  private ctrlPort = 0;
  private httpPort = 0;
  private connections: MockHeadlessConnection[] = [];
  private connWaiters: Array<(c: MockHeadlessConnection) => void> = [];
  private sockets: Socket[] = [];

  constructor(options: MockHeadlessEnvOptions = {}) {
    this.options = options;
  }

  get cliScriptPath(): string {
    return FAKE_CLI_SCRIPT;
  }

  get cliCommand(): readonly string[] {
    return [process.execPath, FAKE_CLI_SCRIPT];
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.httpPort}`;
  }

  get mcpUrl(): string {
    return `${this.apiUrl}/mcp`;
  }

  get env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HYPER_TEST_CTRL_PORT: String(this.ctrlPort),
      HYPER_HEADLESS_CLI_BIN: FAKE_CLI_SCRIPT,
      HYPER_API_URL: this.apiUrl,
      HYPER_ACCESS_TOKEN: "test-access-token",
    };
  }

  async start(): Promise<void> {
    chmodSync(FAKE_CLI_SCRIPT, 0o755);

    this.tcpServer = createTcpServer((socket) => {
      this.sockets.push(socket);
      const commands: BridgeCommand[] = [];
      const cmdWaiters: Array<{
        pred: (cmd: BridgeCommand) => boolean;
        resolve: (cmd: BridgeCommand) => void;
      }> = [];

      const send = (obj: Record<string, unknown>) => {
        if (!socket.destroyed) {
          socket.write(`${JSON.stringify(obj)}\n`);
        }
      };

      const rl = createInterface({ input: socket, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line) as {
          type: string;
          argv?: string[];
          cwd?: string;
          command?: BridgeCommand;
        };
        if (msg.type === "spawned") {
          const conn: MockHeadlessConnection = {
            argv: msg.argv ?? [],
            cwd: msg.cwd ?? "",
            commands,
            emit: (event) => send({ type: "emit", event }),
            waitForCommand: (pred, timeoutMs = 5_000) => {
              const existing = commands.find(pred);
              if (existing) return Promise.resolve(existing);
              return new Promise<BridgeCommand>((resolveP, reject) => {
                const timer = setTimeout(
                  () => reject(new Error("Timed out waiting for BridgeCommand")),
                  timeoutMs,
                );
                cmdWaiters.push({
                  pred,
                  resolve: (c) => {
                    clearTimeout(timer);
                    resolveP(c);
                  },
                });
              });
            },
            exit: (code = 0) => send({ type: "exit", code }),
          };
          this.connections.push(conn);
          if (this.options.autoReady !== false) {
            conn.emit({
              type: "ready",
              session_id: this.options.sessionId ?? "sess_test_1",
              meeting_code: this.options.meetingCode ?? "abc-defg-hij",
              meeting_name: this.options.meetingName ?? "Test Standup",
              participant_id: "p_agent_1",
              owner_user_public_id: "usr_owner_1",
              voice_enabled: this.options.voiceEnabled ?? true,
              wake_word_available: this.options.wakeWordAvailable ?? true,
            });
          }
          const waiter = this.connWaiters.shift();
          waiter?.(conn);
        } else if (msg.type === "command" && msg.command) {
          commands.push(msg.command);
          for (let i = cmdWaiters.length - 1; i >= 0; i--) {
            const w = cmdWaiters[i]!;
            if (w.pred(msg.command)) {
              cmdWaiters.splice(i, 1);
              w.resolve(msg.command);
            }
          }
        }
      });
    });

    await new Promise<void>((r) => this.tcpServer!.listen(0, "127.0.0.1", r));
    this.ctrlPort = (this.tcpServer.address() as AddressInfo).port;

    const tools = this.options.mcpTools ?? [];
    this.httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/agent/sessions/active") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sessions: [
              {
                sessionId: this.options.sessionId ?? "sess_test_1",
                meetingCode: this.options.meetingCode ?? "abc-defg-hij",
                meetingName: this.options.meetingName ?? "Test Standup",
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/mcp") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
        };

        const sendRpc = (payload: Record<string, unknown>) => {
          if (this.options.sseMcp) {
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "mcp-session-id": "mcp-sess-1",
            });
            res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            res.writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": "mcp-sess-1",
            });
            res.end(JSON.stringify(payload));
          }
        };

        if (body.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (body.method === "initialize") {
          sendRpc({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "hyper-lite-mcp", version: "1.0.0" },
            },
          });
          return;
        }
        if (body.method === "tools/list") {
          sendRpc({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: tools.map(({ name, description, inputSchema }) => ({
                name,
                description,
                inputSchema,
              })),
            },
          });
          return;
        }
        if (body.method === "tools/call") {
          const name = String(body.params?.name ?? "");
          const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
          const tool = tools.find((t) => t.name === name);
          if (!tool) {
            sendRpc({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32601, message: `Unknown tool: ${name}` },
            });
            return;
          }
          const result = await tool.handler(args);
          sendRpc({ jsonrpc: "2.0", id: body.id, result });
          return;
        }
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((r) => this.httpServer!.listen(0, "127.0.0.1", r));
    this.httpPort = (this.httpServer.address() as AddressInfo).port;
  }

  waitForConnection(timeoutMs = 5_000): Promise<MockHeadlessConnection> {
    if (this.connections.length > 0) {
      return Promise.resolve(this.connections[this.connections.length - 1]!);
    }
    return new Promise<MockHeadlessConnection>((resolveP, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for fake hyper-headless-cli connection")),
        timeoutMs,
      );
      this.connWaiters.push((conn) => {
        clearTimeout(timer);
        resolveP(conn);
      });
    });
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets = [];
    this.connections = [];
    if (this.tcpServer) {
      await new Promise<void>((r) => this.tcpServer!.close(() => r()));
      this.tcpServer = null;
    }
    if (this.httpServer) {
      await new Promise<void>((r) => this.httpServer!.close(() => r()));
      this.httpServer = null;
    }
  }
}
