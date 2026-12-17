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
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
var DEFAULT_HYPER_API_URL = "https://api.prod.hyper.video";
var DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
var AGENT_OAUTH_SCOPES = "calendars:read content:read content:write meetings:read meetings:write workspace-members:read workspaces:read";
function defaultAuthFilePath() {
  return process.env.HYPER_AUTH_FILE?.trim() || join(homedir(), ".hyper", "auth.json");
}
function nonEmpty(value) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
function isLoopbackHost(hostname) {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}
function normalizeOrigin(raw) {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Hyper URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Hyper URL must not embed credentials: ${parsed.origin}`);
  }
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed.origin;
  }
  throw new Error(`Refusing insecure non-HTTPS Hyper URL "${parsed.origin}". Use https:// (plain http:// is only allowed for loopback hosts).`);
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
  const absPath = resolve(authPath);
  const dir = dirname(absPath);
  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 448 });
  const dirName = basename(dir);
  if (!dirExisted || dirName === ".hyper" || dirName === "hyper") {
    try {
      chmodSync(dir, 448);
    } catch {}
  }
  const tmpPath = join(dir, `.auth.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(auth, null, 2)}
`;
  let fd = null;
  try {
    fd = openSync(tmpPath, "wx", 384);
    writeSync(fd, payload, 0, "utf8");
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 384);
    renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}
function resolveHyperAccessToken(options) {
  const explicitApiUrl = nonEmpty(options?.apiUrl) ?? nonEmpty(process.env.HYPER_API_URL);
  const validatedExplicitOrigin = explicitApiUrl ? normalizeOrigin(explicitApiUrl) : undefined;
  const stored = loadStoredAuth(options?.authPath);
  const envToken = nonEmpty(process.env.HYPER_ACCESS_TOKEN);
  if (envToken) {
    const apiUrl = validatedExplicitOrigin ?? (stored && nonEmpty(stored.apiUrl) ? normalizeOrigin(stored.apiUrl) : DEFAULT_HYPER_API_URL);
    return { apiUrl, accessToken: envToken };
  }
  if (!stored || !nonEmpty(stored.accessToken) || stored.expiresAtMs <= Date.now()) {
    return null;
  }
  const storedOrigin = normalizeOrigin(stored.apiUrl);
  const targetOrigin = validatedExplicitOrigin ?? storedOrigin;
  if (targetOrigin !== storedOrigin) {
    throw new Error(`Refusing to send stored Hyper credentials for ${storedOrigin} to different origin ${targetOrigin}. Run \`hyper_call_login({ api_url: "${targetOrigin}" })\` (or \`hyper-headless-cli login --api-url ${targetOrigin}\`) to authenticate for ${targetOrigin}.`);
  }
  return { apiUrl: targetOrigin, accessToken: stored.accessToken };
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
  const clientId = typeof json.client_id === "string" ? json.client_id.trim() : "";
  if (!clientId) {
    throw new Error("OAuth client registration returned no client_id.");
  }
  return clientId;
}
async function startDeviceLogin(options) {
  const apiUrl = normalizeOrigin(nonEmpty(options?.apiUrl) ?? nonEmpty(process.env.HYPER_API_URL) ?? DEFAULT_HYPER_API_URL);
  const rawAuthUrl = nonEmpty(options?.authUrl) ?? nonEmpty(process.env.HYPER_AUTH_URL);
  const authUrl = rawAuthUrl ? normalizeOrigin(rawAuthUrl) : await discoverAuthOrigin(apiUrl);
  const existing = loadStoredAuth(options?.authPath);
  const cachedClientId = existing && existing.authUrl === authUrl ? nonEmpty(existing.clientId) : undefined;
  let usedCachedClient = Boolean(cachedClientId);
  let clientId = cachedClientId ?? await registerClient(authUrl);
  const requestDeviceCode = async (cid) => {
    const form = new URLSearchParams({
      client_id: cid,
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
    return { res, json };
  };
  let { res, json } = await requestDeviceCode(clientId);
  if (!res.ok && usedCachedClient && json.error === "invalid_client") {
    usedCachedClient = false;
    clientId = await registerClient(authUrl);
    ({ res, json } = await requestDeviceCode(clientId));
  }
  if (!res.ok) {
    throw new Error(`Device login start failed (${res.status}): ${String(json.error_description ?? json.error ?? res.statusText)}`);
  }
  const deviceCode = typeof json.device_code === "string" ? json.device_code.trim() : "";
  const userCode = typeof json.user_code === "string" ? json.user_code.trim() : "";
  const verificationUri = typeof json.verification_uri === "string" ? json.verification_uri.trim() : "";
  const verificationUriComplete = typeof json.verification_uri_complete === "string" && json.verification_uri_complete.trim() ? json.verification_uri_complete.trim() : verificationUri;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("Device login start returned an incomplete response (missing device_code, user_code, or verification_uri).");
  }
  return {
    apiUrl,
    authUrl,
    clientId,
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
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
    timer.unref?.();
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
    if (options?.signal?.aborted) {
      throw new Error("Cancelled");
    }
    await sleep(intervalMs, options?.signal);
    if (options?.signal?.aborted) {
      throw new Error("Cancelled");
    }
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
      body: form.toString(),
      signal: options?.signal
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      const accessToken = typeof json.access_token === "string" ? json.access_token.trim() : "";
      if (!accessToken) {
        throw new Error("Device token exchange succeeded but returned an empty access_token.");
      }
      if (options?.signal?.aborted) {
        throw new Error("Cancelled");
      }
      const expiresIn = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
      const stored = {
        apiUrl: start.apiUrl,
        authUrl: start.authUrl,
        clientId: start.clientId,
        accessToken,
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
// ../agent-bridge/src/codex-queue.ts
var MAX_ROLLOUT_FIRST_LINE_BYTES = 1024 * 1024;
// ../agent-bridge/src/headless-cli.ts
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync as existsSync2 } from "node:fs";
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
  if (existsSync2(homeBin)) {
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
  onProcessExit;
  leaveTimeoutMs;
  exitFlushGraceMs = 250;
  completeClose;
  exitGraceTimer = null;
  closed = false;
  leaving = false;
  leavePromise = null;
  closeResolvers = [];
  stderrTail = [];
  constructor(child, onStderr, leaveTimeoutMs = 2500) {
    super();
    this.child = child;
    this.leaveTimeoutMs = leaveTimeoutMs;
    this.onProcessExit = () => {
      if (!this.closed && this.child.exitCode === null && this.child.signalCode === null) {
        try {
          this.child.kill("SIGKILL");
        } catch {}
      }
    };
    process.once("exit", this.onProcessExit);
    child.stdin?.on("error", (err) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      onStderr?.(`stdin error: ${err.message}`);
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const event = parseBridgeEvent(line);
      if (!event) {
        return;
      }
      this.emit("event", event);
      this.emit(event.type === "error" ? "bridgeError" : event.type, event);
    });
    let errRl = null;
    if (child.stderr) {
      errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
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
    const finalize = () => {
      if (this.exitGraceTimer) {
        clearTimeout(this.exitGraceTimer);
        this.exitGraceTimer = null;
      }
      process.off("exit", this.onProcessExit);
      rl.close();
      errRl?.close();
      const resolvers = this.closeResolvers;
      this.closeResolvers = [];
      for (const resolve of resolvers) {
        resolve();
      }
    };
    this.completeClose = (code, signal) => {
      if (this.closed)
        return;
      this.closed = true;
      finalize();
      const reason = signal ? `signal:${signal}` : code === 0 || code === null ? "exited" : this.stderrTail.at(-1) ?? `exit_code:${code}`;
      this.emit("close", code ?? 0, reason);
    };
    child.on("error", (err) => {
      if (this.closed)
        return;
      this.closed = true;
      finalize();
      if (err.code === "ENOENT") {
        this.emit("error", new Error(`Failed to spawn \`hyper-headless-cli\` (${err.path ?? "ENOENT"}). Install it into ~/.hyper/bin/hyper-headless-cli or set HYPER_HEADLESS_CLI_BIN.`));
      } else {
        this.emit("error", err);
      }
    });
    child.once("exit", (code, signal) => {
      if (this.closed || this.exitGraceTimer)
        return;
      this.exitGraceTimer = setTimeout(() => {
        this.exitGraceTimer = null;
        if (this.closed)
          return;
        this.destroyPipes();
        this.completeClose(code, signal);
      }, this.exitFlushGraceMs);
      this.exitGraceTimer.unref?.();
    });
    child.on("close", (code, signal) => {
      this.completeClose(code, signal);
    });
  }
  destroyPipes() {
    try {
      this.child.stdin?.destroy();
    } catch {}
    try {
      this.child.stdout?.destroy();
    } catch {}
    try {
      this.child.stderr?.destroy();
    } catch {}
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
    const validCwd = options.cwd && existsSync2(options.cwd) ? options.cwd : undefined;
    const child = spawn(bin, args, {
      ...validCwd ? { cwd: validCwd } : {},
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    return new HyperHeadlessProcess(child, options.onStderr, options.leaveTimeoutMs);
  }
  get isOpen() {
    return !this.closed && !this.leaving && !this.child.killed && this.child.exitCode === null && this.child.signalCode === null;
  }
  get lastStderr() {
    return this.stderrTail.join(`
`);
  }
  send(command) {
    if (!this.isOpen || !this.child.stdin || this.child.stdin.destroyed) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(command)}
`);
    } catch {}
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
    if (this.closed) {
      return Promise.resolve();
    }
    if (this.leavePromise) {
      return this.leavePromise;
    }
    try {
      this.send({ type: "leave" });
    } catch {}
    this.leaving = true;
    try {
      this.child.stdin?.end();
    } catch {}
    this.leavePromise = new Promise((resolve) => {
      if (this.closed) {
        resolve();
        return;
      }
      let sigkillTimer = null;
      let postKillFallbackTimer = null;
      const sigtermTimer = setTimeout(() => {
        if (this.closed) {
          return;
        }
        if (this.child.exitCode === null && this.child.signalCode === null) {
          try {
            this.child.kill("SIGTERM");
          } catch {}
          sigkillTimer = setTimeout(() => {
            if (this.closed) {
              return;
            }
            if (this.child.exitCode === null && this.child.signalCode === null) {
              try {
                this.child.kill("SIGKILL");
              } catch {}
            }
            postKillFallbackTimer = setTimeout(() => {
              if (this.closed) {
                return;
              }
              this.destroyPipes();
              this.completeClose(this.child.exitCode, this.child.signalCode ?? "SIGKILL");
            }, this.exitFlushGraceMs);
            postKillFallbackTimer.unref?.();
          }, this.leaveTimeoutMs);
          sigkillTimer.unref?.();
        } else {
          this.destroyPipes();
          this.completeClose(this.child.exitCode, this.child.signalCode);
        }
      }, this.leaveTimeoutMs);
      sigtermTimer.unref?.();
      this.closeResolvers.push(() => {
        clearTimeout(sigtermTimer);
        if (sigkillTimer) {
          clearTimeout(sigkillTimer);
        }
        if (postKillFallbackTimer) {
          clearTimeout(postKillFallbackTimer);
        }
        resolve();
      });
    });
    return this.leavePromise;
  }
}
// ../agent-bridge/src/hyper-mcp-client.ts
var REQUESTED_MCP_PROTOCOL_VERSION = "2025-06-18";

class McpHttpError extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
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
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") {
            results.push(item);
          }
        }
      } else if (parsed && typeof parsed === "object") {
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
  protocolVersion = null;
  sessionEpoch = 0;
  nextId = 1;
  initialized = false;
  initPromise = null;
  cachedTools = null;
  constructor(options) {
    normalizeOrigin(options.url);
    this.url = options.url;
    this.accessToken = options.accessToken;
    this.clientName = options.clientName ?? "hyper-agent-plugin";
    this.clientVersion = options.clientVersion ?? "0.2.0";
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }
  get mcpUrl() {
    return this.url;
  }
  resetSessionState() {
    this.sessionEpoch += 1;
    this.initialized = false;
    this.sessionId = null;
    this.protocolVersion = null;
    this.cachedTools = null;
  }
  async postRpc(body, expectResponse) {
    const reqEpoch = this.sessionEpoch;
    const headers = {
      authorization: `Bearer ${this.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    if (this.protocolVersion) {
      headers["mcp-protocol-version"] = this.protocolVersion;
    }
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid && this.sessionEpoch === reqEpoch) {
      this.sessionId = sid;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new McpHttpError(res.status, `Hyper MCP HTTP ${res.status}: ${text || res.statusText}`);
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
        const items = parsed.filter((m) => Boolean(m && typeof m === "object"));
        message = items.find((m) => m.id === body.id) ?? items.find((m) => ("result" in m) || ("error" in m));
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
    if (this.initPromise) {
      return await this.initPromise;
    }
    const initEpoch = this.sessionEpoch;
    const run = (async () => {
      const initMsg = await this.postRpc({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: REQUESTED_MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: this.clientName,
            version: this.clientVersion
          }
        }
      }, true);
      if (this.sessionEpoch !== initEpoch) {
        throw new Error("Hyper MCP session was closed during initialization.");
      }
      const initResult = initMsg?.result;
      this.protocolVersion = typeof initResult?.protocolVersion === "string" && initResult.protocolVersion.trim() ? initResult.protocolVersion.trim() : REQUESTED_MCP_PROTOCOL_VERSION;
      await this.postRpc({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {}
      }, false);
      if (this.sessionEpoch !== initEpoch) {
        throw new Error("Hyper MCP session was closed during initialization.");
      }
      this.initialized = true;
    })();
    this.initPromise = run;
    try {
      await run;
    } catch (err) {
      if (this.sessionEpoch === initEpoch) {
        this.resetSessionState();
      }
      throw err;
    } finally {
      if (this.initPromise === run) {
        this.initPromise = null;
      }
    }
  }
  async withSessionRetry(operation) {
    if (!this.initialized) {
      await this.initialize();
    }
    const activeEpoch = this.sessionEpoch;
    try {
      return await operation();
    } catch (err) {
      if (err instanceof McpHttpError && err.status === 404) {
        if (this.sessionEpoch === activeEpoch) {
          this.resetSessionState();
        }
        await this.initialize();
        return await operation();
      }
      throw err;
    }
  }
  async listTools(options) {
    if (!options?.refresh && this.initialized && this.cachedTools !== null) {
      return this.cachedTools;
    }
    return await this.withSessionRetry(async () => {
      if (!options?.refresh && this.cachedTools !== null) {
        return this.cachedTools;
      }
      const reqEpoch = this.sessionEpoch;
      const msg = await this.postRpc({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/list",
        params: {}
      }, true);
      const result = msg?.result;
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      if (this.sessionEpoch === reqEpoch) {
        this.cachedTools = tools;
      }
      return tools;
    });
  }
  async callTool(name, args = {}) {
    return await this.withSessionRetry(async () => {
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
    });
  }
  close() {
    this.initPromise = null;
    this.resetSessionState();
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
  pendingTasks = [];
  _phase = "connecting";
  _readyInfo = null;
  _tileState = "idle";
  _listening = false;
  _listenMode = "manual";
  _wakeWordAvailable = false;
  _tasks = [];
  receivedStateEvent = false;
  constructor(proc, mcp, options) {
    super();
    this.proc = proc;
    this.mcp = mcp;
    this.options = options;
    proc.on("state", (ev) => {
      this.receivedStateEvent = true;
      this._tileState = ev.state;
      this._listening = ev.listening;
      this._listenMode = ev.listen_mode;
      this._wakeWordAvailable = ev.wake_word_available;
      this._tasks = ev.tasks;
    });
    proc.on("task_received", (ev) => {
      if (this._phase === "closed") {
        return;
      }
      if (this._phase === "connecting") {
        this.pendingTasks.push(ev);
        return;
      }
      this.dispatchTask(ev);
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
      this.pendingTasks = [];
      for (const [, controller] of this.activeTurns) {
        controller.abort(new Error(`Hyper call ended: ${reason}`));
      }
      this.activeTurns.clear();
      this.mcp?.close();
      this.emit("close", code, reason);
      try {
        this.options.onClose?.(code, reason);
      } catch {}
    });
  }
  static async connect(options) {
    if (options.signal?.aborted) {
      throw new Error("Hyper call connect was aborted.");
    }
    const rawApiUrl = options.apiUrl?.trim() || undefined;
    const validatedApiUrl = rawApiUrl ? normalizeOrigin(rawApiUrl) : undefined;
    const rawMcpUrl = options.mcpUrl?.trim() || undefined;
    const validatedMcpOrigin = rawMcpUrl ? normalizeOrigin(rawMcpUrl) : undefined;
    const explicitToken = options.accessToken?.trim() || undefined;
    let mcpClient = null;
    if (options.mcpClient !== undefined) {
      mcpClient = options.mcpClient;
    } else if (explicitToken) {
      const envApiUrl = process.env.HYPER_API_URL?.trim() || undefined;
      const targetOrigin = validatedApiUrl ?? (envApiUrl ? normalizeOrigin(envApiUrl) : DEFAULT_HYPER_API_URL);
      const mcpUrl = rawMcpUrl ?? `${targetOrigin}/mcp`;
      mcpClient = new HyperLiteMcpClient({
        url: mcpUrl,
        accessToken: explicitToken,
        clientName: options.identity.name,
        clientVersion: options.identity.version
      });
    } else {
      const creds = resolveHyperAccessToken({
        apiUrl: validatedApiUrl,
        authPath: options.authPath
      });
      const mcpUrl = rawMcpUrl ?? (creds ? `${creds.apiUrl}/mcp` : null);
      if (creds && mcpUrl) {
        if (validatedMcpOrigin && validatedMcpOrigin !== creds.apiUrl) {
          throw new Error(`Refusing to send stored Hyper credentials for ${creds.apiUrl} to different MCP origin ${validatedMcpOrigin}.`);
        }
        mcpClient = new HyperLiteMcpClient({
          url: mcpUrl,
          accessToken: creds.accessToken,
          clientName: options.identity.name,
          clientVersion: options.identity.version
        });
      }
    }
    const cliOpts = {
      cliBin: options.cliBin,
      command: options.cliCommand,
      displayName: options.identity.title || options.identity.name,
      wakeNames: options.identity.wakeNames,
      apiUrl: validatedApiUrl,
      sessionId: options.sessionId,
      meetingCode: options.meetingCode,
      configPath: options.configPath,
      authPath: options.authPath,
      voiceProvider: options.voiceProvider,
      cwd: options.cwd,
      onStderr: options.log
    };
    const proc = HyperHeadlessProcess.spawn(cliOpts);
    const session = new HyperCallSession(proc, mcpClient, options);
    const connectAbortError = () => new Error("Hyper call connect was aborted.");
    let abortConnectReject = null;
    const onConnectAbort = () => {
      session.disconnect();
      abortConnectReject?.(connectAbortError());
    };
    options.signal?.addEventListener("abort", onConnectAbort, { once: true });
    try {
      const readyEvent = await new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(connectAbortError());
          return;
        }
        const timeoutMs = options.readyTimeoutMs ?? 30000;
        const timer = setTimeout(() => {
          cleanup();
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
        const onAbortReject = (err) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          clearTimeout(timer);
          if (abortConnectReject === onAbortReject) {
            abortConnectReject = null;
          }
          proc.off("ready", onReady);
          proc.off("error", onError);
          proc.off("close", onClose);
        };
        abortConnectReject = onAbortReject;
        proc.once("ready", onReady);
        proc.once("error", onError);
        proc.once("close", onClose);
      });
      let tools = [];
      if (mcpClient) {
        try {
          if (options.signal) {
            tools = await new Promise((resolve, reject) => {
              if (options.signal.aborted) {
                reject(connectAbortError());
                return;
              }
              abortConnectReject = reject;
              mcpClient.listTools().then((result) => {
                if (abortConnectReject === reject) {
                  abortConnectReject = null;
                }
                resolve(result);
              }, (err) => {
                if (abortConnectReject === reject) {
                  abortConnectReject = null;
                }
                reject(err);
              });
            });
          } else {
            tools = await mcpClient.listTools();
          }
        } catch (err) {
          if (options.signal?.aborted) {
            throw connectAbortError();
          }
          session.log(`Canonical Hyper MCP init skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (options.signal?.aborted) {
        throw connectAbortError();
      }
      if (session.isClosed()) {
        throw new Error(`hyper-headless-cli exited before session became ready (${proc.lastStderr || "closed"})`);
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
      if (!session.receivedStateEvent) {
        session._wakeWordAvailable = readyEvent.wake_word_available;
        session._listenMode = readyEvent.wake_word_available ? "wakeWord" : "manual";
      }
      await options.onReady?.(info);
      if (options.signal?.aborted) {
        throw connectAbortError();
      }
      if (session.isClosed()) {
        throw new Error(`hyper-headless-cli exited while finalizing session (${proc.lastStderr || "closed"})`);
      }
      session._phase = "ready";
      session.drainPendingTasks();
      return session;
    } catch (err) {
      await session.disconnect();
      throw err;
    } finally {
      abortConnectReject = null;
      options.signal?.removeEventListener("abort", onConnectAbort);
    }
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
    this.pendingTasks = [];
    for (const [, controller] of this.activeTurns) {
      controller.abort(new Error("Disconnected by user"));
    }
    this.activeTurns.clear();
    this.mcp?.close();
    return this.proc.leave();
  }
  isClosed() {
    return this._phase === "closed";
  }
  dispatchTask(ev) {
    if (this._phase === "closed") {
      return;
    }
    if (this.options.serializePrompts) {
      this.promptQueue = this.promptQueue.then(() => this.handleTask(ev)).catch(() => {
        return;
      });
    } else {
      this.handleTask(ev);
    }
  }
  drainPendingTasks() {
    if (this._phase === "closed" || this.pendingTasks.length === 0) {
      this.pendingTasks = [];
      return;
    }
    const queued = this.pendingTasks;
    this.pendingTasks = [];
    for (const ev of queued) {
      this.dispatchTask(ev);
    }
  }
  log(line) {
    this.options.log?.(line);
  }
  buildSystemInstructions() {
    const meetingName = this._readyInfo?.meetingName || this._readyInfo?.meetingCode || "Hyper call";
    const lines = [
      `You are connected to the live Hyper video call "${meetingName}" (session ${this._readyInfo?.sessionId ?? "active"}).`,
      "Keep spoken replies concise, direct, and conversational (1–3 sentences unless asked for detail).",
      "Use canonical Hyper MCP tools (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) only when requested or needed to look up or share structured context."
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
        } else {
          this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
        }
      } else if (raw && typeof raw === "object") {
        if (raw.stopReason === "cancelled") {
          return;
        }
        if (raw.answer?.trim()) {
          this.proc.sendReply(ev.task_id, raw.answer.trim(), raw.tileSummary);
        } else {
          this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
        }
      } else {
        this.proc.sendFailed(ev.task_id, "Agent returned an empty response.");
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
    description: "Invoke any tool on Hyper's canonical `/mcp` server (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces) by name.",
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
function extractMessageText(message) {
  if (!message)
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
function extractAssistantText(message) {
  if (!message || message.role !== "assistant")
    return "";
  return extractMessageText(message);
}
function createHyperPiExtension(extOptions = {}) {
  return function hyperPiExtension(pi) {
    let session = null;
    let latestCtx = null;
    let loginAbortController = null;
    let loginGeneration = 0;
    let shutdown = false;
    let agentBusy = false;
    let joinGeneration = 0;
    let joinQueue = Promise.resolve();
    let connectAbortController = null;
    let activeTurn = null;
    let meetingToolNames = [];
    const enqueueJoinOp = (fn) => {
      const run = joinQueue.then(fn, fn);
      joinQueue = run.then(() => {
        return;
      }, () => {
        return;
      });
      return run;
    };
    const cancelPendingLogin = () => {
      loginGeneration += 1;
      if (loginAbortController) {
        loginAbortController.abort();
        loginAbortController = null;
      }
    };
    const clearActiveTurn = () => {
      if (activeTurn) {
        clearTimeout(activeTurn.timer);
        activeTurn = null;
      }
    };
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
      if (shutdown) {
        throw new Error("Pi session is shutting down.");
      }
      cancelPendingLogin();
      const gen = ++loginGeneration;
      const start = await startDeviceLogin({ apiUrl });
      if (shutdown || gen !== loginGeneration) {
        throw new Error("Hyper login was cancelled or superseded.");
      }
      if (loginAbortController) {
        loginAbortController.abort();
        loginAbortController = null;
      }
      const controller = new AbortController;
      loginAbortController = controller;
      ctx.ui?.notify?.(`Sign in to Hyper: ${start.verificationUriComplete} (code ${start.userCode})`, "info");
      pollDeviceLogin(start, { signal: controller.signal }).then((stored) => {
        if (loginAbortController === controller) {
          loginAbortController = null;
        }
        if (shutdown || gen !== loginGeneration || controller.signal.aborted) {
          return;
        }
        latestCtx?.ui?.notify?.(`Signed in to ${stored.apiUrl}! Run /hyper join with no arguments.`, "info");
      }).catch((err) => {
        if (loginAbortController === controller) {
          loginAbortController = null;
        }
        if (shutdown || gen !== loginGeneration || controller.signal.aborted) {
          return;
        }
        latestCtx?.ui?.notify?.(`Hyper login failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      });
      return JSON.stringify({
        signedIn: false,
        userCode: start.userCode,
        verificationUrl: start.verificationUriComplete,
        message: `Open ${start.verificationUriComplete} in your browser and approve code ${start.userCode}. Once approved, run /hyper join with no arguments.`
      });
    };
    const joinCallSerialized = async (gen, meetingArg, ctx) => {
      latestCtx = ctx;
      if (shutdown || gen !== joinGeneration) {
        throw new Error("Hyper call join was cancelled or superseded.");
      }
      if (session) {
        const prev = session;
        session = null;
        await prev.disconnect();
        clearActiveTurn();
      }
      if (shutdown || gen !== joinGeneration) {
        throw new Error("Hyper call join was cancelled or superseded.");
      }
      updateUi("connecting");
      const connectController = new AbortController;
      connectAbortController = connectController;
      let attachedSession = null;
      let closedBeforeAttachReason = null;
      const handleSessionClose = (reason) => {
        if (attachedSession && session === attachedSession) {
          session = null;
          clearActiveTurn();
          meetingToolNames = [];
          updateUi("off");
          if (!shutdown) {
            latestCtx?.ui?.notify?.(`Disconnected from Hyper call (${reason || "ended"})`, "info");
          }
        }
      };
      try {
        let nextSession;
        try {
          nextSession = await HyperCallSession.connect({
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
            signal: connectController.signal,
            onReady: (info) => {
              if (shutdown || gen !== joinGeneration)
                return;
              meetingToolNames = info.tools.map((t) => t.name);
              updateUi("ready");
              latestCtx?.ui?.notify?.(`Connected to ${info.meetingName || info.meetingCode} (${meetingToolNames.length} MCP tools ready)`, "info");
            },
            onClose: (_code, reason) => {
              if (attachedSession) {
                handleSessionClose(reason);
              } else {
                closedBeforeAttachReason = reason;
              }
            },
            onPrompt: (turn) => new Promise((resolve, reject) => {
              if (turn.signal.aborted) {
                resolve({ stopReason: "cancelled" });
                return;
              }
              updateUi("working", `Request: ${turn.prompt.slice(0, 80)}`);
              const isSessionLive = () => !shutdown && gen === joinGeneration && closedBeforeAttachReason === null && (attachedSession === null || session === attachedSession && attachedSession.phase !== "closed");
              let settled = false;
              const finish = (answer) => {
                if (settled)
                  return;
                settled = true;
                if (activeTurn?.context === turn) {
                  clearActiveTurn();
                }
                updateUi(isSessionLive() ? "ready" : "off");
                resolve(turn.signal.aborted ? { stopReason: "cancelled" } : { answer: answer || "Done.", stopReason: "end_turn" });
              };
              const fail = (err) => {
                if (settled)
                  return;
                settled = true;
                if (activeTurn?.context === turn) {
                  clearActiveTurn();
                }
                updateUi(isSessionLive() ? "ready" : "off");
                reject(err);
              };
              const timeoutMs = extOptions.turnTimeoutMs ?? 300000;
              const timer = setTimeout(() => {
                fail(new Error(`Timed out waiting for Pi response (${timeoutMs}ms)`));
                try {
                  latestCtx?.abort?.();
                } catch {}
              }, timeoutMs);
              timer.unref?.();
              const marker = `[Hyper Call Task ${turn.taskId}]`;
              const wasAlreadyBusy = agentBusy || latestCtx?.isIdle?.() === false;
              activeTurn = {
                context: turn,
                marker,
                resolve: finish,
                reject: fail,
                timer,
                awaitingOwnRun: wasAlreadyBusy,
                lastAssistantText: ""
              };
              turn.signal.addEventListener("abort", () => {
                if (activeTurn?.context === turn) {
                  try {
                    latestCtx?.abort?.();
                  } catch {}
                  finish("");
                }
              }, { once: true });
              try {
                pi.sendUserMessage(`${marker}
[Hyper Call Context]
${turn.systemInstructions}

[Spoken Request]
${turn.prompt}`, { deliverAs: "steer" });
              } catch (err) {
                fail(err instanceof Error ? err : new Error(String(err)));
              }
            })
          });
        } finally {
          if (connectAbortController === connectController) {
            connectAbortController = null;
          }
        }
        if (shutdown || gen !== joinGeneration) {
          await nextSession.disconnect();
          throw new Error("Hyper call join was cancelled or superseded while connecting.");
        }
        if (closedBeforeAttachReason !== null || nextSession.phase === "closed") {
          await nextSession.disconnect();
          throw new Error(`hyper-headless-cli exited while finalizing session (${closedBeforeAttachReason || "closed"})`);
        }
        session = nextSession;
        attachedSession = nextSession;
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
        if (!session) {
          meetingToolNames = [];
          updateUi("off");
        }
        throw err;
      }
    };
    const joinCall = (meetingArg, ctx) => {
      const gen = ++joinGeneration;
      connectAbortController?.abort();
      return enqueueJoinOp(() => joinCallSerialized(gen, meetingArg, ctx));
    };
    const leaveCall = async (ctx) => {
      if (ctx)
        latestCtx = ctx;
      joinGeneration += 1;
      connectAbortController?.abort();
      return await enqueueJoinOp(async () => {
        if (!session) {
          return JSON.stringify({ disconnected: false, message: "Not connected to a Hyper call." });
        }
        const prev = session;
        session = null;
        meetingToolNames = [];
        await prev.disconnect();
        clearActiveTurn();
        updateUi("off");
        latestCtx?.ui?.notify?.("Left Hyper call", "info");
        return JSON.stringify({ disconnected: true });
      });
    };
    pi.on("agent_start", (_event, ctx) => {
      latestCtx = ctx;
      agentBusy = true;
      if (activeTurn?.awaitingOwnRun) {
        activeTurn.awaitingOwnRun = false;
      }
    });
    pi.on("tool_execution_start", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn || activeTurn.awaitingOwnRun || !event.toolName)
        return;
      activeTurn.context.emitProgress(`Running ${event.toolName}`);
      updateUi("working", `Running ${event.toolName}…`);
    });
    pi.on("tool_execution_end", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn || activeTurn.awaitingOwnRun || !event.toolName)
        return;
      activeTurn.context.emitProgress(event.isError ? `Failed ${event.toolName}` : `Finished ${event.toolName}`);
    });
    pi.on("message_start", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn)
        return;
      if (event.message?.role === "user" && extractMessageText(event.message).includes(activeTurn.marker)) {
        activeTurn.awaitingOwnRun = false;
      }
    });
    pi.on("message_end", (event, ctx) => {
      latestCtx = ctx;
      if (!activeTurn)
        return;
      if (event.message?.role === "user" && extractMessageText(event.message).includes(activeTurn.marker)) {
        activeTurn.awaitingOwnRun = false;
        return;
      }
      if (activeTurn.awaitingOwnRun)
        return;
      const text = extractAssistantText(event.message);
      if (text) {
        activeTurn.lastAssistantText = text;
      }
    });
    pi.on("agent_end", (event, ctx) => {
      latestCtx = ctx;
      agentBusy = false;
      if (!activeTurn)
        return;
      let markerIdx = -1;
      if (Array.isArray(event.messages)) {
        for (let i = event.messages.length - 1;i >= 0; i--) {
          const msg = event.messages[i];
          if (msg?.role === "user" && extractMessageText(msg).includes(activeTurn.marker)) {
            markerIdx = i;
            break;
          }
        }
      }
      if (activeTurn.awaitingOwnRun) {
        if (markerIdx < 0) {
          activeTurn.awaitingOwnRun = false;
          return;
        }
        activeTurn.awaitingOwnRun = false;
      }
      let finalText = activeTurn.lastAssistantText;
      if (!finalText && Array.isArray(event.messages)) {
        const stopAfter = markerIdx >= 0 ? markerIdx : -1;
        for (let i = event.messages.length - 1;i > stopAfter; i--) {
          const text = extractAssistantText(event.messages[i]);
          if (text) {
            finalText = text;
            break;
          }
        }
      }
      const turn = activeTurn;
      clearActiveTurn();
      turn.resolve(finalText);
    });
    pi.on("session_shutdown", async () => {
      shutdown = true;
      joinGeneration += 1;
      connectAbortController?.abort();
      cancelPendingLogin();
      await enqueueJoinOp(async () => {
        if (session) {
          const prev = session;
          session = null;
          meetingToolNames = [];
          await prev.disconnect();
        }
        clearActiveTurn();
      });
    });
    pi.registerCommand("hyper", {
      description: "Connect Pi to a live Hyper video call (/hyper join [meeting-code] | login [api-url] | status | leave)",
      handler: async (args, ctx) => {
        latestCtx = ctx;
        try {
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
            await leaveCall(ctx);
            return;
          }
          ctx.ui?.notify?.(session && session.phase !== "closed" ? `Hyper Call: ${session.phase} (${meetingToolNames.length} MCP tools)` : "Hyper Call: not connected. Run `/hyper join`.", "info");
        } catch (err) {
          ctx.ui?.notify?.(`Hyper command failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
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
        content: [{ type: "text", text: await leaveCall(ctx) }]
      })
    });
    pi.registerTool({
      name: "hyper_call_tool",
      label: "Hyper Call Tool",
      description: "Invoke any canonical Hyper MCP tool by name (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces).",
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
