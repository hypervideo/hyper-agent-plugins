// ../agent-bridge/src/protocol.ts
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
// ../agent-bridge/src/auth.ts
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
// ../agent-bridge/src/headless-cli.ts
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
import { createInterface } from "node:readline";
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
      this.emit(event.type === "error" ? "bridgeError" : event.type, event);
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
    this.child.stdin.write(`${JSON.stringify(command)}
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
// ../agent-bridge/src/hyper-mcp-client.ts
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
// ../agent-bridge/src/session.ts
import { EventEmitter as EventEmitter2 } from "node:events";
class HyperCallSession extends EventEmitter2 {
  proc;
  mcp;
  options;
  activeTurns = new Map;
  promptQueue = Promise.resolve();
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
    });
    proc.on("task_received", (ev) => {
      if (this.options.serializePrompts) {
        this.promptQueue = this.promptQueue.then(() => this.handleTask(ev)).catch(() => {
          return;
        });
      } else {
        this.handleTask(ev);
      }
    });
    proc.on("error", (err) => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
    });
    proc.on("bridgeError", (ev) => {
      this.log(`hyper-headless-cli bridge error: ${ev.message}`);
      if (this.listenerCount("error") > 0) {
        this.emit("error", new Error(ev.message));
      }
    });
    proc.on("close", (code, reason) => {
      this._phase = "closed";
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
        tools = await mcpClient.listTools();
      } catch (err) {
        session.log(`Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`);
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
    session._phase = "ready";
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
  say(text) {
    if (!text.trim())
      return;
    this.proc.sendSay(text.trim());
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
    this._phase = "closed";
    for (const [, controller] of this.activeTurns) {
      controller.abort(new Error("Disconnected by user"));
    }
    this.activeTurns.clear();
    this.mcp?.close();
    this.proc.leave();
  }
  log(line) {
    this.options.log?.(line);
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
    if (this._phase === "closed")
      return;
    const controller = new AbortController;
    this.activeTurns.set(ev.task_id, controller);
    this._phase = "working";
    const emitProgress = (step) => {
      if (!step.trim() || controller.signal.aborted)
        return;
      this.proc.sendProgress(ev.task_id, step.trim());
    };
    try {
      const promptText = ev.recent_transcript.trim() ? `${ev.speaker} asked: ${ev.request}

Recent transcript:
${ev.recent_transcript}` : `${ev.speaker} asked: ${ev.request}`;
      const raw = await this.options.onPrompt({
        taskId: ev.task_id,
        sessionId: this._readyInfo?.sessionId ?? "hyper",
        speaker: ev.speaker,
        prompt: promptText,
        systemInstructions: this.buildSystemInstructions(),
        signal: controller.signal,
        emitProgress
      });
      if (controller.signal.aborted) {
        return;
      }
      if (typeof raw === "string") {
        if (raw.trim()) {
          this.proc.sendReply(ev.task_id, raw.trim());
        }
      } else if (raw && typeof raw === "object") {
        if (raw.stopReason !== "cancelled" && raw.answer?.trim()) {
          this.proc.sendReply(ev.task_id, raw.answer.trim(), raw.tileSummary);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        this.proc.sendFailed(ev.task_id, message);
      }
    } finally {
      this.activeTurns.delete(ev.task_id);
      if (this.phase !== "closed" && this.activeTurns.size === 0) {
        this._phase = "ready";
      }
    }
  }
}
// ../agent-bridge/src/mcp-server.ts
var WAIT_FOR_REQUEST_TOOL = {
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
};
var COMMON_BUILTIN_TOOLS = [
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
    name: "hyper_call_report_tool",
    description: "Report a live progress step on the active Hyper call task so participants see what you are working on in the agent tile's task list.",
    inputSchema: {
      type: "object",
      properties: {
        turn_id: {
          type: "string",
          description: "Task/turn ID from the incoming Hyper call request (defaults to active turn)."
        },
        step: {
          type: "string",
          description: "Short human-readable progress step shown on the agent tile."
        }
      },
      required: ["step"]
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
var RESERVED_TOOL_NAMES = new Set([
  ...COMMON_BUILTIN_TOOLS.map((t) => t.name),
  WAIT_FOR_REQUEST_TOOL.name
]);
// src/index.ts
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
function createHyperPiExtension(extOptions = {}) {
  return function hyperPiExtension(pi) {
    let session = null;
    let latestCtx = null;
    let activeTurn = null;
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
        `${badge}${meetingToolNames.length > 0 ? ` — ${meetingToolNames.length} MCP tools` : ""}`
      ];
      if (detail) {
        widgetLines.push(`  ${detail}`);
      }
      ui.setWidget?.("hyper", widgetLines);
    };
    const loginHyper = async (apiUrl, ctx) => {
      latestCtx = ctx;
      const start = await startDeviceLogin({ apiUrl });
      ctx.ui?.notify?.(`Sign in to Hyper: ${start.verificationUriComplete} (code ${start.userCode})`, "info");
      pollDeviceLogin(start).then((stored) => {
        latestCtx?.ui?.notify?.(`Signed in to ${stored.apiUrl}! Run /hyper join with no arguments.`, "info");
      }).catch((err) => {
        latestCtx?.ui?.notify?.(`Hyper login failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      });
      return JSON.stringify({
        signedIn: false,
        userCode: start.userCode,
        verificationUrl: start.verificationUriComplete,
        message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, run /hyper join with no arguments.`
      });
    };
    const joinCall = async (meetingArg, ctx) => {
      latestCtx = ctx;
      if (session) {
        session.disconnect();
        session = null;
      }
      updateUi("connecting");
      try {
        const nextSession = await HyperCallSession.connect({
          identity: {
            name: "pi",
            title: "Pi",
            version: "0.2.0"
          },
          meetingCode: meetingArg.trim() || undefined,
          cliBin: extOptions.cliBin,
          cliCommand: extOptions.cliCommand,
          mcpClient: extOptions.mcpClient,
          cwd: ctx.cwd ?? process.cwd(),
          serializePrompts: true,
          onReady: (info) => {
            meetingToolNames = info.tools.map((t) => t.name);
            updateUi("ready");
            latestCtx?.ui?.notify?.(`Connected to ${info.meetingName || info.meetingCode} (${meetingToolNames.length} MCP tools ready)`, "info");
          },
          onPrompt: (turn) => new Promise((resolve) => {
            if (turn.signal.aborted) {
              resolve({ stopReason: "cancelled" });
              return;
            }
            updateUi("working", `Request: ${turn.prompt.slice(0, 80)}`);
            const finish = (answer) => {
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
            pi.sendUserMessage(`[Hyper Call Context]
${turn.systemInstructions}

[Spoken Request]
${turn.prompt}`, { deliverAs: "steer" });
          })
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
        const info = nextSession.readyInfo;
        return JSON.stringify({
          connected: true,
          phase: nextSession.phase,
          sessionId: info?.sessionId ?? null,
          meetingCode: info?.meetingCode ?? null,
          meetingName: info?.meetingName ?? null,
          wakeWordAvailable: info?.wakeWordAvailable ?? false,
          meetingTools: meetingToolNames
        });
      } catch (err) {
        updateUi("off");
        throw err;
      }
    };
    const leaveCall = (ctx) => {
      if (ctx)
        latestCtx = ctx;
      if (!session) {
        return JSON.stringify({ disconnected: false, message: "Not connected to a Hyper call." });
      }
      session.disconnect();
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
      activeTurn.context.emitProgress(`Running ${event.toolName}`);
      updateUi("working", `Running ${event.toolName}…`);
    });
    pi.on("tool_execution_end", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn || !event.toolName)
        return;
      activeTurn.context.emitProgress(event.isError ? `Failed ${event.toolName}` : `Finished ${event.toolName}`);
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
        session.disconnect();
        session = null;
      }
    });
    pi.registerCommand("hyper", {
      description: "Connect Pi to a live Hyper video call (/hyper join [meeting-code] | login [api-url] | status | leave)",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        const trimmed = args.trim();
        const [sub = "status", ...rest] = trimmed.split(/\s+/);
        const tail = rest.join(" ").trim();
        if (sub === "login") {
          await loginHyper(tail || undefined, ctx);
          return;
        }
        if (sub === "join") {
          await joinCall(tail, ctx);
          return;
        }
        if (sub === "leave" || sub === "disconnect") {
          leaveCall(ctx);
          return;
        }
        ctx.ui?.notify?.(session && session.phase !== "closed" ? `Hyper Call: ${session.phase} (${meetingToolNames.length} MCP tools)` : "Hyper Call: not connected. Run `/hyper join`.", "info");
      }
    });
    pi.registerTool({
      name: "hyper_call_login",
      label: "Hyper Call Login",
      description: "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json) so `/hyper join` works with zero arguments.",
      parameters: {
        type: "object",
        properties: { api_url: { type: "string" } }
      },
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const apiUrl = typeof params.api_url === "string" ? params.api_url : undefined;
        const res = await loginHyper(apiUrl, ctx);
        return { content: [{ type: "text", text: res }] };
      }
    });
    pi.registerTool({
      name: "hyper_call_join",
      label: "Hyper Call Join",
      description: "Join your live Hyper video call via `hyper-headless-cli`. Call with NO arguments to auto-join your active call, or pass `meeting_code`.",
      parameters: {
        type: "object",
        properties: { meeting_code: { type: "string" } }
      },
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const meeting = typeof params.meeting_code === "string" ? params.meeting_code : "";
        const res = await joinCall(meeting, ctx);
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
      description: "Post a message into the connected Hyper call's chat via canonical Hyper MCP.",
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
      description: "Invoke any canonical Hyper MCP tool by name (chat, canvas, docs, meeting context).",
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
  };
}
var src_default = createHyperPiExtension();
export {
  createHyperPiExtension,
  src_default as default
};
