#!/usr/bin/env node

// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/protocol.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/pairing.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/auth.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";
var DEFAULT_HYPER_API_URL = "https://api.hyper.video";
function defaultAuthFilePath() {
  return process.env.HYPER_AUTH_FILE?.trim() || join(homedir(), ".hyper", "auth.json");
}
function normalizeOrigin(raw) {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  return parsed.origin;
}
function loadStoredAuth(authPath = defaultAuthFilePath()) {
  try {
    const raw = readFileSync(authPath, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.apiUrl === "string" && typeof parsed.authUrl === "string" && typeof parsed.clientId === "string" && typeof parsed.accessToken === "string" && typeof parsed.expiresAtMs === "number") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function requestZeroArgCallJoin(options) {
  const stored = loadStoredAuth(options.authPath);
  const envToken = process.env.HYPER_ACCESS_TOKEN?.trim();
  const accessToken = envToken || stored?.accessToken;
  const apiUrl = normalizeOrigin(options.apiUrl ?? process.env.HYPER_API_URL ?? stored?.apiUrl ?? DEFAULT_HYPER_API_URL);
  if (!accessToken) {
    throw new Error("Not signed in to Hyper yet. Call `hyper_call_login` (or run `hyper-agent login`) once, or pass a one-time `hyper_link_v1...` pairing code.");
  }
  if (!envToken && stored && stored.expiresAtMs <= Date.now()) {
    throw new Error("Your Hyper sign-in expired. Call `hyper_call_login` (or run `hyper-agent login`) to refresh it.");
  }
  const createRes = await fetch(`${apiUrl}/v1/agent/join-requests`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify({
      agentName: options.agentName,
      ...options.vendor ? { vendor: options.vendor } : {},
      ...options.cwd ? { cwd: options.cwd } : {},
      hostname: options.hostname ?? osHostname(),
      ...options.meetingCode ? { meetingCode: options.meetingCode } : {}
    })
  });
  const created = await createRes.json().catch(() => ({}));
  if (!createRes.ok) {
    throw new Error(String(created.error_description ?? created.error ?? `Could not request call join (${createRes.status})`));
  }
  const requestId = String(created.requestId ?? "");
  const meetingName = typeof created.meetingName === "string" ? created.meetingName : undefined;
  const meetingCode = typeof created.meetingCode === "string" ? created.meetingCode : undefined;
  const expiresAtMs = typeof created.expiresAtMs === "number" ? created.expiresAtMs : Date.now() + 90000;
  options.onStatus?.(meetingName ? `Waiting for your 1-click approval inside "${meetingName}"…` : "Waiting for your 1-click approval inside your active Hyper call…");
  while (Date.now() < expiresAtMs + 5000) {
    await sleep(1000, options.signal);
    const pollRes = await fetch(`${apiUrl}/v1/agent/join-requests/${encodeURIComponent(requestId)}`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json"
      }
    });
    const poll = await pollRes.json().catch(() => ({}));
    if (!pollRes.ok) {
      throw new Error(String(poll.error_description ?? poll.error ?? `Join approval poll failed (${pollRes.status})`));
    }
    if (poll.status === "approved" && typeof poll.url === "string" && typeof poll.token === "string") {
      return {
        url: poll.url,
        token: poll.token,
        meetingName,
        meetingCode
      };
    }
    if (poll.status === "denied") {
      throw new Error("Join request was denied in the call.");
    }
    if (poll.status === "expired") {
      throw new Error("Join request expired before it was approved in the call.");
    }
  }
  throw new Error("Timed out waiting for approval in the Hyper call.");
}
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/ws-client.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/link.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/mcp-tunnel.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/session.ts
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/mcp-server.ts
var BUILTIN_TOOLS = [
  {
    name: "hyper_call_login",
    description: "Sign in to your Hyper account once (RFC 8628 device flow) so you can join any active call with zero arguments via `hyper_call_join` and 1-click in-call approval.",
    inputSchema: {
      type: "object",
      properties: {
        api_url: {
          type: "string",
          description: "Optional Hyper API origin (defaults to https://api.hyper.video or HYPER_API_URL)."
        },
        auth_url: {
          type: "string",
          description: "Optional Hyper Auth API origin (auto-discovered from api_url by default)."
        },
        wait: {
          type: "boolean",
          description: "If true, block until browser approval finishes; if false (default), return the verification URL immediately and keep polling in the background."
        }
      }
    }
  },
  {
    name: "hyper_call_join",
    description: "Connect this coding-agent session to a live Hyper video call. Call with NO arguments (if signed in via `hyper_call_login` / `hyper-agent login`) to pop a 1-click Approve prompt inside your active call, or pass a one-time pairing code (`hyper_link_v1...`) / meeting code.",
    inputSchema: {
      type: "object",
      properties: {
        link: {
          type: "string",
          description: "Optional. Omit when signed in to auto-find your active Hyper call (1-click approve), pass a meeting code (e.g. `xsyp-vjaq-ehba`), or paste a one-time `hyper_link_v1...` pairing code."
        },
        meeting_code: {
          type: "string",
          description: "Optional meeting short code when signed in and present in multiple calls."
        },
        api_url: {
          type: "string",
          description: "Optional Hyper API origin override."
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
      }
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
// hyper-plugins-harness-plugins/harnesses/agent-bridge/src/acp-relay.ts
import { spawn } from "node:child_process";
import { randomBytes as randomBytes2 } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";
import { createInterface } from "node:readline";
function choosePermissionOption(options, approve) {
  if (approve === "reject") {
    const reject = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("reject"));
    return typeof reject?.optionId === "string" ? reject.optionId : null;
  }
  const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always") ?? options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
  return typeof allow?.optionId === "string" ? allow.optionId : null;
}
function rewriteSessionNewMcpServers(msg, mcpCommand, socketPath) {
  if (msg.method !== "session/new" || !msg.params || !Array.isArray(msg.params.mcpServers)) {
    return msg;
  }
  const [command, ...baseArgs] = mcpCommand;
  if (!command)
    return msg;
  const rewritten = msg.params.mcpServers.map((entry) => {
    if (!entry || typeof entry !== "object")
      return entry;
    const server = entry;
    if (server.name !== "hyper-call")
      return entry;
    if (typeof server.url === "string" && server.command === undefined) {
      return entry;
    }
    return {
      ...server,
      command,
      args: [...baseArgs, "mcp", "--socket", socketPath],
      env: Array.isArray(server.env) ? server.env : []
    };
  });
  return {
    ...msg,
    params: {
      ...msg.params,
      mcpServers: rewritten
    }
  };
}
async function runAcpRelay(options) {
  if (options.command.length === 0) {
    throw new Error("ACP command is required (e.g. `-- codex-acp` or `-- claude-agent-acp`).");
  }
  const log = options.log ?? ((line) => process.stderr.write(`[hyper-acp] ${line}
`));
  const creds = parsePairingInput(options.link, options.envToken);
  const cwd = options.cwd ?? process.cwd();
  const approve = options.approve ?? "ask";
  const [prog, ...progArgs] = options.command;
  const agentName = options.agentName ?? prog;
  const mcpCommand = options.mcpCommand ?? [process.execPath, process.argv[1] ?? ""];
  const link = await HyperCallLink.connect({
    url: creds.url,
    token: creds.token,
    agent: agentName,
    approve,
    cwd
  });
  const socketPath = join2(tmpdir(), `hyper-mcp-${process.pid}-${randomBytes2(6).toString("hex")}.sock`);
  const mcpClients = new Map;
  let nextConnId = 1;
  const mcpServer = createServer((socket) => {
    const connId = nextConnId++;
    mcpClients.set(connId, socket);
    link.send({ channel: "mcp-open", conn: connId });
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed)
        return;
      try {
        const data = JSON.parse(trimmed);
        link.send({ channel: "mcp", conn: connId, data });
      } catch (err) {
        log(`Ignoring invalid MCP line on conn ${connId}: ${err instanceof Error ? err.message : String(err)}`);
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
  await new Promise((resolve, reject) => {
    mcpServer.once("error", reject);
    mcpServer.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 384);
      } catch {}
      resolve();
    });
  });
  const child = spawn(prog, progArgs, {
    cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"]
  });
  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
  }
  let finished = false;
  const cleanup = (exitCode) => {
    if (finished)
      return;
    finished = true;
    for (const [, sock] of mcpClients) {
      sock.destroy();
    }
    mcpClients.clear();
    mcpServer.close();
    try {
      rmSync(socketPath, { force: true });
    } catch {}
    if (!child.killed && child.exitCode === null) {
      child.kill("SIGTERM");
    }
    if (link.isOpen) {
      link.close(exitCode);
    }
  };
  const childRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  childRl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed)
      return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      handlePermissionRequest(child, msg.id, msg.params ?? {}, approve, options.onPermission);
      return;
    }
    if (link.isOpen) {
      link.send({ channel: "acp", data: msg });
    }
  });
  link.on("frame", (frame) => {
    if (frame.channel === "acp") {
      const rewritten = rewriteSessionNewMcpServers(frame.data, mcpCommand, socketPath);
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(rewritten)}
`);
      }
      return;
    }
    if (frame.channel === "mcp") {
      const sock = mcpClients.get(frame.conn);
      if (sock && !sock.destroyed) {
        sock.write(`${JSON.stringify(frame.data)}
`);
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
  return await new Promise((resolve, reject) => {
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
async function handlePermissionRequest(child, id, params, approve, customResolver) {
  const options = Array.isArray(params.options) ? params.options : [];
  let chosenOptionId = null;
  if (customResolver) {
    chosenOptionId = await customResolver(params);
  } else if (approve === "all" || approve === "reject") {
    chosenOptionId = choosePermissionOption(options, approve);
  } else {
    chosenOptionId = choosePermissionOption(options, "reject");
  }
  const outcome = chosenOptionId ? { outcome: "selected", optionId: chosenOptionId } : { outcome: "cancelled" };
  if (child.stdin && !child.stdin.destroyed) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } })}
`);
  }
}
// hyper-plugins-harness-plugins/harnesses/codex/src/app-server-bridge.ts
import { spawn as spawn2 } from "node:child_process";
import { createInterface as createInterface2 } from "node:readline";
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
async function connectCodexAppServer(options) {
  const cwd = options.cwd ?? process.cwd();
  const approve = options.approve ?? "ask";
  const log = options.log ?? ((line) => process.stderr.write(`[hyper-codex] ${line}
`));
  const command = options.command ?? ["codex", "app-server"];
  const [prog, ...progArgs] = command;
  if (!prog) {
    throw new Error("Codex app-server command cannot be empty");
  }
  const child = spawn2(prog, progArgs, {
    cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"]
  });
  if (child.stderr) {
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  }
  let nextRpcId = 1;
  const pendingRpc = new Map;
  let threadId = null;
  let activeTurnId = null;
  let activeHyperTurn = null;
  const sendToCodex = (msg) => {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify(msg)}
`);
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
    const params = msg.params ?? {};
    if (method === "item/started" && activeHyperTurn) {
      const item = params.item ?? {};
      const itemId = String(item.id ?? `item-${Date.now()}`);
      const itemType = String(item.type ?? "other");
      if (itemType === "agentMessage" || itemType === "userMessage")
        return;
      const acpId = activeHyperTurn.context.emitToolStart(describeCodexItem(item), classifyCodexItemKind(itemType), itemId);
      activeHyperTurn.items.set(itemId, acpId);
      return;
    }
    if (method === "item/completed" && activeHyperTurn) {
      const item = params.item ?? {};
      const itemId = String(item.id ?? "");
      const itemType = String(item.type ?? "");
      if (itemType === "agentMessage") {
        const text = typeof item.text === "string" ? item.text : Array.isArray(item.content) ? item.content.map((c) => c.text ?? "").join("") : "";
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
        activeHyperTurn.context.emitAnswer(delta);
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
      } else {
        turn.resolve({
          answer: turn.textBuffer || "Done.",
          stopReason: "end_turn"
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
  const rl = createInterface2({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed)
      return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof msg.id === "number" && !msg.method) {
      const entry = pendingRpc.get(msg.id);
      if (!entry)
        return;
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
    clientInfo: { name: "hyper-codex-plugin", version: "0.1.0" }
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
    link: options.link,
    envToken: options.envToken ?? process.env.HYPER_AGENT_LINK_TOKEN,
    identity: {
      name: "codex",
      title: "Codex",
      version: "0.1.0",
      program: "codex"
    },
    cwd,
    approve,
    onReady: async ({ systemInstructions }) => {
      try {
        const res = await rpc("thread/start", {
          cwd,
          approvalPolicy: mapApproveToCodexPolicy(approve),
          model: options.model,
          developerInstructions: systemInstructions ?? undefined
        });
        threadId = res?.thread?.id ?? res?.threadId ?? null;
      } catch (err) {
        log(`Failed to start Codex thread: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    onCancel: async () => {
      if (threadId && activeTurnId) {
        try {
          await rpc("turn/interrupt", { threadId, turnId: activeTurnId });
        } catch {}
      }
    },
    onPrompt: async (turn) => {
      if (!threadId) {
        const res = await rpc("thread/start", {
          cwd,
          approvalPolicy: mapApproveToCodexPolicy(approve),
          model: options.model,
          developerInstructions: turn.systemInstructions ?? undefined
        });
        threadId = res?.thread?.id ?? res?.threadId ?? "default";
      }
      return await new Promise((resolve, reject) => {
        activeHyperTurn = {
          context: turn,
          resolve,
          reject,
          items: new Map,
          textBuffer: ""
        };
        turn.signal.addEventListener("abort", () => {
          if (threadId && activeTurnId) {
            rpc("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
          }
        }, { once: true });
        rpc("turn/start", {
          threadId,
          input: [{ type: "text", text: turn.prompt }]
        }).then((res) => {
          const r = res;
          activeTurnId = r?.turn?.id ?? r?.turnId ?? null;
        }).catch((err) => {
          if (activeHyperTurn?.context === turn) {
            activeHyperTurn = null;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
    }
  });
  session.on("close", () => cleanup(0));
  child.on("exit", (code) => {
    session.disconnect(code ?? 0);
    cleanup(code ?? 0);
  });
  child.on("error", (err) => {
    log(`codex app-server error: ${err.message}`);
    session.disconnect(1);
    cleanup(1);
  });
  return {
    session,
    done,
    close: () => {
      session.disconnect(0);
      cleanup(0);
    }
  };
}
async function connectCodexAcp(options) {
  return await runAcpRelay({
    link: options.link,
    envToken: options.envToken ?? process.env.HYPER_AGENT_LINK_TOKEN,
    command: [options.binary ?? "codex-acp"],
    agentName: "codex",
    cwd: options.cwd,
    approve: options.approve
  });
}

// hyper-plugins-harness-plugins/harnesses/codex/src/cli.ts
function usage() {
  return [
    "hyper-codex — connect OpenAI Codex CLI to live Hyper video calls",
    "",
    "Usage:",
    "  hyper-codex connect [--approve ask|all|reject] [--cwd <dir>] [--model <id>] [--acp] [pairing-code|url] [token]"
  ].join(`
`);
}
async function main(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    process.stderr.write(`${usage()}
`);
    return 0;
  }
  if (sub !== "connect") {
    throw new Error(`Unknown subcommand "${sub}".

${usage()}`);
  }
  let approve = "ask";
  let cwd = process.cwd();
  let model;
  let urlFlag;
  let tokenFlag;
  let useAcp = false;
  const positional = [];
  for (let i = 0;i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--approve") {
      const val = rest[++i];
      if (val === "ask" || val === "all" || val === "reject")
        approve = val;
      else
        throw new Error(`Invalid --approve "${val ?? ""}"`);
    } else if (arg.startsWith("--approve=")) {
      const val = arg.slice("--approve=".length);
      if (val === "ask" || val === "all" || val === "reject")
        approve = val;
      else
        throw new Error(`Invalid --approve "${val}"`);
    } else if (arg === "--cwd") {
      cwd = rest[++i] ?? cwd;
    } else if (arg.startsWith("--cwd=")) {
      cwd = arg.slice("--cwd=".length) || cwd;
    } else if (arg === "--model") {
      model = rest[++i];
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--url") {
      urlFlag = rest[++i];
    } else if (arg.startsWith("--url=")) {
      urlFlag = arg.slice("--url=".length);
    } else if (arg === "--token") {
      tokenFlag = rest[++i];
    } else if (arg.startsWith("--token=")) {
      tokenFlag = arg.slice("--token=".length);
    } else if (arg === "--acp") {
      useAcp = true;
    } else {
      positional.push(arg);
    }
  }
  let linkPrimary = urlFlag ?? positional[0];
  let linkToken = tokenFlag ?? (urlFlag ? positional[0] : positional[1]);
  if (!linkPrimary) {
    const approved = await requestZeroArgCallJoin({
      agentName: "Codex",
      vendor: "openai",
      cwd,
      onStatus: (msg) => process.stderr.write(`[hyper-codex] ${msg}
`)
    });
    linkPrimary = approved.url;
    linkToken = approved.token;
  }
  const link = linkToken ? `${linkPrimary} ${linkToken}` : linkPrimary;
  const envToken = tokenFlag ?? process.env.HYPER_AGENT_LINK_TOKEN;
  if (useAcp) {
    return await connectCodexAcp({ link, envToken, cwd, approve });
  }
  const running = await connectCodexAppServer({ link, envToken, cwd, approve, model });
  process.on("SIGINT", () => running.close());
  process.on("SIGTERM", () => running.close());
  return await running.done;
}
main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
