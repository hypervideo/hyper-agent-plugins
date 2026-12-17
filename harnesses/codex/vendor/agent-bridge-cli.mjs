#!/usr/bin/env node

// harnesses/agent-bridge/dist/cli.js
import { spawn as spawn3 } from "node:child_process";

// harnesses/agent-bridge/dist/auth.js
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
var DEFAULT_HYPER_API_URL = "https://api.prod.hyper.video";
var DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
var AGENT_OAUTH_SCOPES = "workspaces:read meetings:read meetings:write";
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
function saveStoredAuth(auth, authPath = defaultAuthFilePath()) {
  mkdirSync(dirname(authPath), { recursive: true, mode: 448 });
  writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}
`, {
    encoding: "utf8",
    mode: 384
  });
}
function resolveHyperAccessToken(options) {
  const stored = loadStoredAuth(options?.authPath);
  const envToken = process.env.HYPER_ACCESS_TOKEN?.trim();
  const accessToken = envToken || stored?.accessToken;
  if (!accessToken)
    return null;
  if (!envToken && stored && stored.expiresAtMs <= Date.now()) {
    return null;
  }
  const apiUrl = normalizeOrigin(options?.apiUrl ?? process.env.HYPER_API_URL ?? stored?.apiUrl ?? DEFAULT_HYPER_API_URL);
  return { apiUrl, accessToken };
}
async function discoverAuthOrigin(apiUrl) {
  const origin = normalizeOrigin(apiUrl);
  try {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
      headers: { accept: "application/json" }
    });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.authorization_servers) && typeof json.authorization_servers[0] === "string") {
        return normalizeOrigin(json.authorization_servers[0]);
      }
    }
  } catch {}
  const parsed = new URL(origin);
  if (parsed.hostname.startsWith("api-")) {
    parsed.hostname = `auth-${parsed.hostname.slice("api-".length)}`;
    return parsed.origin;
  }
  if (parsed.hostname.startsWith("api.")) {
    parsed.hostname = `auth.${parsed.hostname.slice("api.".length)}`;
    return parsed.origin;
  }
  return origin;
}
async function registerClient(authUrl) {
  const res = await fetch(`${normalizeOrigin(authUrl)}/v1/auth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Hyper Agent Plugin",
      redirect_uris: ["http://127.0.0.1/callback"]
    })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OAuth client registration failed (${res.status}): ${text}`);
  }
  const json = await res.json();
  if (typeof json.client_id !== "string" || !json.client_id) {
    throw new Error("OAuth client registration returned no client_id.");
  }
  return json.client_id;
}
async function startDeviceLogin(options) {
  const apiUrl = normalizeOrigin(options?.apiUrl ?? process.env.HYPER_API_URL ?? DEFAULT_HYPER_API_URL);
  const authUrl = options?.authUrl ? normalizeOrigin(options.authUrl) : process.env.HYPER_AUTH_URL ? normalizeOrigin(process.env.HYPER_AUTH_URL) : await discoverAuthOrigin(apiUrl);
  const existing = loadStoredAuth(options?.authPath);
  const clientId = existing && existing.authUrl === authUrl && existing.clientId ? existing.clientId : await registerClient(authUrl);
  const form = new URLSearchParams({
    client_id: clientId,
    resource: `${apiUrl}/mcp`,
    scope: AGENT_OAUTH_SCOPES
  });
  const res = await fetch(`${authUrl}/v1/auth/mcp/device/code`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json"
    },
    body: form.toString()
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Device login start failed (${res.status}): ${String(json.error_description ?? json.error ?? res.statusText)}`);
  }
  return {
    apiUrl,
    authUrl,
    clientId,
    deviceCode: String(json.device_code ?? ""),
    userCode: String(json.user_code ?? ""),
    verificationUri: String(json.verification_uri ?? ""),
    verificationUriComplete: String(json.verification_uri_complete ?? json.verification_uri ?? ""),
    intervalSeconds: typeof json.interval === "number" && json.interval >= 1 ? json.interval : 5,
    expiresInSeconds: typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 600
  };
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
async function pollDeviceLogin(start, options) {
  let intervalMs = Math.max(1000, start.intervalSeconds * 1000);
  const deadline = Date.now() + start.expiresInSeconds * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalMs, options?.signal);
    const form = new URLSearchParams({
      grant_type: DEVICE_GRANT_TYPE,
      client_id: start.clientId,
      device_code: start.deviceCode
    });
    const res = await fetch(`${start.authUrl}/v1/auth/mcp/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json"
      },
      body: form.toString()
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && typeof json.access_token === "string") {
      const expiresIn = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
      const stored = {
        apiUrl: start.apiUrl,
        authUrl: start.authUrl,
        clientId: start.clientId,
        accessToken: json.access_token,
        expiresAtMs: Date.now() + expiresIn * 1000
      };
      saveStoredAuth(stored, options?.authPath);
      return stored;
    }
    const err = typeof json.error === "string" ? json.error : "";
    if (err === "authorization_pending") {
      continue;
    }
    if (err === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (err === "access_denied") {
      throw new Error("Sign-in was denied in the browser.");
    }
    if (err === "expired_token") {
      throw new Error("Device sign-in code expired. Please run login again.");
    }
    throw new Error(`Device token exchange failed (${res.status}): ${String(json.error_description ?? err ?? res.statusText)}`);
  }
  throw new Error("Device sign-in timed out before approval.");
}
async function listActiveCallSessions(options) {
  const creds = resolveHyperAccessToken(options);
  if (!creds) {
    throw new Error("Not signed in to Hyper yet. Call `hyper_call_login` (or run `hyper-headless-cli login`) first.");
  }
  const url = new URL(`${creds.apiUrl}/v1/agent/sessions/active`);
  if (options?.meetingCode?.trim()) {
    url.searchParams.set("meetingCode", options.meetingCode.trim());
  }
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${creds.accessToken}`,
      accept: "application/json"
    }
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.message ?? json.error ?? `Failed to list active sessions (${res.status})`);
  }
  return Array.isArray(json.sessions) ? json.sessions : [];
}

// harnesses/agent-bridge/dist/headless-cli.js
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
import { createInterface } from "node:readline";

// harnesses/agent-bridge/dist/protocol.js
function parseBridgeEvent(raw) {
  const trimmed = raw.trim();
  if (!trimmed)
    return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null)
    return null;
  const obj = parsed;
  switch (obj.type) {
    case "ready":
      if (typeof obj.session_id !== "string" || typeof obj.meeting_code !== "string" || typeof obj.participant_id !== "string") {
        return null;
      }
      return parsed;
    case "state":
      if (typeof obj.state !== "string" || typeof obj.name !== "string") {
        return null;
      }
      return parsed;
    case "task_received":
      if (typeof obj.task_id !== "string" || typeof obj.request !== "string" || typeof obj.speaker !== "string") {
        return null;
      }
      return parsed;
    case "transcript":
      if (typeof obj.text !== "string" || typeof obj.speaker !== "string") {
        return null;
      }
      return parsed;
    case "error":
      if (typeof obj.message !== "string")
        return null;
      return parsed;
    case "ended":
      if (typeof obj.reason !== "string")
        return null;
      return parsed;
    default:
      return null;
  }
}
function serializeBridgeCommand(command) {
  return JSON.stringify(command);
}

// harnesses/agent-bridge/dist/headless-cli.js
function resolveHeadlessCliBinary(explicit) {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  const envBin = process.env.HYPER_HEADLESS_CLI_BIN?.trim();
  if (envBin) {
    return envBin;
  }
  const homeBin = join2(homedir2(), ".hyper", "bin", "hyper-headless-cli");
  if (existsSync(homeBin)) {
    return homeBin;
  }
  return "hyper-headless-cli";
}
function buildHeadlessCliJoinArgs(options) {
  const args = [];
  if (options.configPath?.trim()) {
    args.push("--config", options.configPath.trim());
  }
  if (options.authPath?.trim()) {
    args.push("--auth-file", options.authPath.trim());
  }
  args.push("join", "--stdio-bridge", "--shutdown-on-stdin-close");
  if (options.apiUrl?.trim()) {
    args.push("--api-url", options.apiUrl.trim());
  }
  if (options.sessionId?.trim()) {
    args.push("--session-id", options.sessionId.trim());
  }
  if (options.meetingCode?.trim()) {
    args.push("--meeting-code", options.meetingCode.trim());
  }
  if (options.displayName?.trim()) {
    args.push("--name", options.displayName.trim());
  }
  if (options.voiceProvider) {
    args.push("--voice-provider", options.voiceProvider);
  }
  for (const wake of options.wakeNames ?? []) {
    if (wake.trim()) {
      args.push("--wake-name", wake.trim());
    }
  }
  return args;
}

class HyperHeadlessProcess extends EventEmitter {
  child;
  closed = false;
  stderrTail = [];
  constructor(child, onStderr) {
    super();
    this.child = child;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const event = parseBridgeEvent(line);
      if (!event) {
        return;
      }
      this.emit("event", event);
      this.emit(event.type, event);
    });
    if (child.stderr) {
      const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
      errRl.on("line", (line) => {
        if (!line.trim())
          return;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 25) {
          this.stderrTail.shift();
        }
        onStderr?.(line);
      });
    }
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        this.emit("error", new Error(`Failed to spawn \`hyper-headless-cli\` (${err.path ?? "ENOENT"}). Install it into ~/.hyper/bin/hyper-headless-cli or set HYPER_HEADLESS_CLI_BIN.`));
      } else {
        this.emit("error", err);
      }
    });
    child.on("exit", (code, signal) => {
      if (this.closed)
        return;
      this.closed = true;
      const reason = signal ? `signal:${signal}` : code === 0 || code === null ? "exited" : this.stderrTail.at(-1) ?? `exit_code:${code}`;
      this.emit("close", code ?? 0, reason);
    });
  }
  static spawn(options = {}) {
    let bin;
    let args;
    if (options.command && options.command.length > 0) {
      const [prog, ...rest] = options.command;
      bin = prog;
      args = [...rest, ...buildHeadlessCliJoinArgs(options)];
    } else {
      bin = resolveHeadlessCliBinary(options.cliBin);
      args = buildHeadlessCliJoinArgs(options);
    }
    const validCwd = options.cwd && existsSync(options.cwd) ? options.cwd : undefined;
    const child = spawn(bin, args, {
      ...validCwd ? { cwd: validCwd } : {},
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    return new HyperHeadlessProcess(child, options.onStderr);
  }
  get isOpen() {
    return !this.closed && !this.child.killed && this.child.exitCode === null;
  }
  get lastStderr() {
    return this.stderrTail.join(`
`);
  }
  send(command) {
    if (!this.isOpen || !this.child.stdin || this.child.stdin.destroyed) {
      return;
    }
    this.child.stdin.write(`${serializeBridgeCommand(command)}
`);
  }
  sendProgress(taskId, step) {
    this.send({ type: "task_progress", task_id: taskId, step });
  }
  sendReply(taskId, spokenSummary, tileSummary) {
    this.send({
      type: "task_reply",
      task_id: taskId,
      spoken_summary: spokenSummary,
      ...tileSummary ? { tile_summary: tileSummary } : {}
    });
  }
  sendFailed(taskId, error) {
    this.send({ type: "task_failed", task_id: taskId, error });
  }
  sendSay(text) {
    this.send({ type: "say", text });
  }
  setName(name, wakeNames) {
    this.send({
      type: "set_name",
      name,
      ...wakeNames ? { wake_names: wakeNames } : {}
    });
  }
  leave() {
    if (this.closed)
      return;
    try {
      this.send({ type: "leave" });
      this.child.stdin?.end();
    } catch {}
    const timer = setTimeout(() => {
      if (!this.closed && this.child.exitCode === null) {
        this.child.kill("SIGTERM");
      }
    }, 2500);
    timer.unref?.();
  }
}

// harnesses/agent-bridge/dist/mcp-server.js
import { spawn as spawn2 } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync as readFileSync2, readSync, statSync } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3, resolve } from "node:path";
import { createInterface as createInterface2 } from "node:readline";

// harnesses/agent-bridge/dist/session.js
import { randomUUID } from "node:crypto";
import { EventEmitter as EventEmitter2 } from "node:events";

// harnesses/agent-bridge/dist/hyper-mcp-client.js
function parseSseJsonMessages(raw) {
  const results = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    const joined = dataLines.join(`
`).trim();
    if (!joined)
      continue;
    try {
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === "object") {
        results.push(parsed);
      }
    } catch {}
  }
  return results;
}

class HyperLiteMcpClient {
  url;
  accessToken;
  clientName;
  clientVersion;
  fetchImpl;
  sessionId = null;
  nextId = 1;
  initialized = false;
  cachedTools = null;
  constructor(options) {
    this.url = options.url;
    this.accessToken = options.accessToken;
    this.clientName = options.clientName ?? "hyper-agent-plugin";
    this.clientVersion = options.clientVersion ?? "0.2.0";
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }
  get mcpUrl() {
    return this.url;
  }
  async postRpc(body, expectResponse) {
    const headers = {
      authorization: `Bearer ${this.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) {
      this.sessionId = sid;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyper MCP HTTP ${res.status}: ${text || res.statusText}`);
    }
    if (!expectResponse || res.status === 202 || res.status === 204) {
      return null;
    }
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const raw = await res.text();
    if (!raw.trim()) {
      return null;
    }
    let message;
    if (contentType.includes("text/event-stream")) {
      const events = parseSseJsonMessages(raw);
      message = events.find((ev) => ev.id === body.id) ?? events.find((ev) => ("result" in ev) || ("error" in ev));
    } else {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        message = parsed.find((m) => m.id === body.id);
      } else if (parsed && typeof parsed === "object") {
        message = parsed;
      }
    }
    if (!message) {
      throw new Error("Hyper MCP returned no JSON-RPC response payload.");
    }
    if (message.error && typeof message.error === "object") {
      const err = message.error;
      throw new Error(`Hyper MCP error (${err.code ?? -32000}): ${err.message ?? "unknown"}`);
    }
    return message;
  }
  async initialize() {
    if (this.initialized)
      return;
    await this.postRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: {
          name: this.clientName,
          version: this.clientVersion
        }
      }
    }, true);
    await this.postRpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {}
    }, false);
    this.initialized = true;
  }
  async listTools(options) {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!options?.refresh && this.cachedTools !== null) {
      return this.cachedTools;
    }
    const msg = await this.postRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/list",
      params: {}
    }, true);
    const result = msg?.result;
    this.cachedTools = Array.isArray(result?.tools) ? result.tools : [];
    return this.cachedTools;
  }
  async callTool(name, args = {}) {
    if (!this.initialized) {
      await this.initialize();
    }
    const msg = await this.postRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args
      }
    }, true);
    const result = msg?.result;
    if (!result || !Array.isArray(result.content)) {
      return { content: [{ type: "text", text: JSON.stringify(result ?? {}) }] };
    }
    return result;
  }
  close() {
    this.initialized = false;
    this.cachedTools = null;
    this.sessionId = null;
  }
}

// harnesses/agent-bridge/dist/session.js
class HyperCallSession extends EventEmitter2 {
  proc;
  mcp;
  options;
  activeTurns = new Map;
  transcriptBuffer = [];
  _phase = "connecting";
  _readyInfo = null;
  _tileState = "idle";
  _listening = false;
  _listenMode = "manual";
  _wakeWordAvailable = false;
  _tasks = [];
  constructor(proc, mcp, options) {
    super();
    this.proc = proc;
    this.mcp = mcp;
    this.options = options;
    proc.on("state", (ev) => {
      this._tileState = ev.state;
      this._listening = ev.listening;
      this._listenMode = ev.listen_mode;
      this._wakeWordAvailable = ev.wake_word_available;
      this._tasks = ev.tasks;
      this.options.onState?.(ev);
      this.emit("state", ev);
    });
    proc.on("transcript", (ev) => {
      if (ev.is_final) {
        this.transcriptBuffer.push(ev);
        if (this.transcriptBuffer.length > 50) {
          this.transcriptBuffer.shift();
        }
      }
      this.options.onTranscript?.(ev);
      this.emit("transcript", ev);
    });
    proc.on("task_received", (ev) => {
      this.handleTask(ev);
    });
    proc.on("error", (err) => {
      const error = err instanceof Error ? err : typeof err === "object" && err !== null && ("message" in err) ? new Error(String(err.message)) : new Error(String(err));
      if (this.listenerCount("error") > 0) {
        this.emit("error", error);
      }
    });
    proc.on("close", (code, reason) => {
      this.setPhase("closed");
      for (const [, controller] of this.activeTurns) {
        controller.abort(new Error(`Hyper call ended: ${reason}`));
      }
      this.activeTurns.clear();
      this.mcp?.close();
      this.emit("close", code, reason);
    });
  }
  static async connect(options) {
    const cliOpts = {
      cliBin: options.cliBin,
      command: options.cliCommand,
      displayName: options.identity.title || options.identity.name,
      wakeNames: options.identity.wakeNames,
      apiUrl: options.apiUrl,
      sessionId: options.sessionId,
      meetingCode: options.meetingCode,
      configPath: options.configPath,
      authPath: options.authPath,
      voiceProvider: options.voiceProvider,
      cwd: options.cwd,
      onStderr: options.log
    };
    const proc = HyperHeadlessProcess.spawn(cliOpts);
    let mcpClient = null;
    if (options.mcpClient !== undefined) {
      mcpClient = options.mcpClient;
    } else {
      const creds = resolveHyperAccessToken({
        apiUrl: options.apiUrl,
        authPath: options.authPath
      });
      const token = options.accessToken ?? creds?.accessToken;
      const mcpUrl = options.mcpUrl ?? (creds ? `${creds.apiUrl}/mcp` : null);
      if (token && mcpUrl) {
        mcpClient = new HyperLiteMcpClient({
          url: mcpUrl,
          accessToken: token,
          clientName: options.identity.name,
          clientVersion: options.identity.version
        });
      }
    }
    const session = new HyperCallSession(proc, mcpClient, options);
    const readyEvent = await new Promise((resolve, reject) => {
      const timeoutMs = options.readyTimeoutMs ?? 30000;
      const timer = setTimeout(() => {
        cleanup();
        proc.leave();
        reject(new Error(`Timed out waiting for hyper-headless-cli to join call (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();
      const onReady = (ev) => {
        cleanup();
        resolve(ev);
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = (_code, reason) => {
        cleanup();
        reject(new Error(`hyper-headless-cli exited before joining call (${reason || proc.lastStderr || "unknown"})`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        proc.off("ready", onReady);
        proc.off("error", onError);
        proc.off("close", onClose);
      };
      proc.once("ready", onReady);
      proc.once("error", onError);
      proc.once("close", onClose);
    });
    let tools = [];
    if (mcpClient) {
      try {
        await mcpClient.initialize();
        tools = await mcpClient.listTools();
      } catch (err) {
        session.emit("warning", `Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const info = {
      sessionId: readyEvent.session_id,
      meetingCode: readyEvent.meeting_code,
      meetingName: readyEvent.meeting_name,
      participantId: readyEvent.participant_id,
      ownerUserPublicId: readyEvent.owner_user_public_id,
      voiceEnabled: readyEvent.voice_enabled,
      wakeWordAvailable: readyEvent.wake_word_available,
      mcpUrl: mcpClient?.mcpUrl ?? null,
      tools
    };
    session._readyInfo = info;
    session._wakeWordAvailable = readyEvent.wake_word_available;
    session._listenMode = readyEvent.wake_word_available ? "wakeWord" : "manual";
    session.setPhase("ready");
    session.emit("ready", info);
    await options.onReady?.(info);
    return session;
  }
  get phase() {
    return this._phase;
  }
  get readyInfo() {
    return this._readyInfo;
  }
  get currentSessionId() {
    return this._readyInfo?.sessionId ?? null;
  }
  get tileState() {
    return this._tileState;
  }
  get listening() {
    return this._listening;
  }
  get listenMode() {
    return this._listenMode;
  }
  get wakeWordAvailable() {
    return this._wakeWordAvailable;
  }
  get tasks() {
    return this._tasks;
  }
  get recentTranscript() {
    return this.transcriptBuffer;
  }
  say(text) {
    if (!text.trim())
      return;
    this.proc.sendSay(text.trim());
  }
  setName(name, wakeNames) {
    if (!name.trim())
      return;
    this.proc.setName(name.trim(), wakeNames);
  }
  reportProgress(taskId, step) {
    this.proc.sendProgress(taskId, step);
  }
  async listMeetingTools(refresh = false) {
    if (!this.mcp)
      return [];
    return await this.mcp.listTools({ refresh });
  }
  async callMeetingTool(name, args = {}) {
    if (!this.mcp) {
      throw new Error("Canonical Hyper MCP client is not configured (sign in with `hyper_call_login` first).");
    }
    return await this.mcp.callTool(name, args);
  }
  disconnect() {
    for (const [, controller] of this.activeTurns) {
      controller.abort(new Error("Disconnected by user"));
    }
    this.activeTurns.clear();
    this.mcp?.close();
    this.proc.leave();
    this.setPhase("closed");
  }
  setPhase(phase) {
    if (this._phase === phase)
      return;
    this._phase = phase;
    this.emit("phase", phase);
  }
  buildSystemInstructions() {
    const meetingName = this._readyInfo?.meetingName || this._readyInfo?.meetingCode || "Hyper call";
    const lines = [
      `You are connected to the live Hyper video call "${meetingName}" (session ${this._readyInfo?.sessionId ?? "active"}).`,
      "Keep spoken replies concise, direct, and conversational (1–3 sentences unless asked for detail).",
      "Only write to meeting chat when explicitly asked or when sharing links/code/structured output."
    ];
    if (this._readyInfo && !this._readyInfo.wakeWordAvailable) {
      lines.push("Room transcription is currently off; the agent tile is in manual Listen mode until a participant enables captions.");
    }
    return lines.join(" ");
  }
  async handleTask(ev) {
    const controller = new AbortController;
    this.activeTurns.set(ev.task_id, controller);
    this.setPhase("working");
    let answered = false;
    const emitProgress = (step) => {
      if (!step.trim() || controller.signal.aborted)
        return;
      this.proc.sendProgress(ev.task_id, step.trim());
    };
    const emitAnswer = (text, tileSummary) => {
      if (!text.trim() || answered || controller.signal.aborted)
        return;
      answered = true;
      this.proc.sendReply(ev.task_id, text.trim(), tileSummary);
    };
    const emitToolStart = (title, _kind = "other", toolCallId = `tool-${randomUUID().slice(0, 8)}`) => {
      emitProgress(title);
      return toolCallId;
    };
    const emitToolUpdate = (_toolCallId, status, title) => {
      if (title) {
        emitProgress(title);
      } else if (status === "failed") {
        emitProgress("Tool step failed");
      }
    };
    try {
      const promptText = ev.recent_transcript.trim() ? `${ev.speaker} asked: ${ev.request}

Recent transcript:
${ev.recent_transcript}` : `${ev.speaker} asked: ${ev.request}`;
      const raw = await this.options.onPrompt({
        taskId: ev.task_id,
        sessionId: this._readyInfo?.sessionId ?? "hyper",
        speakerId: ev.speaker_id,
        speaker: ev.speaker,
        prompt: promptText,
        recentTranscript: ev.recent_transcript,
        systemInstructions: this.buildSystemInstructions(),
        signal: controller.signal,
        emitProgress,
        emitAnswer,
        emitToolStart,
        emitToolUpdate,
        callMeetingTool: (name, args) => this.callMeetingTool(name, args),
        listMeetingTools: () => this.listMeetingTools()
      });
      if (controller.signal.aborted) {
        return;
      }
      if (typeof raw === "string") {
        if (raw.trim() && !answered) {
          emitAnswer(raw);
        }
      } else if (raw && typeof raw === "object") {
        if (raw.stopReason !== "cancelled" && raw.answer?.trim() && !answered) {
          emitAnswer(raw.answer, raw.tileSummary);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted && !answered) {
        const message = err instanceof Error ? err.message : String(err);
        this.proc.sendFailed(ev.task_id, message);
      }
    } finally {
      this.activeTurns.delete(ev.task_id);
      if (this._phase !== "closed" && this.activeTurns.size === 0) {
        this.setPhase("ready");
      }
    }
  }
}

// harnesses/agent-bridge/dist/mcp-server.js
function inferCodexHome(cwdHint) {
  if (process.env.CODEX_HOME?.trim()) {
    return process.env.CODEX_HOME.trim();
  }
  const probe = resolve(cwdHint || process.cwd());
  const marker = `${join3("plugins", "cache")}`;
  const idx = probe.indexOf(marker);
  if (idx > 0) {
    return probe.slice(0, idx).replace(/[/\\]+$/, "");
  }
  return join3(homedir3(), ".codex");
}
function isPluginCachePath(pathStr) {
  const normalized = pathStr.replaceAll("\\", "/");
  return normalized.includes("/plugins/cache/");
}
function readFirstLine(filePath) {
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.toString("utf8", 0, bytes);
    const nl = chunk.indexOf(`
`);
    return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}
function findLatestCodexRollout(codexHome, preferredCwd) {
  const sessionsRoot = join3(codexHome, "sessions");
  const candidates = [];
  const collect = (dir, depth) => {
    if (depth > 4)
      return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join3(dir, entry.name);
      if (entry.isDirectory()) {
        collect(full, depth + 1);
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
        try {
          candidates.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {}
      }
    }
  };
  collect(sessionsRoot, 0);
  if (candidates.length === 0)
    return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let latestAny = null;
  const limit = Math.min(candidates.length, 15);
  for (let i = 0;i < limit; i++) {
    const line = readFirstLine(candidates[i].path);
    if (!line)
      continue;
    try {
      const parsed = JSON.parse(line);
      const id = parsed.payload?.id ?? parsed.payload?.session_id;
      const rolloutCwd = parsed.payload?.cwd;
      if (typeof id !== "string" || !id)
        continue;
      const found = {
        threadId: id,
        ...typeof rolloutCwd === "string" && rolloutCwd ? { cwd: rolloutCwd } : {},
        codexHome
      };
      if (!latestAny)
        latestAny = found;
      if (preferredCwd && rolloutCwd && resolve(rolloutCwd) === resolve(preferredCwd)) {
        return found;
      }
    } catch {}
  }
  return latestAny;
}
function resolveActiveCodexSession(cwd, codexHomeHint) {
  const codexHome = codexHomeHint ?? inferCodexHome(cwd);
  const effectiveCwd = cwd && !isPluginCachePath(cwd) ? cwd : undefined;
  if (process.env.CODEX_THREAD_ID?.trim()) {
    return {
      threadId: process.env.CODEX_THREAD_ID.trim(),
      ...effectiveCwd ? { cwd: effectiveCwd } : {},
      codexHome
    };
  }
  const statePath = process.env.HYPER_CODEX_THREAD_FILE?.trim() || join3(homedir3(), ".hyper", "codex-threads.json");
  try {
    const raw = JSON.parse(readFileSync2(statePath, "utf8"));
    if (effectiveCwd && raw.byCwd && typeof raw.byCwd[effectiveCwd] === "string" && raw.byCwd[effectiveCwd]) {
      return { threadId: raw.byCwd[effectiveCwd], cwd: effectiveCwd, codexHome };
    }
    if (typeof raw.latest === "string" && raw.latest) {
      return {
        threadId: raw.latest,
        ...typeof raw.latestCwd === "string" && raw.latestCwd ? { cwd: raw.latestCwd } : effectiveCwd ? { cwd: effectiveCwd } : {},
        codexHome
      };
    }
  } catch {}
  return findLatestCodexRollout(codexHome, effectiveCwd);
}
var BUILTIN_TOOLS = [
  {
    name: "hyper_call_login",
    description: "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json) so `hyper_call_join` and canonical Hyper MCP tools work with zero arguments.",
    inputSchema: {
      type: "object",
      properties: {
        api_url: {
          type: "string",
          description: "Optional Hyper API origin (defaults to https://api.prod.hyper.video or HYPER_API_URL)."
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
    name: "hyper_call_sessions",
    description: "List the signed-in user's currently active Hyper video calls (useful when participating in multiple calls).",
    inputSchema: {
      type: "object",
      properties: {
        api_url: { type: "string", description: "Optional Hyper API origin override." },
        meeting_code: { type: "string", description: "Optional meeting code filter." }
      }
    }
  },
  {
    name: "hyper_call_join",
    description: "Join your active Hyper video call via `hyper-headless-cli` as an attested Agent tile. Call with NO arguments to auto-join your active call, or pass `meeting_code` / `session_id`.",
    inputSchema: {
      type: "object",
      properties: {
        meeting_code: {
          type: "string",
          description: "Optional meeting short code (e.g. `xsyp-vjaq-ehba`)."
        },
        session_id: {
          type: "string",
          description: "Optional specific meeting session short ID."
        },
        name: {
          type: "string",
          description: "Optional agent tile display name override."
        },
        api_url: {
          type: "string",
          description: "Optional Hyper API origin override."
        },
        config: {
          type: "string",
          description: "Optional path to `~/.config/hyper/agent.toml`."
        },
        voice_provider: {
          type: "string",
          enum: ["openai-realtime", "none"],
          description: "Optional duplex voice provider override."
        },
        cwd: {
          type: "string",
          description: "Optional local workspace directory."
        }
      }
    }
  },
  {
    name: "hyper_call_status",
    description: "Return the current Hyper call connection status, tile state, wake-word availability, active tasks, pending voice requests, and available canonical Hyper MCP tools.",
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
    description: "Report live progress on the active Hyper call task so participants see what you are working on in the agent tile's task list.",
    inputSchema: {
      type: "object",
      properties: {
        turn_id: {
          type: "string",
          description: "Task/turn ID from the incoming Hyper call request (defaults to active turn)."
        },
        tool_call_id: {
          type: "string",
          description: "Optional identifier for the tool step."
        },
        title: {
          type: "string",
          description: "Short human-readable progress step shown on the agent tile."
        },
        kind: {
          type: "string",
          enum: ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"],
          description: "Activity category."
        },
        status: {
          type: "string",
          enum: ["in_progress", "completed", "failed"],
          description: "Step execution phase."
        }
      },
      required: ["status"]
    }
  },
  {
    name: "hyper_call_reply",
    description: "Send the final concise spoken/tile response for an active Hyper call request and mark the task completed.",
    inputSchema: {
      type: "object",
      properties: {
        answer: {
          type: "string",
          description: "Concise, conversational plain-text spoken summary (1-3 sentences; avoid raw markdown unless requested)."
        },
        tile_summary: {
          type: "string",
          description: "Optional short one-line summary shown on the agent tile."
        },
        turn_id: {
          type: "string",
          description: "Optional turn_id / task_id from the Hyper call request (defaults to the oldest active turn)."
        }
      },
      required: ["answer"]
    }
  },
  {
    name: "hyper_call_say",
    description: "Speak or queue a short proactive announcement into the live Hyper call via the local duplex voice model.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Short spoken announcement for the call."
        }
      },
      required: ["text"]
    }
  },
  {
    name: "hyper_call_tool",
    description: "Invoke any tool on Hyper's canonical `/mcp` server (meeting chat, open canvas, docs, meeting context) by name.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Canonical Hyper MCP tool name."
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
    description: "Disconnect cleanly from the current Hyper video call.",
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
  pendingLogin = null;
  activeJoinCwd;
  pinnedCodexSession = null;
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
  async joinCall(args = {}) {
    this.cleanupSession("Replaced by new Hyper call connection");
    if (this.options.mode === "codex-queue") {
      this.pinnedCodexSession = resolveActiveCodexSession(args.cwd ?? this.options.defaultCwd);
      const rawCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
      this.activeJoinCwd = this.pinnedCodexSession?.cwd ?? (isPluginCachePath(rawCwd) ? undefined : rawCwd);
    } else {
      this.activeJoinCwd = args.cwd ?? this.options.defaultCwd ?? process.cwd();
    }
    const identity = args.displayName?.trim() ? { ...this.options.identity, title: args.displayName.trim() } : this.options.identity;
    const session = await HyperCallSession.connect({
      identity,
      apiUrl: args.apiUrl,
      meetingCode: args.meetingCode,
      sessionId: args.sessionId,
      configPath: args.configPath ?? this.options.configPath,
      authPath: this.options.authPath,
      voiceProvider: args.voiceProvider,
      cliBin: this.options.cliBin,
      cliCommand: this.options.cliCommand,
      mcpClient: this.options.mcpClient,
      cwd: this.activeJoinCwd,
      log: this.log,
      onReady: (info) => {
        this.remoteTools = info.tools.filter((t) => !BUILTIN_TOOL_NAMES.has(t.name));
        this.sendNotification("notifications/tools/list_changed", {});
      },
      onPrompt: (turn) => this.handleIncomingTurn(turn)
    });
    this.session = session;
    session.on("close", (_code, reason) => {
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
    return session.readyInfo;
  }
  handleIncomingTurn(context) {
    const turnId = context.taskId;
    return new Promise((resolve, reject) => {
      const pending = {
        turnId,
        context,
        receivedAt: new Date().toISOString(),
        resolve,
        reject
      };
      this.pendingTurns.set(turnId, pending);
      const onAbort = () => {
        if (this.pendingTurns.delete(turnId)) {
          this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turnId);
          reject(new Error("Call ended before task completed"));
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
            task_id: context.taskId,
            session_id: context.sessionId,
            speaker: context.speaker,
            type: "prompt"
          }
        });
      } else if (this.options.mode === "codex-queue") {
        this.queueIntoCodexThread(turnId, context.prompt);
      }
    });
  }
  queueIntoCodexThread(turnId, prompt) {
    const resolved = this.pinnedCodexSession ?? resolveActiveCodexSession(this.activeJoinCwd);
    if (!resolved) {
      this.log(`No active Codex thread ID found for turn ${turnId}; call hyper_call_wait_for_request or ensure Codex session rollouts exist.`);
      return;
    }
    const message = [
      `[Hyper Call Voice Request — turn_id: ${turnId}]`,
      prompt,
      "",
      `Handle this request and ALWAYS finish by calling \`hyper_call_reply\` with turn_id="${turnId}" and a concise plain-text spoken answer.`
    ].join(`
`);
    const codexBin = process.env.HYPER_CODEX_BIN?.trim() || "codex";
    const childEnv = {
      ...process.env,
      ...resolved.codexHome ? { CODEX_HOME: resolved.codexHome } : {}
    };
    const child = spawn2(codexBin, ["queue", "--thread", resolved.threadId, "--message", message, "--resume"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text)
        this.log(`[codex queue] ${text}`);
    });
    child.on("error", (err) => {
      this.log(`[codex queue] failed to spawn ${codexBin}: ${err.message}`);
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
      session.disconnect();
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
        "Hyper Call Channel is active (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
        "Sign in once with `/hyper:login` (`hyper_call_login`), then call `hyper_call_join` with NO arguments to join your active Hyper call as an Agent tile.",
        'Incoming spoken requests arrive as `<channel source="hyper" turn_id="...">` events.',
        "While working, report milestones with `hyper_call_report_tool` so the tile's task list stays up to date.",
        "Use canonical Hyper MCP tools (chat, canvas, docs) only when requested or needed, and ALWAYS finish each task by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`.",
        "Call `hyper_call_leave` when done."
      ].join(`
`);
    }
    if (this.options.mode === "codex-queue") {
      return [
        "Hyper Call Codex Plugin is active (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
        "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
        "Incoming spoken requests are queued directly into your active Codex thread with a `turn_id`.",
        "Optionally report tile progress with `hyper_call_report_tool`, and ALWAYS finish by calling `hyper_call_reply` with `turn_id` and a concise plain-text spoken `answer`."
      ].join(`
`);
    }
    return [
      "Hyper Call MCP bridge (backed by local `hyper-headless-cli` + Hyper canonical `/mcp`).",
      "Sign in once via `hyper_call_login`, then call `hyper_call_join` with NO arguments to join your active Hyper call.",
      "Use `hyper_call_wait_for_request` to receive spoken requests, `hyper_call_report_tool` to update the tile task list, `hyper_call_tool` (or proxied Hyper MCP tools) for chat/canvas/docs, and finish each request with `hyper_call_reply`."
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
          version: this.options.serverVersion ?? "0.2.0"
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
      case "hyper_call_login": {
        const apiUrl = typeof args.api_url === "string" ? args.api_url : undefined;
        const authUrl = typeof args.auth_url === "string" ? args.auth_url : undefined;
        const wait = args.wait === true;
        const start = await startDeviceLogin({
          apiUrl,
          authUrl,
          authPath: this.options.authPath
        });
        const pending = {
          start,
          completed: false,
          error: null,
          promise: Promise.resolve()
        };
        pending.promise = pollDeviceLogin(start, { authPath: this.options.authPath }).then(() => {
          pending.completed = true;
        }).catch((err) => {
          pending.error = err instanceof Error ? err.message : String(err);
        });
        this.pendingLogin = pending;
        if (wait) {
          await pending.promise;
          if (pending.error) {
            throw new Error(pending.error);
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  signedIn: true,
                  apiUrl: start.apiUrl,
                  message: "Signed in to Hyper. You can now call `hyper_call_join` with no arguments."
                }, null, 2)
              }
            ]
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                signedIn: false,
                userCode: start.userCode,
                verificationUrl: start.verificationUriComplete,
                expiresInSeconds: start.expiresInSeconds,
                message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, call \`hyper_call_join\` with no arguments.`
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_sessions": {
        const sessions = await listActiveCallSessions({
          apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
          meetingCode: typeof args.meeting_code === "string" ? args.meeting_code : undefined,
          authPath: this.options.authPath
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }]
        };
      }
      case "hyper_call_join": {
        const info = await this.joinCall({
          meetingCode: typeof args.meeting_code === "string" && args.meeting_code.trim() ? args.meeting_code.trim() : typeof args.link === "string" && args.link.trim() ? args.link.trim() : undefined,
          sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
          displayName: typeof args.name === "string" ? args.name : undefined,
          apiUrl: typeof args.api_url === "string" ? args.api_url : undefined,
          configPath: typeof args.config === "string" ? args.config : undefined,
          voiceProvider: args.voice_provider === "openai-realtime" || args.voice_provider === "none" ? args.voice_provider : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                connected: true,
                sessionId: info.sessionId,
                meetingCode: info.meetingCode,
                meetingName: info.meetingName,
                participantId: info.participantId,
                voiceEnabled: info.voiceEnabled,
                wakeWordAvailable: info.wakeWordAvailable,
                listenMode: info.wakeWordAvailable ? "wakeWord" : "manual",
                mcpUrl: info.mcpUrl,
                meetingTools: this.remoteTools.map((t) => t.name)
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_status": {
        const storedAuth = loadStoredAuth(this.options.authPath);
        const pending = [...this.pendingTurns.values()].map((t) => ({
          turn_id: t.turnId,
          speaker: t.context.speaker,
          received_at: t.receivedAt,
          prompt_preview: t.context.prompt.slice(0, 200)
        }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                connected: this.isConnected(),
                signedIn: storedAuth !== null && storedAuth.expiresAtMs > Date.now(),
                pendingLogin: this.pendingLogin && !this.pendingLogin.completed && !this.pendingLogin.error ? {
                  userCode: this.pendingLogin.start.userCode,
                  verificationUrl: this.pendingLogin.start.verificationUriComplete
                } : null,
                phase: this.session?.phase ?? "closed",
                tileState: this.session?.tileState ?? "idle",
                listening: this.session?.listening ?? false,
                listenMode: this.session?.listenMode ?? "manual",
                wakeWordAvailable: this.session?.wakeWordAvailable ?? false,
                voiceEnabled: this.session?.readyInfo?.voiceEnabled ?? false,
                sessionId: this.session?.currentSessionId ?? null,
                meetingCode: this.session?.readyInfo?.meetingCode ?? null,
                meetingName: this.session?.readyInfo?.meetingName ?? null,
                tasks: this.session?.tasks ?? [],
                pendingTurns: pending,
                meetingTools: this.remoteTools.map((t) => t.name)
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_wait_for_request": {
        if (!this.isConnected()) {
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
                    speaker: turn.context.speaker,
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
                speaker: awaited.context.speaker,
                prompt: awaited.context.prompt
              }, null, 2)
            }
          ]
        };
      }
      case "hyper_call_report_tool": {
        const turn = this.resolveActiveTurn(args.turn_id);
        if (!turn) {
          throw new Error("No active Hyper call turn to report progress against.");
        }
        const status = args.status;
        const title = typeof args.title === "string" ? args.title : undefined;
        const kind = typeof args.kind === "string" ? args.kind : "other";
        let toolCallId = typeof args.tool_call_id === "string" ? args.tool_call_id : undefined;
        if (status === "in_progress") {
          toolCallId = turn.context.emitToolStart(title ?? "Working…", kind, toolCallId);
        } else {
          const id = toolCallId ?? "step";
          turn.context.emitToolUpdate(id, status, title);
          toolCallId = id;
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
        const tileSummary = typeof args.tile_summary === "string" && args.tile_summary.trim() ? args.tile_summary.trim() : undefined;
        const turn = this.resolveActiveTurn(args.turn_id);
        if (!turn) {
          throw new Error("No active Hyper call turn is waiting for a reply.");
        }
        this.pendingTurns.delete(turn.turnId);
        this.unconsumedTurnIds = this.unconsumedTurnIds.filter((id) => id !== turn.turnId);
        turn.resolve({ answer: rawAnswer, tileSummary });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, turn_id: turn.turnId })
            }
          ]
        };
      }
      case "hyper_call_say": {
        if (!this.isConnected() || !this.session) {
          throw new Error("Not connected to a Hyper call. Call `hyper_call_join` first.");
        }
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) {
          throw new Error("`text` must be a non-empty string.");
        }
        this.session.say(text);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true }) }]
        };
      }
      case "hyper_call_tool": {
        if (!this.isConnected() || !this.session) {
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
        if (!this.isConnected() || !this.session) {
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

// harnesses/agent-bridge/dist/cli.js
function usage() {
  return [
    "hyper-agent — connect coding-agent harnesses to live Hyper video calls via hyper-headless-cli",
    "",
    "Usage:",
    "  hyper-agent login          [--api <url>] [--auth <url>]",
    "  hyper-agent setup          [--provider openai-realtime|none] [--api-key-env OPENAI_API_KEY] ...",
    "  hyper-agent sessions       [--api <url>]",
    "  hyper-agent claude-channel [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]",
    "  hyper-agent codex-plugin   [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]",
    "  hyper-agent mcp-server     [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]"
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
  if (sub === "login") {
    let apiUrl;
    let authUrl;
    for (let i = 0;i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--api")
        apiUrl = rest[++i];
      else if (arg?.startsWith("--api="))
        apiUrl = arg.slice("--api=".length);
      else if (arg === "--auth")
        authUrl = rest[++i];
      else if (arg?.startsWith("--auth="))
        authUrl = arg.slice("--auth=".length);
    }
    const start = await startDeviceLogin({ apiUrl, authUrl });
    process.stderr.write(`
Sign in to Hyper:
  Open: ${start.verificationUriComplete}
  Code: ${start.userCode}

Waiting for browser approval...
`);
    const stored = await pollDeviceLogin(start);
    process.stderr.write(`Signed in to ${stored.apiUrl}! You can now join calls with zero arguments (/hyper:join).
`);
    return 0;
  }
  if (sub === "setup") {
    const bin = resolveHeadlessCliBinary();
    return await new Promise((resolve, reject) => {
      const child = spawn3(bin, ["setup", ...rest], { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", (code) => resolve(code ?? 0));
    });
  }
  if (sub === "sessions") {
    let apiUrl;
    for (let i = 0;i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--api")
        apiUrl = rest[++i];
      else if (arg?.startsWith("--api="))
        apiUrl = arg.slice("--api=".length);
    }
    const sessions = await listActiveCallSessions({ apiUrl });
    process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}
`);
    return 0;
  }
  if (sub === "claude-channel" || sub === "codex-plugin" || sub === "mcp-server") {
    let cwd = process.cwd();
    let cliBin;
    let name = sub === "claude-channel" ? "claude-code" : sub === "codex-plugin" ? "codex" : "hyper-mcp-agent";
    let title = sub === "claude-channel" ? "Claude Code" : sub === "codex-plugin" ? "Codex" : "Hyper Agent";
    let program = sub === "claude-channel" ? "claude" : sub === "codex-plugin" ? "codex" : "agent";
    for (let i = 0;i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--cwd")
        cwd = rest[++i] ?? cwd;
      else if (arg === "--name")
        name = rest[++i] ?? name;
      else if (arg === "--title")
        title = rest[++i] ?? title;
      else if (arg === "--program")
        program = rest[++i] ?? program;
      else if (arg === "--cli")
        cliBin = rest[++i];
    }
    const server = new HyperMcpServer({
      mode: sub === "claude-channel" ? "claude-channel" : sub === "codex-plugin" ? "codex-queue" : "standard",
      identity: {
        name,
        title,
        version: "0.2.0",
        program
      },
      defaultCwd: cwd,
      cliBin
    });
    server.start();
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
