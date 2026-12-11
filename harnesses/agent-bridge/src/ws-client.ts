/**
 * Zero-dependency RFC 6455 WebSocket client for Node.js (>= 22) and Bun.
 *
 * Uses `node:http` / `node:https` `Upgrade: websocket` so custom headers such as
 * `Authorization: Bearer <token>` work identically on every Node.js and Bun
 * runtime without native addons or external `ws` dependencies.
 */

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export interface WsConnectOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export class WsClient extends EventEmitter {
  private socket: Duplex;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];
  private earlyTexts: string[] = [];
  private earlyBinaries: Buffer[] = [];

  private constructor(socket: Duplex, head: Buffer) {
    super();
    this.socket = socket;

    this.on("newListener", (event: string | symbol) => {
      if (event === "text" && this.earlyTexts.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("text") === 0) return;
          const pending = this.earlyTexts;
          this.earlyTexts = [];
          for (const text of pending) {
            this.emit("text", text);
          }
        });
      } else if (event === "binary" && this.earlyBinaries.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("binary") === 0) return;
          const pending = this.earlyBinaries;
          this.earlyBinaries = [];
          for (const bin of pending) {
            this.emit("binary", bin);
          }
        });
      }
    });
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err: Error) => {
      if (!this.closed) {
        this.emit("error", err);
      }
      this.finishClose(1006, err.message);
    });
    socket.on("close", () => this.finishClose(1006, ""));
    socket.on("end", () => this.finishClose(1000, ""));

    if (head.length > 0) {
      queueMicrotask(() => this.onData(head));
    }
  }

  static connect(url: string, options: WsConnectOptions = {}): Promise<WsClient> {
    const parsed = new URL(url);
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      return Promise.reject(new Error(`Unsupported WebSocket scheme: ${parsed.protocol}`));
    }

    const isTls = parsed.protocol === "wss:";
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(key + WS_MAGIC_GUID)
      .digest("base64");

    return new Promise<WsClient>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const reqModule = isTls ? https : http;
      const req = reqModule.request({
        hostname: parsed.hostname,
        port: parsed.port || (isTls ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": key,
          ...options.headers,
        },
        timeout: options.timeoutMs ?? 15_000,
      });

      req.on("timeout", () => {
        req.destroy();
        fail(new Error(`WebSocket handshake timed out for ${parsed.origin}${parsed.pathname}`));
      });

      req.on("error", (err) => fail(err));

      req.on("response", (res) => {
        res.resume();
        fail(new Error(`WebSocket upgrade refused with HTTP ${res.statusCode ?? "unknown"}`));
      });

      req.on("upgrade", (res, socket, head) => {
        const accept = res.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          socket.destroy();
          fail(new Error("Invalid Sec-WebSocket-Accept header from server"));
          return;
        }
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        resolve(new WsClient(socket, head));
      });

      req.end();
    });
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  sendText(text: string): void {
    this.sendFrame(OPCODE_TEXT, Buffer.from(text, "utf8"));
  }

  ping(payload: Buffer = Buffer.alloc(0)): void {
    this.sendFrame(OPCODE_PING, payload);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.sendFrame(OPCODE_CLOSE, payload);
    } catch {
      // ignore write errors during close
    }
    this.finishClose(code, reason);
    try {
      this.socket.end();
    } catch {
      // ignore
    }
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.closed || this.socket.destroyed) {
      return;
    }
    const len = payload.length;
    let headerLen = 2;
    if (len >= 126 && len <= 0xffff) {
      headerLen += 2;
    } else if (len > 0xffff) {
      headerLen += 8;
    }

    const maskKey = randomBytes(4);
    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 0x80 | (opcode & 0x0f);

    let offset = 2;
    if (len < 126) {
      frame[1] = 0x80 | len;
    } else if (len <= 0xffff) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      frame[1] = 0x80 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }

    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payload[i]! ^ maskKey[i & 3]!;
    }
    this.socket.write(frame);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) {
        return;
      }

      let payload = this.buffer.subarray(offset + maskLen, totalLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i]! ^ mask[i & 3]!;
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.buffer = this.buffer.subarray(totalLen);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_PING) {
      this.sendFrame(OPCODE_PONG, payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      this.emit("pong", payload);
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragmentedOpcode === null) {
        return;
      }
      this.fragmentedChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragmentedChunks);
        const op = this.fragmentedOpcode;
        this.fragmentedOpcode = null;
        this.fragmentedChunks = [];
        this.deliverData(op, full);
      }
      return;
    }

    if (!fin) {
      this.fragmentedOpcode = opcode;
      this.fragmentedChunks = [payload];
      return;
    }

    this.deliverData(opcode, payload);
  }

  private deliverData(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_TEXT) {
      const text = payload.toString("utf8");
      if (this.listenerCount("text") === 0) {
        this.earlyTexts.push(text);
      } else {
        this.emit("text", text);
      }
    } else if (opcode === OPCODE_BINARY) {
      if (this.listenerCount("binary") === 0) {
        this.earlyBinaries.push(payload);
      } else {
        this.emit("binary", payload);
      }
    }
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }
}
