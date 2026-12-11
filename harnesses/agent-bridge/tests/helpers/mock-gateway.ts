/**
 * Real RFC-6455 loopback mock of the Hyper gateway worker (`wss://.../link`).
 * Verifies `Authorization: Bearer <token>`, receives `Hello`, drives ACP
 * `initialize` / `session/new` / `session/prompt` / `session/cancel`, and
 * serves a tunneled `hyper-call` MCP server over `mcp-open` / `mcp` / `mcp-close`.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { JsonRpcMessage, LinkFrame } from "../../src/protocol.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface MockGatewayOptions {
  readonly expectedToken: string;
  readonly mcpTools?: readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
    readonly handler: (args: Record<string, unknown>) => {
      readonly content: Array<Record<string, unknown>>;
      readonly isError?: boolean;
    };
  }[];
}

export interface MockGatewayConnection {
  readonly sendFrame: (frame: LinkFrame) => void;
  readonly sendText: (text: string) => void;
  readonly sendFragmentedText: (chunks: readonly string[]) => void;
  readonly waitForFrame: (
    predicate: (frame: LinkFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<LinkFrame>;
  readonly frames: LinkFrame[];
  readonly close: () => void;
}

export class MockGatewayServer {
  private readonly server: Server;
  private readonly options: MockGatewayOptions;
  private readonly connections: MockGatewayConnection[] = [];
  private connectionWaiters: Array<(conn: MockGatewayConnection) => void> = [];
  public url = "";

  constructor(options: MockGatewayOptions) {
    this.options = options;
    this.server = createServer((_req, res) => {
      res.writeHead(426);
      res.end("Upgrade Required");
    });

    this.server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${this.options.expectedToken}`) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      const key = req.headers["sec-websocket-key"];
      if (!key) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      const accept = createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );

      const conn = this.attachSocket(socket);
      this.connections.push(conn);
      const waiter = this.connectionWaiters.shift();
      waiter?.(conn);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.url = `ws://127.0.0.1:${addr.port}/v1/plugins/agent/run-1/link`;
    return this.url;
  }

  waitForConnection(timeoutMs = 5_000): Promise<MockGatewayConnection> {
    if (this.connections.length > 0) {
      return Promise.resolve(this.connections[this.connections.length - 1]!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for WebSocket connection"));
      }, timeoutMs);
      this.connectionWaiters.push((conn) => {
        clearTimeout(timer);
        resolve(conn);
      });
    });
  }

  async stop(): Promise<void> {
    for (const conn of this.connections) {
      conn.close();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private attachSocket(socket: Socket): MockGatewayConnection {
    const frames: LinkFrame[] = [];
    const frameWaiters: Array<{
      predicate: (frame: LinkFrame) => boolean;
      resolve: (frame: LinkFrame) => void;
    }> = [];

    const writeWsFrame = (opcode: number, payload: Buffer, fin = true) => {
      if (socket.destroyed) return;
      const len = payload.length;
      const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
      let header: Buffer;
      if (len < 126) {
        header = Buffer.from([b0, len]);
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = b0;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = b0;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      socket.write(Buffer.concat([header, payload]));
    };

    const sendFrame = (frame: LinkFrame) => {
      writeWsFrame(0x1, Buffer.from(JSON.stringify(frame), "utf8"), true);
    };

    const handleMcp = (connId: number, msg: JsonRpcMessage) => {
      if (msg.method === "initialize" && msg.id !== undefined) {
        sendFrame({
          channel: "mcp",
          conn: connId,
          data: {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "hyper-call", version: "0.2.28" },
            },
          },
        });
        return;
      }
      if (msg.method === "tools/list" && msg.id !== undefined) {
        const tools = (this.options.mcpTools ?? []).map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }));
        sendFrame({
          channel: "mcp",
          conn: connId,
          data: {
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools },
          },
        });
        return;
      }
      if (msg.method === "tools/call" && msg.id !== undefined) {
        const name = typeof msg.params?.name === "string" ? msg.params.name : "";
        const args =
          msg.params?.arguments && typeof msg.params.arguments === "object"
            ? (msg.params.arguments as Record<string, unknown>)
            : {};
        const tool = (this.options.mcpTools ?? []).find((t) => t.name === name);
        if (!tool) {
          sendFrame({
            channel: "mcp",
            conn: connId,
            data: {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Unknown mock tool: ${name}` }],
              },
            },
          });
          return;
        }
        sendFrame({
          channel: "mcp",
          conn: connId,
          data: {
            jsonrpc: "2.0",
            id: msg.id,
            result: tool.handler(args),
          },
        });
      }
    };

    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0]!;
        const b1 = buf[1]!;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) {
            unmasked[i] = payload[i]! ^ mask[i & 3]!;
          }
          payload = unmasked;
        }
        buf = buf.subarray(offset + maskLen + len);

        if (opcode === 0x9) {
          writeWsFrame(0xa, payload, true);
          continue;
        }
        if (opcode === 0x8) {
          writeWsFrame(0x8, payload, true);
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const frame = JSON.parse(payload.toString("utf8")) as LinkFrame;
          frames.push(frame);
          if (frame.channel === "mcp") {
            handleMcp(frame.conn, frame.data);
          }
          for (let i = frameWaiters.length - 1; i >= 0; i--) {
            const w = frameWaiters[i]!;
            if (w.predicate(frame)) {
              frameWaiters.splice(i, 1);
              w.resolve(frame);
            }
          }
        }
      }
    });

    return {
      frames,
      sendFrame,
      sendText: (text: string) => writeWsFrame(0x1, Buffer.from(text, "utf8"), true),
      sendFragmentedText: (chunks: readonly string[]) => {
        chunks.forEach((chunk, idx) => {
          const opcode = idx === 0 ? 0x1 : 0x0;
          const fin = idx === chunks.length - 1;
          writeWsFrame(opcode, Buffer.from(chunk, "utf8"), fin);
        });
      },
      waitForFrame: (predicate, timeoutMs = 5_000) => {
        const existing = frames.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("Timed out waiting for matching LinkFrame"));
          }, timeoutMs);
          frameWaiters.push({
            predicate,
            resolve: (frame) => {
              clearTimeout(timer);
              resolve(frame);
            },
          });
        });
      },
      close: () => {
        if (!socket.destroyed) socket.destroy();
      },
    };
  }
}
