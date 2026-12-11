// harnesses/agent-bridge/src/protocol.ts
var LINK_PROTOCOL_VERSION = 1;
function makeHelloFrame(agent, approve, cwd) {
  return {
    channel: "hello",
    data: {
      version: LINK_PROTOCOL_VERSION,
      agent,
      approve,
      cwd
    }
  };
}
function makeExitFrame(code) {
  return {
    channel: "exit",
    data: { code }
  };
}
function parseLinkFrame(raw) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("channel" in parsed)) {
    return null;
  }
  const record = parsed;
  switch (record.channel) {
    case "hello":
    case "acp":
    case "exit":
      if (typeof record.data !== "object" || record.data === null) {
        return null;
      }
      return parsed;
    case "mcp":
      if (typeof record.conn !== "number" || typeof record.data !== "object" || record.data === null) {
        return null;
      }
      return parsed;
    case "mcp-open":
    case "mcp-close":
      if (typeof record.conn !== "number") {
        return null;
      }
      return parsed;
    default:
      return null;
  }
}
function serializeLinkFrame(frame) {
  return JSON.stringify(frame);
}
function extractPromptText(params) {
  const blocks = params?.prompt;
  if (!Array.isArray(blocks)) {
    return "";
  }
  const parts = [];
  for (const block of blocks) {
    if (typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join(`
`);
}
function extractSystemPrompt(params) {
  const meta = typeof params?._meta === "object" && params._meta !== null ? params._meta : undefined;
  const sp = params?.systemPrompt ?? meta?.systemPrompt;
  if (typeof sp === "string") {
    return sp.trim().length > 0 ? sp : null;
  }
  if (typeof sp !== "object" || sp === null) {
    return null;
  }
  const obj = sp;
  if (typeof obj.append === "string" && obj.append.trim().length > 0) {
    return obj.append;
  }
  const content = obj.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const parts = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join(`
`) : null;
}
function makeAgentMessageChunkFrame(sessionId, text) {
  return {
    channel: "acp",
    data: {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text
          }
        }
      }
    }
  };
}
function makeToolCallFrame(sessionId, toolCallId, title, kind = "other", status = "in_progress") {
  return {
    channel: "acp",
    data: {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title,
          kind,
          status
        }
      }
    }
  };
}
function makeToolCallUpdateFrame(sessionId, toolCallId, status, title) {
  const fields = { status };
  if (title !== undefined) {
    fields.title = title;
  }
  return {
    channel: "acp",
    data: {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          ...fields
        }
      }
    }
  };
}
// harnesses/agent-bridge/src/pairing.ts
function decodeBase64Url(encoded) {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const mod = padded.length % 4;
  const suffix = mod === 0 ? "" : "=".repeat(4 - mod);
  return Buffer.from(padded + suffix, "base64").toString("utf8");
}
function assertValidLinkUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid Hyper call link URL: ${raw}`);
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(`Hyper call link URL must use wss:// (got ${parsed.protocol})`);
  }
  if (parsed.protocol === "ws:") {
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (!isLoopback) {
      throw new Error("Plaintext ws:// links are only permitted for loopback testing; use wss://");
    }
  }
  return parsed.href;
}
function parsePairingInput(input, envToken) {
  if (typeof input !== "string") {
    const token = input.token.trim() || (envToken ?? "").trim();
    if (!token) {
      throw new Error("Missing Hyper call link token");
    }
    return { token, url: assertValidLinkUrl(input.url.trim()) };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Empty Hyper call pairing input");
  }
  const codeMatch = trimmed.match(/hyper_link_v1\.([A-Za-z0-9_-]+)/);
  if (codeMatch?.[1]) {
    let decoded;
    try {
      decoded = JSON.parse(decodeBase64Url(codeMatch[1]));
    } catch {
      throw new Error("Malformed hyper_link_v1 pairing code");
    }
    if (typeof decoded !== "object" || decoded === null || typeof decoded.u !== "string" || typeof decoded.t !== "string") {
      throw new Error("Pairing code is missing url or token");
    }
    const { u, t } = decoded;
    return { token: t.trim(), url: assertValidLinkUrl(u.trim()) };
  }
  if (trimmed.startsWith("hyper-agent://")) {
    const deep = new URL(trimmed);
    const url = deep.searchParams.get("url")?.trim();
    const token = deep.searchParams.get("token")?.trim() || (envToken ?? "").trim();
    if (!url || !token) {
      throw new Error("hyper-agent:// link must include both url and token query parameters");
    }
    return { token, url: assertValidLinkUrl(url) };
  }
  const tokenMatch = trimmed.match(/HYPER_AGENT_LINK_TOKEN=['"]?([^'"\s]+)['"]?/);
  const urlFlagMatch = trimmed.match(/--url\s+['"]?([^'"\s]+)['"]?/);
  const inlineWsMatch = trimmed.match(/['"]?(wss?:\/\/[^'"\s]+)['"]?/);
  const extractedUrl = urlFlagMatch?.[1] ?? (tokenMatch ? inlineWsMatch?.[1] : undefined);
  if (extractedUrl) {
    const token = (tokenMatch?.[1] ?? envToken ?? "").trim();
    if (!token) {
      throw new Error("Missing link token alongside Hyper call URL");
    }
    return { token, url: assertValidLinkUrl(extractedUrl) };
  }
  const parts = trimmed.split(/\s+/);
  if (parts[0] && (parts[0].startsWith("wss://") || parts[0].startsWith("ws://"))) {
    const token = (parts[1] ?? envToken ?? "").trim();
    if (!token) {
      throw new Error("Missing link token (pass `<url> <token>` or set HYPER_AGENT_LINK_TOKEN)");
    }
    return { token, url: assertValidLinkUrl(parts[0]) };
  }
  throw new Error("Unrecognized Hyper call link format. Expected a `hyper_link_v1...` pairing code, `hyper-agent://join?...` URI, or `wss://... <token>`.");
}
// harnesses/agent-bridge/src/ws-client.ts
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
var WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
var OPCODE_CONTINUATION = 0;
var OPCODE_TEXT = 1;
var OPCODE_BINARY = 2;
var OPCODE_CLOSE = 8;
var OPCODE_PING = 9;
var OPCODE_PONG = 10;

class WsClient extends EventEmitter {
  socket;
  buffer = Buffer.alloc(0);
  closed = false;
  fragmentedOpcode = null;
  fragmentedChunks = [];
  earlyTexts = [];
  earlyBinaries = [];
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.on("newListener", (event) => {
      if (event === "text" && this.earlyTexts.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("text") === 0)
            return;
          const pending = this.earlyTexts;
          this.earlyTexts = [];
          for (const text of pending) {
            this.emit("text", text);
          }
        });
      } else if (event === "binary" && this.earlyBinaries.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("binary") === 0)
            return;
          const pending = this.earlyBinaries;
          this.earlyBinaries = [];
          for (const bin of pending) {
            this.emit("binary", bin);
          }
        });
      }
    });
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", (err) => {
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
  static connect(url, options = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
      return Promise.reject(new Error(`Unsupported WebSocket scheme: ${parsed.protocol}`));
    }
    const isTls = parsed.protocol === "wss:";
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled)
          return;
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
          ...options.headers
        },
        timeout: options.timeoutMs ?? 15000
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
  get isOpen() {
    return !this.closed && !this.socket.destroyed;
  }
  sendText(text) {
    this.sendFrame(OPCODE_TEXT, Buffer.from(text, "utf8"));
  }
  ping(payload = Buffer.alloc(0)) {
    this.sendFrame(OPCODE_PING, payload);
  }
  close(code = 1000, reason = "") {
    if (this.closed)
      return;
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.sendFrame(OPCODE_CLOSE, payload);
    } catch {}
    this.finishClose(code, reason);
    try {
      this.socket.end();
    } catch {}
  }
  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) {
      return;
    }
    const len = payload.length;
    let headerLen = 2;
    if (len >= 126 && len <= 65535) {
      headerLen += 2;
    } else if (len > 65535) {
      headerLen += 8;
    }
    const maskKey = randomBytes(4);
    const frame = Buffer.allocUnsafe(headerLen + 4 + len);
    frame[0] = 128 | opcode & 15;
    let offset = 2;
    if (len < 126) {
      frame[1] = 128 | len;
    } else if (len <= 65535) {
      frame[1] = 128 | 126;
      frame.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      frame[1] = 128 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0;i < len; i += 1) {
      frame[offset + i] = payload[i] ^ maskKey[i & 3];
    }
    this.socket.write(frame);
  }
  onData(chunk) {
    if (this.closed)
      return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 128) !== 0;
      const opcode = b0 & 15;
      const masked = (b1 & 128) !== 0;
      let payloadLen = b1 & 127;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4)
          return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10)
          return;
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
        for (let i = 0;i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(totalLen);
      this.handleFrame(fin, opcode, payload);
    }
  }
  handleFrame(fin, opcode, payload) {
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
  deliverData(opcode, payload) {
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
  finishClose(code, reason) {
    if (this.closed)
      return;
    this.closed = true;
    this.emit("close", code, reason);
  }
}
// harnesses/agent-bridge/src/link.ts
import { EventEmitter as EventEmitter2 } from "node:events";
var PING_INTERVAL_MS = 30000;

class HyperCallLink extends EventEmitter2 {
  ws;
  pingTimer;
  closed = false;
  earlyFrames = [];
  constructor(ws) {
    super();
    this.ws = ws;
    this.pingTimer = setInterval(() => {
      if (this.ws.isOpen) {
        this.ws.ping();
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
    this.on("newListener", (event) => {
      if (event === "frame" && this.earlyFrames.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("frame") === 0)
            return;
          const pending = this.earlyFrames;
          this.earlyFrames = [];
          for (const frame of pending) {
            this.emit("frame", frame);
          }
        });
      }
    });
    ws.on("text", (text) => {
      const frame = parseLinkFrame(text);
      if (frame !== null) {
        if (this.listenerCount("frame") === 0) {
          this.earlyFrames.push(frame);
        } else {
          this.emit("frame", frame);
        }
      }
    });
    ws.on("error", (err) => {
      this.emit("error", err);
    });
    ws.on("close", (code, reason) => {
      this.cleanup();
      this.emit("close", code, reason);
    });
  }
  static async connect(options) {
    const ws = await WsClient.connect(options.url, {
      headers: {
        Authorization: `Bearer ${options.token}`
      },
      timeoutMs: options.timeoutMs
    });
    const link = new HyperCallLink(ws);
    link.send(makeHelloFrame(options.agent, options.approve, options.cwd));
    return link;
  }
  get isOpen() {
    return !this.closed && this.ws.isOpen;
  }
  send(frame) {
    if (this.closed || !this.ws.isOpen) {
      return;
    }
    this.ws.sendText(serializeLinkFrame(frame));
  }
  close(exitCode = 0) {
    if (this.closed)
      return;
    try {
      this.send(makeExitFrame(exitCode));
    } catch {}
    this.cleanup();
    this.ws.close(1000, "agent disconnected");
  }
  cleanup() {
    if (this.closed)
      return;
    this.closed = true;
    clearInterval(this.pingTimer);
  }
}
// harnesses/agent-bridge/src/mcp-tunnel.ts
var DEFAULT_RPC_TIMEOUT_MS = 30000;

class HyperCallMcpClient {
  link;
  connId;
  nextRpcId = 1;
  pending = new Map;
  initialized = false;
  closed = false;
  cachedTools = null;
  onFrameBound;
  onCloseBound;
  constructor(link, connId = 1) {
    this.link = link;
    this.connId = connId;
    this.onFrameBound = (frame) => this.handleFrame(frame);
    this.onCloseBound = () => this.handleClosed("Hyper call link closed");
    this.link.on("frame", this.onFrameBound);
    this.link.on("close", this.onCloseBound);
  }
  async open(clientInfo = { name: "hyper-agent-bridge", version: "0.1.0" }) {
    if (this.initialized)
      return;
    if (this.closed) {
      throw new Error("MCP tunnel is already closed");
    }
    this.link.send({ channel: "mcp-open", conn: this.connId });
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo
    });
    this.notify("notifications/initialized", {});
    this.initialized = true;
  }
  async listTools(options = {}) {
    if (!this.initialized) {
      await this.open();
    }
    if (!options.refresh && this.cachedTools !== null) {
      return this.cachedTools;
    }
    const result = await this.request("tools/list", {});
    this.cachedTools = [...result?.tools ?? []];
    return this.cachedTools;
  }
  async callTool(name, args = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (!this.initialized) {
      await this.open();
    }
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    return result ?? {
      content: [{ type: "text", text: "" }]
    };
  }
  close() {
    if (this.closed)
      return;
    if (this.initialized && this.link.isOpen) {
      this.link.send({ channel: "mcp-close", conn: this.connId });
    }
    this.handleClosed("MCP tunnel closed");
  }
  request(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (this.closed || !this.link.isOpen) {
      return Promise.reject(new Error("MCP tunnel is not open"));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.link.send({
        channel: "mcp",
        conn: this.connId,
        data: {
          jsonrpc: "2.0",
          id,
          method,
          params
        }
      });
    });
  }
  notify(method, params) {
    if (this.closed || !this.link.isOpen)
      return;
    this.link.send({
      channel: "mcp",
      conn: this.connId,
      data: {
        jsonrpc: "2.0",
        method,
        params
      }
    });
  }
  handleFrame(frame) {
    if (frame.channel === "mcp-close" && frame.conn === this.connId) {
      this.handleClosed("Participant closed MCP tunnel");
      return;
    }
    if (frame.channel !== "mcp" || frame.conn !== this.connId) {
      return;
    }
    const msg = frame.data;
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending)
        return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
    }
  }
  handleClosed(reason) {
    if (this.closed)
      return;
    this.closed = true;
    this.link.off("frame", this.onFrameBound);
    this.link.off("close", this.onCloseBound);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
// harnesses/agent-bridge/src/session.ts
import { randomUUID } from "node:crypto";
import { EventEmitter as EventEmitter3 } from "node:events";
class HyperCallSession extends EventEmitter3 {
  link;
  mcp;
  options;
  sessionId = null;
  systemInstructions = null;
  activeTurn = null;
  _phase = "connecting";
  constructor(link, options) {
    super();
    this.link = link;
    this.options = options;
    this.mcp = new HyperCallMcpClient(link, 1);
    link.on("frame", (frame) => {
      if (frame.channel === "acp") {
        this.handleAcp(frame.data);
      }
    });
    link.on("error", (err) => {
      this.emit("error", err);
    });
    link.on("close", (code, reason) => {
      this.setPhase("closed");
      if (this.activeTurn) {
        this.activeTurn.controller.abort(new Error("Hyper call link closed"));
        this.activeTurn = null;
      }
      this.mcp.close();
      this.emit("close", code, reason);
    });
  }
  static async connect(options) {
    const creds = parsePairingInput(options.link, options.envToken);
    const link = await HyperCallLink.connect({
      url: creds.url,
      token: creds.token,
      agent: options.identity.program,
      approve: options.approve ?? "ask",
      cwd: options.cwd ?? process.cwd(),
      timeoutMs: options.timeoutMs
    });
    return new HyperCallSession(link, options);
  }
  get phase() {
    return this._phase;
  }
  get currentSessionId() {
    return this.sessionId;
  }
  get mcpClient() {
    return this.mcp;
  }
  get instructions() {
    return this.systemInstructions;
  }
  listMeetingTools(refresh = false) {
    return this.mcp.listTools({ refresh });
  }
  callMeetingTool(name, args = {}) {
    return this.mcp.callTool(name, args);
  }
  disconnect(exitCode = 0) {
    if (this.activeTurn) {
      this.activeTurn.controller.abort(new Error("Disconnected by user"));
      this.activeTurn = null;
    }
    this.mcp.close();
    this.link.close(exitCode);
    this.setPhase("closed");
  }
  setPhase(phase) {
    if (this._phase === phase)
      return;
    this._phase = phase;
    this.emit("phase", phase);
  }
  sendAcpResult(id, result) {
    this.link.send({
      channel: "acp",
      data: { jsonrpc: "2.0", id, result }
    });
  }
  sendAcpError(id, code, message) {
    this.link.send({
      channel: "acp",
      data: { jsonrpc: "2.0", id, error: { code, message } }
    });
  }
  async handleAcp(msg) {
    const method = msg.method;
    const id = msg.id;
    if (method === "initialize" && id !== undefined) {
      const { name, title, version } = this.options.identity;
      this.sendAcpResult(id, {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: {
            systemPrompt: {}
          }
        },
        agentInfo: {
          name,
          title,
          version
        }
      });
      return;
    }
    if (method === "session/new" && id !== undefined) {
      const sessionId = `hyper-${randomUUID()}`;
      this.sessionId = sessionId;
      this.systemInstructions = extractSystemPrompt(msg.params);
      this.sendAcpResult(id, { sessionId });
      let tools = [];
      try {
        await this.mcp.open({
          name: this.options.identity.name,
          version: this.options.identity.version
        });
        tools = await this.mcp.listTools();
      } catch (err) {
        this.emit("warning", err instanceof Error ? err.message : String(err));
      }
      this.setPhase("ready");
      this.emit("ready", { sessionId, systemInstructions: this.systemInstructions, tools });
      await this.options.onReady?.({
        sessionId,
        systemInstructions: this.systemInstructions,
        tools
      });
      return;
    }
    if (method === "session/cancel") {
      const active = this.activeTurn;
      if (active) {
        active.controller.abort(new Error("Cancelled by call participant"));
      }
      if (this.sessionId) {
        await this.options.onCancel?.(this.sessionId);
      }
      return;
    }
    if (method === "session/prompt" && id !== undefined) {
      const sessionId = this.sessionId ?? msg.params?.sessionId ?? "hyper";
      if (this.activeTurn !== null) {
        this.sendAcpError(id, -32001, "Agent is already handling an active prompt turn");
        return;
      }
      const prompt = extractPromptText(msg.params);
      const controller = new AbortController;
      this.activeTurn = { requestId: id, controller };
      this.setPhase("working");
      let emittedAnswer = false;
      const emitAnswer = (text) => {
        if (!text)
          return;
        emittedAnswer = true;
        this.link.send(makeAgentMessageChunkFrame(sessionId, text));
      };
      const emitToolStart = (title, kind = "other", toolCallId = `tool-${randomUUID().slice(0, 8)}`) => {
        this.link.send(makeToolCallFrame(sessionId, toolCallId, title, kind, "in_progress"));
        return toolCallId;
      };
      const emitToolUpdate = (toolCallId, status, title) => {
        this.link.send(makeToolCallUpdateFrame(sessionId, toolCallId, status, title));
      };
      try {
        const raw = await this.options.onPrompt({
          sessionId,
          prompt,
          systemInstructions: this.systemInstructions,
          signal: controller.signal,
          emitAnswer,
          emitToolStart,
          emitToolUpdate,
          callMeetingTool: (name, args) => this.callMeetingTool(name, args),
          listMeetingTools: () => this.listMeetingTools()
        });
        let stopReason = controller.signal.aborted ? "cancelled" : "end_turn";
        if (typeof raw === "string") {
          if (raw.trim() && !emittedAnswer && !controller.signal.aborted) {
            emitAnswer(raw);
          }
        } else if (raw && typeof raw === "object") {
          if (raw.stopReason) {
            stopReason = raw.stopReason;
          }
          if (raw.answer?.trim() && !emittedAnswer && stopReason !== "cancelled") {
            emitAnswer(raw.answer);
          }
        }
        this.sendAcpResult(id, { stopReason });
      } catch (err) {
        if (controller.signal.aborted) {
          this.sendAcpResult(id, { stopReason: "cancelled" });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          this.sendAcpError(id, -32000, message);
        }
      } finally {
        if (this.activeTurn?.requestId === id) {
          this.activeTurn = null;
        }
        if (this._phase !== "closed") {
          this.setPhase("ready");
        }
      }
      return;
    }
    if (id !== undefined && method !== undefined) {
      this.sendAcpError(id, -32601, `Method not found: ${method}`);
    }
  }
}
// harnesses/agent-bridge/src/mcp-server.ts
var BUILTIN_TOOLS = [
  {
    name: "hyper_call_join",
    description: "Connect this coding-agent session to a live Hyper video call using a pairing code (`hyper_link_v1...`), `hyper-agent://join?...` URI, or CLI snippet copied from the meeting's 'Connect local agent' dialog.",
    inputSchema: {
      type: "object",
      properties: {
        link: {
          type: "string",
          description: "Pairing code (`hyper_link_v1...`), `hyper-agent://join?...` URL, or link snippet from Hyper's 'Connect local agent' dialog."
        },
        token: {
          type: "string",
          description: "Optional link token if `link` is a bare WebSocket URL."
        },
        cwd: {
          type: "string",
          description: "Optional local workspace directory to announce to the call (defaults to current working directory)."
        },
        approve: {
          type: "string",
          enum: ["ask", "all", "reject"],
          description: "Optional tool permission policy announced to the call."
        }
      },
      required: ["link"]
    }
  },
  {
    name: "hyper_call_status",
    description: "Return the current Hyper call connection status, session ID, pending voice request (if any), and available meeting tools.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "hyper_call_wait_for_request",
    description: "Wait for the next spoken request from a participant in the connected Hyper call (or return immediately if one is already waiting).",
    inputSchema: {
      type: "object",
      properties: {
        timeout_ms: {
          type: "number",
          description: "Maximum time to wait in milliseconds (default 30000, max 120000)."
        }
      }
    }
  },
  {
    name: "hyper_call_report_tool",
    description: "Report live tool activity (start/complete/fail) to the Hyper call's agent activity card while working on a request.",
    inputSchema: {
      type: "object",
      properties: {
        turn_id: {
          type: "string",
          description: "Optional turn_id from the active Hyper call request (defaults to the current active turn)."
        },
        tool_call_id: {
          type: "string",
          description: "Identifier returned by a prior start call (omit on start to generate one)."
        },
        title: {
          type: "string",
          description: "Short human-readable description shown on the agent tile (e.g. 'Reading auth.ts')."
        },
        kind: {
          type: "string",
          enum: ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"],
          description: "Activity category icon."
        },
        status: {
          type: "string",
          enum: ["in_progress", "completed", "failed"],
          description: "Tool execution phase."
        }
      },
      required: ["status"]
    }
  },
  {
    name: "hyper_call_reply",
    description: "Send the final concise spoken/text response for the active Hyper call request and mark the turn complete.",
    inputSchema: {
      type: "object",
      properties: {
        answer: {
          type: "string",
          description: "Concise, conversational plain-text response (avoid raw markdown unless requested)."
        },
        turn_id: {
          type: "string",
          description: "Optional turn_id from the active Hyper call request (defaults to the current active turn)."
        }
      },
      required: ["answer"]
    }
  },
  {
    name: "hyper_call_tool",
    description: "Invoke any live Hyper meeting tool directly by name (e.g. `post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`). Useful when the host does not dynamically reload MCP tool lists.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the `hyper-call` meeting tool to invoke."
        },
        arguments: {
          type: "object",
          description: "JSON arguments object for the tool."
        }
      },
      required: ["name"]
    }
  },
  {
    name: "hyper_call_leave",
    description: "Disconnect this session cleanly from the current Hyper video call.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];
var BUILTIN_TOOL_NAMES = new Set(BUILTIN_TOOLS.map((t) => t.name));
// harnesses/pi/src/index.ts
function classifyToolKind(toolName) {
  const lower = toolName.toLowerCase();
  if (lower.includes("read"))
    return "read";
  if (lower.includes("edit") || lower.includes("write"))
    return "edit";
  if (lower.includes("grep") || lower.includes("find") || lower.includes("search"))
    return "search";
  if (lower.includes("bash") || lower.includes("exec"))
    return "execute";
  return "other";
}
function extractAssistantText(message) {
  if (!message || message.role !== "assistant")
    return "";
  if (typeof message.content === "string")
    return message.content.trim();
  if (!Array.isArray(message.content))
    return "";
  const chunks = [];
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      chunks.push(part.text.trim());
    }
  }
  return chunks.join(`
`).trim();
}
function hyperPiExtension(pi) {
  let session = null;
  let latestCtx = null;
  let approveMode = "ask";
  let activeTurn = null;
  const inflightTools = new Map;
  let turnQueue = Promise.resolve();
  let meetingToolNames = [];
  const updateUi = (phase, detail) => {
    const ui = latestCtx?.ui;
    if (!ui)
      return;
    if (phase === "off") {
      ui.setStatus?.("hyper", undefined);
      ui.setWidget?.("hyper", undefined);
      return;
    }
    const badge = phase === "working" ? "● Hyper Call (working)" : phase === "ready" ? "● Hyper Call (live)" : "○ Hyper Call (connecting)";
    ui.setStatus?.("hyper", badge);
    const widgetLines = [
      `${badge}${meetingToolNames.length > 0 ? ` — ${meetingToolNames.length} meeting tools` : ""}`
    ];
    if (detail) {
      widgetLines.push(`  ${detail}`);
    }
    ui.setWidget?.("hyper", widgetLines);
  };
  const joinCall = async (linkInput, ctx) => {
    latestCtx = ctx;
    if (session) {
      session.disconnect(0);
      session = null;
    }
    updateUi("connecting");
    let resolveReady;
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const nextSession = await HyperCallSession.connect({
      link: linkInput,
      envToken: process.env.HYPER_AGENT_LINK_TOKEN,
      identity: {
        name: "pi",
        title: "Pi",
        version: "0.1.0",
        program: "pi"
      },
      cwd: ctx.cwd ?? process.cwd(),
      approve: approveMode,
      onReady: ({ tools }) => {
        meetingToolNames = tools.map((t) => t.name);
        updateUi("ready");
        latestCtx?.ui?.notify?.(`Connected to Hyper call (${meetingToolNames.length} meeting tools ready)`, "info");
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
        const run = turnQueue.then(() => new Promise((resolve) => {
          if (turn.signal.aborted) {
            resolve({ stopReason: "cancelled" });
            return;
          }
          updateUi("working", `Request: ${turn.prompt.slice(0, 80)}`);
          inflightTools.clear();
          const finish = (answer) => {
            for (const [, acpId] of inflightTools) {
              turn.emitToolUpdate(acpId, turn.signal.aborted ? "failed" : "completed");
            }
            inflightTools.clear();
            updateUi("ready");
            resolve(turn.signal.aborted ? { stopReason: "cancelled" } : { answer: answer || "Done.", stopReason: "end_turn" });
          };
          activeTurn = {
            context: turn,
            resolve: finish,
            lastAssistantText: ""
          };
          turn.signal.addEventListener("abort", () => {
            if (activeTurn?.context === turn) {
              activeTurn = null;
              finish("");
            }
          }, { once: true });
          const prefix = turn.systemInstructions ? `[Hyper Call Context]
${turn.systemInstructions}

[Spoken Request]
` : `[Hyper Call Request]
`;
          pi.sendUserMessage(`${prefix}${turn.prompt}`, { deliverAs: "steer" });
        }));
        turnQueue = run.then(() => {
          return;
        }, () => {
          return;
        });
        return run;
      }
    });
    session = nextSession;
    nextSession.on("close", (_code, reason) => {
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
      new Promise((resolve) => {
        const t = setTimeout(resolve, 3000);
        t.unref?.();
      })
    ]);
    return JSON.stringify({
      connected: true,
      phase: nextSession.phase,
      sessionId: nextSession.currentSessionId,
      meetingTools: meetingToolNames
    });
  };
  const leaveCall = (ctx) => {
    if (ctx)
      latestCtx = ctx;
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
  pi.on("tool_execution_start", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn || !event.toolName)
      return;
    const callId = event.toolCallId ?? `${event.toolName}-${Date.now()}`;
    const acpId = activeTurn.context.emitToolStart(`Running ${event.toolName}`, classifyToolKind(event.toolName), callId);
    inflightTools.set(callId, acpId);
    updateUi("working", `Running ${event.toolName}…`);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn || !event.toolCallId)
      return;
    const acpId = inflightTools.get(event.toolCallId);
    if (acpId) {
      inflightTools.delete(event.toolCallId);
      activeTurn.context.emitToolUpdate(acpId, event.isError ? "failed" : "completed", event.toolName ? `Finished ${event.toolName}` : undefined);
    }
  });
  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn)
      return;
    const text = extractAssistantText(event.message);
    if (text) {
      activeTurn.lastAssistantText = text;
    }
  });
  pi.on("agent_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTurn)
      return;
    let finalText = activeTurn.lastAssistantText;
    if (!finalText && Array.isArray(event.messages)) {
      for (let i = event.messages.length - 1;i >= 0; i--) {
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
  pi.registerCommand("hyper", {
    description: "Connect Pi to a live Hyper video call (/hyper join <code> | status | leave)",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const trimmed = args.trim();
      const [sub = "status", ...rest] = trimmed.split(/\s+/);
      const tail = rest.join(" ").trim();
      if (sub === "join" || sub.startsWith("hyper_link_v1.") || sub.startsWith("hyper-agent://") || sub.startsWith("wss://")) {
        const link = sub === "join" ? tail : trimmed;
        if (!link) {
          ctx.ui?.notify?.("Usage: /hyper join <hyper_link_v1...>", "warning");
          return;
        }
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
      ctx.ui?.notify?.(session && session.phase !== "closed" ? `Hyper Call: ${session.phase} (${meetingToolNames.length} meeting tools)` : "Hyper Call: not connected. Run `/hyper join <code>`.", "info");
    }
  });
  pi.registerTool({
    name: "hyper_call_join",
    label: "Hyper Call Join",
    description: "Connect Pi to a live Hyper video call using a pairing code (`hyper_link_v1...`).",
    parameters: {
      type: "object",
      properties: { link: { type: "string" } },
      required: ["link"]
    },
    execute: async (_id, params, _signal, _onUpdate, ctx) => {
      const res = await joinCall(String(params.link ?? ""), ctx);
      return { content: [{ type: "text", text: res }] };
    }
  });
  pi.registerTool({
    name: "hyper_call_leave",
    label: "Hyper Call Leave",
    description: "Disconnect Pi from the current Hyper video call.",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _params, _signal, _onUpdate, ctx) => ({
      content: [{ type: "text", text: leaveCall(ctx) }]
    })
  });
  pi.registerTool({
    name: "hyper_post_chat",
    label: "Hyper Post Chat",
    description: "Post a message into the connected Hyper call's meeting chat.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"]
    },
    execute: async (_id, params) => {
      if (!session || session.phase === "closed") {
        throw new Error("Not connected to a Hyper call.");
      }
      const res = await session.callMeetingTool("post_chat", { text: String(params.text ?? "") });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
  });
  pi.registerTool({
    name: "hyper_call_tool",
    label: "Hyper Call Tool",
    description: "Invoke any live Hyper meeting tool by name (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" }
      },
      required: ["name"]
    },
    execute: async (_id, params) => {
      if (!session || session.phase === "closed") {
        throw new Error("Not connected to a Hyper call.");
      }
      const res = await session.callMeetingTool(String(params.name ?? ""), params.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    }
  });
}
export {
  hyperPiExtension as default
};
