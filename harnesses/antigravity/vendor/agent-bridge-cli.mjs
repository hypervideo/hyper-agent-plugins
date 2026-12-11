#!/usr/bin/env node

// harnesses/agent-bridge/src/acp-relay.ts
import { spawn } from "node:child_process";
import { randomBytes as randomBytes2 } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// harnesses/agent-bridge/src/link.ts
import { EventEmitter as EventEmitter2 } from "node:events";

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

// harnesses/agent-bridge/src/pairing.ts
var PAIRING_PREFIX = "hyper_link_v1.";
function encodeBase64Url(text) {
  return Buffer.from(text, "utf8").toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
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
function encodePairingCode(credentials) {
  const url = assertValidLinkUrl(credentials.url);
  const token = credentials.token.trim();
  if (token.length === 0) {
    throw new Error("Hyper call link token must not be empty");
  }
  const payload = JSON.stringify({ t: token, u: url });
  return `${PAIRING_PREFIX}${encodeBase64Url(payload)}`;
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

// harnesses/agent-bridge/src/acp-relay.ts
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
  const socketPath = join(tmpdir(), `hyper-mcp-${process.pid}-${randomBytes2(6).toString("hex")}.sock`);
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
async function runMcpSocketProxy(socketPath) {
  return await new Promise((resolve, reject) => {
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

// harnesses/agent-bridge/src/mcp-server.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { createInterface as createInterface2 } from "node:readline";

// harnesses/agent-bridge/src/session.ts
import { randomUUID } from "node:crypto";
import { EventEmitter as EventEmitter3 } from "node:events";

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

class HyperMcpServer {
  options;
  input;
  output;
  log;
  session = null;
  remoteTools = [];
  pendingTurns = new Map;
  unconsumedTurnIds = [];
  waiters = [];
  rl = null;
  constructor(options) {
    this.options = options;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.log = options.log ?? ((line) => process.stderr.write(`[hyper-mcp] ${line}
`));
  }
  start() {
    this.rl = createInterface2({
      input: this.input,
      crlfDelay: Infinity
    });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed)
        return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        this.log(`Ignoring invalid JSON-RPC line: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      this.handleMessage(msg);
    });
    this.rl.on("close", () => {
      this.close();
    });
  }
  close() {
    this.cleanupSession("MCP server closed");
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }
  async joinCall(args) {
    this.cleanupSession("Replaced by new Hyper call connection");
    let readyResolve;
    let readyReject;
    const readyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const session = await HyperCallSession.connect({
      link: args.link,
      envToken: args.token ?? process.env.HYPER_AGENT_LINK_TOKEN,
      identity: this.options.identity,
      cwd: args.cwd ?? this.options.defaultCwd ?? process.cwd(),
      approve: args.approve ?? this.options.defaultApprove ?? "ask",
      onReady: (info) => {
        this.remoteTools = info.tools.filter((t) => !BUILTIN_TOOL_NAMES.has(t.name));
        this.sendNotification("notifications/tools/list_changed", {});
        readyResolve(info);
      },
      onPrompt: (turn) => this.handleIncomingTurn(turn),
      onCancel: (sessionId) => {
        if (this.options.mode === "claude-channel") {
          this.sendNotification("notifications/claude/channel", {
            content: "A participant asked you to stop the current Hyper call request. Halt work on the active turn.",
            meta: {
              session_id: sessionId,
              type: "cancel"
            }
          });
        }
      }
    });
    this.session = session;
    session.on("close", (_code, reason) => {
      readyReject(new Error(`Call closed before ready: ${reason || "disconnected"}`));
      if (this.session === session) {
        this.cleanupSession(reason || "Call closed", false);
        this.sendNotification("notifications/tools/list_changed", {});
        if (this.options.mode === "claude-channel") {
          this.sendNotification("notifications/claude/channel", {
            content: `Disconnected from Hyper call (${reason || "session ended"}).`,
            meta: { type: "disconnected" }
          });
        }
      }
    });
    const timeout = new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 15000);
      t.unref?.();
    });
    const ready = await Promise.race([readyPromise, timeout]);
    return {
      sessionId: ready?.sessionId ?? session.currentSessionId,
      systemInstructions: ready?.systemInstructions ?? session.instructions,
      meetingTools: this.remoteTools.map((t) => t.name)
    };
  }
  handleIncomingTurn(context) {
    const turnId = `turn-${randomUUID2().slice(0, 8)}`;
    return new Promise((resolve, reject) => {
      const pending = {
        turnId,
        context,
        receivedAt: new Date().toISOString(),
        resolve,
        reject,
        activeTools: new Map
      };
      this.pendingTurns.set(turnId, pending);
      const onAbort = () => {
        if (this.pendingTurns.delete(turnId)) {
          this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
          reject(new Error("Cancelled by call participant"));
        }
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(pending);
      } else {
        this.unconsumedTurnIds.push(turnId);
      }
      if (this.options.mode === "claude-channel") {
        this.sendNotification("notifications/claude/channel", {
          content: context.prompt,
          meta: {
            turn_id: turnId,
            session_id: context.sessionId,
            type: "prompt"
          }
        });
      }
    });
  }
  cleanupSession(reason, disconnect = true) {
    const session = this.session;
    this.session = null;
    this.remoteTools = [];
    for (const [, pending] of this.pendingTurns) {
      pending.reject(new Error(reason));
    }
    this.pendingTurns.clear();
    this.unconsumedTurnIds = [];
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    if (disconnect && session) {
      session.disconnect(0);
    }
  }
  write(msg) {
    this.output.write(`${JSON.stringify(msg)}
`);
  }
  sendResult(id, result) {
    this.write({ jsonrpc: "2.0", id, result });
  }
  sendError(id, code, message) {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }
  sendNotification(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }
  buildInstructions() {
    if (this.options.mode === "claude-channel") {
      return [
        "Hyper Call Channel is active.",
        "To connect to a live meeting, call `hyper_call_join` with the pairing code (`hyper_link_v1...`) from the Hyper 'Connect local agent' dialog.",
        'Incoming spoken requests from call participants arrive as `<channel source="hyper" turn_id="...">` events.',
        "When a request arrives:",
        "1. Do the requested work locally and/or with the meeting's `hyper-call` tools (`post_chat`, open-canvas tools, etc.).",
        "2. Optionally report milestones with `hyper_call_report_tool` so participants see live progress.",
        "3. ALWAYS finish by calling `hyper_call_reply` with the `turn_id` and a concise, conversational plain-text `answer`.",
        "When done with the call, call `hyper_call_leave`."
      ].join(`
`);
    }
    return [
      "Hyper Call MCP bridge.",
      "Call `hyper_call_join` with a pairing code (`hyper_link_v1...`) to connect to a live Hyper call.",
      "Call `hyper_call_wait_for_request` to receive spoken requests from participants, use `hyper_call_report_tool` for live progress and `hyper_call_tool` (or the proxied meeting tools) for meeting actions like `post_chat` or open-canvas edits, and finish each request with `hyper_call_reply`."
    ].join(`
`);
  }
  async handleMessage(msg) {
    const { id, method, params } = msg;
    if (!method)
      return;
    if (method === "initialize" && id !== undefined) {
      const capabilities = {
        tools: { listChanged: true }
      };
      if (this.options.mode === "claude-channel") {
        capabilities.experimental = { "claude/channel": {} };
      }
      this.sendResult(id, {
        protocolVersion: "2024-11-05",
        capabilities,
        serverInfo: {
          name: this.options.serverName ?? "hyper",
          version: this.options.serverVersion ?? "0.1.0"
        },
        instructions: this.buildInstructions()
      });
      return;
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }
    if (method === "ping" && id !== undefined) {
      this.sendResult(id, {});
      return;
    }
    if (method === "tools/list" && id !== undefined) {
      this.sendResult(id, {
        tools: [...BUILTIN_TOOLS, ...this.remoteTools]
      });
      return;
    }
    if (method === "tools/call" && id !== undefined) {
      const name = typeof params?.name === "string" ? params.name : "";
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      try {
        const result = await this.dispatchTool(name, args);
        this.sendResult(id, result);
      } catch (err) {
        this.sendResult(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err)
            }
          ]
        });
      }
      return;
    }
    if (id !== undefined) {
      this.sendError(id, -32601, `Method not found: ${method}`);
    }
  }
  isConnected() {
    return this.session !== null && this.session.phase !== "closed";
  }
  resolveActiveTurn(turnId) {
    if (typeof turnId === "string" && turnId.trim()) {
      return this.pendingTurns.get(turnId.trim()) ?? null;
    }
    const first = this.pendingTurns.values().next();
    return first.done ? null : first.value;
  }
  async dispatchTool(name, args) {
    switch (name) {
      case "hyper_call_join": {
        const link = typeof args.link === "string" ? args.link : "";
        if (!link.trim()) {
          throw new Error("`link` is required (paste the pairing code from Hyper's 'Connect local agent' dialog).");
        }
        const info = await this.joinCall({
          link,
          token: typeof args.token === "string" ? args.token : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          approve: args.approve === "ask" || args.approve === "all" || args.approve === "reject" ? args.approve : undefined
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                connected: true,
                sessionId: info.sessionId,
                meetingTools: info.meetingTools,
                systemInstructions: info.systemInstructions
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_status": {
        const pending = [...this.pendingTurns.values()].map((t) => ({
          turn_id: t.turnId,
          received_at: t.receivedAt,
          prompt_preview: t.context.prompt.slice(0, 200)
        }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                connected: this.session !== null && this.session.phase !== "closed",
                phase: this.session?.phase ?? "closed",
                sessionId: this.session?.currentSessionId ?? null,
                pendingTurns: pending,
                meetingTools: this.remoteTools.map((t) => t.name)
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_wait_for_request": {
        if (!this.session || this.session.phase === "closed") {
          throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
        }
        const rawTimeout = typeof args.timeout_ms === "number" ? args.timeout_ms : 30000;
        const timeoutMs = Math.max(100, Math.min(120000, rawTimeout));
        while (this.unconsumedTurnIds.length > 0) {
          const nextId = this.unconsumedTurnIds.shift();
          const turn = this.pendingTurns.get(nextId);
          if (turn) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    has_request: true,
                    turn_id: turn.turnId,
                    session_id: turn.context.sessionId,
                    prompt: turn.context.prompt
                  }, null, 2)
                }
              ]
            };
          }
        }
        const awaited = await new Promise((resolve) => {
          const waiter = {
            resolve,
            timer: setTimeout(() => {
              this.waiters = this.waiters.filter((w) => w !== waiter);
              resolve(null);
            }, timeoutMs)
          };
          waiter.timer.unref?.();
          this.waiters.push(waiter);
        });
        if (!awaited) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  has_request: false,
                  connected: this.isConnected()
                })
              }
            ]
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                has_request: true,
                turn_id: awaited.turnId,
                session_id: awaited.context.sessionId,
                prompt: awaited.context.prompt
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_report_tool": {
        const turn = this.resolveActiveTurn(args.turn_id);
        if (!turn) {
          throw new Error("No active Hyper call turn to report tool progress against.");
        }
        const status = args.status;
        const title = typeof args.title === "string" ? args.title : undefined;
        const kind = typeof args.kind === "string" ? args.kind : "other";
        let toolCallId = typeof args.tool_call_id === "string" ? args.tool_call_id : undefined;
        if (status === "in_progress" && (!toolCallId || !turn.activeTools.has(toolCallId))) {
          toolCallId = turn.context.emitToolStart(title ?? "Working", kind, toolCallId);
          turn.activeTools.set(toolCallId, title ?? "Working");
        } else {
          const resolvedId = toolCallId ?? [...turn.activeTools.keys()].at(-1) ?? `tool-${randomUUID2().slice(0, 8)}`;
          turn.context.emitToolUpdate(resolvedId, status, title);
          if (status === "completed" || status === "failed") {
            turn.activeTools.delete(resolvedId);
          }
          toolCallId = resolvedId;
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, tool_call_id: toolCallId, status })
            }
          ]
        };
      }
      case "hyper_call_reply": {
        const rawAnswer = typeof args.answer === "string" ? args.answer : typeof args.text === "string" ? args.text : "";
        if (!rawAnswer.trim()) {
          throw new Error("`answer` must be a non-empty string.");
        }
        const answer = rawAnswer;
        const turn = this.resolveActiveTurn(args.turn_id);
        if (!turn) {
          throw new Error("No active Hyper call turn is waiting for a reply.");
        }
        this.pendingTurns.delete(turn.turnId);
        this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turn.turnId);
        turn.resolve(answer);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, turn_id: turn.turnId })
            }
          ]
        };
      }
      case "hyper_call_tool": {
        if (!this.session || this.session.phase === "closed") {
          throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
        }
        const toolName = typeof args.name === "string" ? args.name : "";
        if (!toolName) {
          throw new Error("`name` is required.");
        }
        const toolArgs = args.arguments && typeof args.arguments === "object" ? args.arguments : {};
        const result = await this.session.callMeetingTool(toolName, toolArgs);
        return {
          content: [...result.content],
          isError: result.isError,
          structuredContent: result.structuredContent
        };
      }
      case "hyper_call_leave": {
        this.cleanupSession("Left call by user request");
        this.sendNotification("notifications/tools/list_changed", {});
        return {
          content: [{ type: "text", text: JSON.stringify({ disconnected: true }) }]
        };
      }
      default: {
        if (!this.session || this.session.phase === "closed") {
          throw new Error(`Unknown tool "${name}" (not connected to a Hyper call).`);
        }
        const result = await this.session.callMeetingTool(name, args);
        return {
          content: [...result.content],
          isError: result.isError,
          structuredContent: result.structuredContent
        };
      }
    }
  }
}

// harnesses/agent-bridge/src/cli.ts
function usage() {
  return [
    "hyper-agent — connect coding-agent harnesses to live Hyper video calls",
    "",
    "Usage:",
    "  hyper-agent claude-channel [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]",
    "  hyper-agent mcp-server     [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]",
    "  hyper-agent connect        [--approve ask|all|reject] [--cwd <dir>] [--agent <name>] <pairing-code|url> [token] -- <acp-cmd...>",
    "  hyper-agent mcp            --socket <path>",
    "  hyper-agent encode-code    <url> <token>"
  ].join(`
`);
}
function parseApprove(raw) {
  if (!raw || raw === "ask")
    return "ask";
  if (raw === "all" || raw === "reject")
    return raw;
  throw new Error(`Invalid --approve value "${raw}". Expected ask, all, or reject.`);
}
async function main(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    process.stderr.write(`${usage()}
`);
    return 0;
  }
  if (sub === "encode-code") {
    const [url, token] = rest;
    if (!url || !token) {
      throw new Error("Usage: hyper-agent encode-code <url> <token>");
    }
    process.stdout.write(`${encodePairingCode({ url, token })}
`);
    return 0;
  }
  if (sub === "mcp") {
    let socketPath;
    for (let i = 0;i < rest.length; i++) {
      if (rest[i] === "--socket") {
        socketPath = rest[++i];
      }
    }
    if (!socketPath) {
      throw new Error("Usage: hyper-agent mcp --socket <path>");
    }
    return await runMcpSocketProxy(socketPath);
  }
  if (sub === "claude-channel" || sub === "mcp-server") {
    let approve = "ask";
    let cwd = process.cwd();
    let name = sub === "claude-channel" ? "claude-code" : "hyper-mcp-agent";
    let title = sub === "claude-channel" ? "Claude Code" : "Hyper Agent";
    let program = sub === "claude-channel" ? "claude" : "agent";
    for (let i = 0;i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--approve")
        approve = parseApprove(rest[++i]);
      else if (arg === "--cwd")
        cwd = rest[++i] ?? cwd;
      else if (arg === "--name")
        name = rest[++i] ?? name;
      else if (arg === "--title")
        title = rest[++i] ?? title;
      else if (arg === "--program")
        program = rest[++i] ?? program;
    }
    const server = new HyperMcpServer({
      mode: sub === "claude-channel" ? "claude-channel" : "standard",
      identity: {
        name,
        title,
        version: "0.1.0",
        program
      },
      defaultCwd: cwd,
      defaultApprove: approve
    });
    server.start();
    const envLink = process.env.HYPER_AGENT_LINK ?? process.env.HYPER_AGENT_LINK_URL;
    if (envLink) {
      try {
        await server.joinCall({
          link: envLink,
          token: process.env.HYPER_AGENT_LINK_TOKEN,
          cwd,
          approve
        });
      } catch (err) {
        process.stderr.write(`[hyper-agent] Auto-join failed: ${err instanceof Error ? err.message : String(err)}
`);
      }
    }
    await new Promise((resolve) => {
      process.stdin.on("end", resolve);
      process.on("SIGINT", () => {
        server.close();
        resolve();
      });
      process.on("SIGTERM", () => {
        server.close();
        resolve();
      });
    });
    return 0;
  }
  if (sub === "connect") {
    let approve = "ask";
    let cwd = process.cwd();
    let agentName;
    let urlFlag;
    let tokenFlag;
    const positional = [];
    let command = [];
    for (let i = 0;i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--") {
        command = rest.slice(i + 1);
        break;
      }
      if (arg === "--approve")
        approve = parseApprove(rest[++i]);
      else if (arg.startsWith("--approve="))
        approve = parseApprove(arg.slice("--approve=".length));
      else if (arg === "--cwd")
        cwd = rest[++i] ?? cwd;
      else if (arg.startsWith("--cwd="))
        cwd = arg.slice("--cwd=".length) || cwd;
      else if (arg === "--agent")
        agentName = rest[++i];
      else if (arg.startsWith("--agent="))
        agentName = arg.slice("--agent=".length);
      else if (arg === "--url")
        urlFlag = rest[++i];
      else if (arg.startsWith("--url="))
        urlFlag = arg.slice("--url=".length);
      else if (arg === "--token")
        tokenFlag = rest[++i];
      else if (arg.startsWith("--token="))
        tokenFlag = arg.slice("--token=".length);
      else
        positional.push(arg);
    }
    const linkPrimary = urlFlag ?? positional[0];
    const linkToken = tokenFlag ?? (urlFlag ? positional[0] : positional[1]);
    if (!linkPrimary || command.length === 0) {
      throw new Error("Usage: hyper-agent connect [--approve ask|all|reject] [--cwd <dir>] [--url <url>] <pairing-code|url> [token] -- <acp-cmd...>");
    }
    const linkInput = linkToken ? `${linkPrimary} ${linkToken}` : linkPrimary;
    return await runAcpRelay({
      link: linkInput,
      envToken: tokenFlag ?? process.env.HYPER_AGENT_LINK_TOKEN,
      command,
      agentName,
      cwd,
      approve
    });
  }
  throw new Error(`Unknown subcommand "${sub}".

${usage()}`);
}
main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
