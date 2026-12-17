/**
 * Zero-dependency OAuth Device Flow (`hyper_call_login`) and active session
 * discovery for Hyper Agent Plugins.
 *
 * Shares `~/.hyper/auth.json` with `hyper-headless-cli` so signing in once
 * authenticates both the local headless call client (`POST /v1/agent/join`)
 * and `hyper-lite`'s canonical `/mcp` endpoint.
 */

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
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const DEFAULT_HYPER_API_URL = "https://api.prod.hyper.video";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const AGENT_OAUTH_SCOPES =
  "calendars:read content:read content:write meetings:read meetings:write workspace-members:read workspaces:read";

export interface StoredHyperAuth {
  readonly apiUrl: string;
  readonly authUrl: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

export interface DeviceLoginStart {
  readonly apiUrl: string;
  readonly authUrl: string;
  readonly clientId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly intervalSeconds: number;
  readonly expiresInSeconds: number;
}

export interface ActiveCallSession {
  readonly sessionId: string;
  readonly meetingCode: string;
  readonly meetingName: string;
}

export function defaultAuthFilePath(): string {
  return process.env.HYPER_AUTH_FILE?.trim() || join(homedir(), ".hyper", "auth.json");
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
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
  throw new Error(
    `Refusing insecure non-HTTPS Hyper URL "${parsed.origin}". Use https:// (plain http:// is only allowed for loopback hosts).`,
  );
}

export function loadStoredAuth(authPath = defaultAuthFilePath()): StoredHyperAuth | null {
  try {
    const raw = readFileSync(authPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredHyperAuth>;
    if (
      typeof parsed.apiUrl === "string" &&
      typeof parsed.authUrl === "string" &&
      typeof parsed.clientId === "string" &&
      typeof parsed.accessToken === "string" &&
      typeof parsed.expiresAtMs === "number"
    ) {
      return parsed as StoredHyperAuth;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredAuth(
  auth: StoredHyperAuth,
  authPath = defaultAuthFilePath(),
): void {
  const absPath = resolve(authPath);
  const dir = dirname(absPath);
  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirName = basename(dir);
  if (!dirExisted || dirName === ".hyper" || dirName === "hyper") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort tightening on newly created or Hyper-owned directories.
    }
  }

  const tmpPath = join(dir, `.auth.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(auth, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, payload, 0, "utf8");
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore unlink errors during cleanup.
    }
    throw err;
  }
}

export function resolveHyperAccessToken(options?: {
  readonly apiUrl?: string;
  readonly authPath?: string;
}): { readonly apiUrl: string; readonly accessToken: string } | null {
  const explicitApiUrl = nonEmpty(options?.apiUrl) ?? nonEmpty(process.env.HYPER_API_URL);
  const validatedExplicitOrigin = explicitApiUrl ? normalizeOrigin(explicitApiUrl) : undefined;
  const stored = loadStoredAuth(options?.authPath);
  const envToken = nonEmpty(process.env.HYPER_ACCESS_TOKEN);

  if (envToken) {
    const apiUrl =
      validatedExplicitOrigin ??
      (stored && nonEmpty(stored.apiUrl) ? normalizeOrigin(stored.apiUrl) : DEFAULT_HYPER_API_URL);
    return { apiUrl, accessToken: envToken };
  }

  if (!stored || !nonEmpty(stored.accessToken) || stored.expiresAtMs <= Date.now()) {
    return null;
  }

  const storedOrigin = normalizeOrigin(stored.apiUrl);
  const targetOrigin = validatedExplicitOrigin ?? storedOrigin;
  if (targetOrigin !== storedOrigin) {
    throw new Error(
      `Refusing to send stored Hyper credentials for ${storedOrigin} to different origin ${targetOrigin}. Run \`hyper_call_login({ api_url: "${targetOrigin}" })\` (or \`hyper-headless-cli login --api-url ${targetOrigin}\`) to authenticate for ${targetOrigin}.`,
    );
  }
  return { apiUrl: targetOrigin, accessToken: stored.accessToken };
}

export async function discoverAuthOrigin(apiUrl: string): Promise<string> {
  const origin = normalizeOrigin(apiUrl);
  try {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
      headers: { accept: "application/json" },
    });
    if (res.ok) {
      const json = (await res.json()) as { authorization_servers?: unknown };
      if (
        Array.isArray(json.authorization_servers) &&
        typeof json.authorization_servers[0] === "string"
      ) {
        return normalizeOrigin(json.authorization_servers[0]);
      }
    }
  } catch {
    // Fall back to hostname convention below.
  }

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

async function registerClient(authUrl: string): Promise<string> {
  const res = await fetch(`${normalizeOrigin(authUrl)}/v1/auth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Hyper Agent Plugin",
      redirect_uris: ["http://127.0.0.1/callback"],
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OAuth client registration failed (${res.status}): ${text}`);
  }
  const json = (await res.json()) as { client_id?: unknown };
  const clientId = typeof json.client_id === "string" ? json.client_id.trim() : "";
  if (!clientId) {
    throw new Error("OAuth client registration returned no client_id.");
  }
  return clientId;
}

export async function startDeviceLogin(options?: {
  readonly apiUrl?: string;
  readonly authUrl?: string;
  readonly authPath?: string;
}): Promise<DeviceLoginStart> {
  const apiUrl = normalizeOrigin(
    nonEmpty(options?.apiUrl) ?? nonEmpty(process.env.HYPER_API_URL) ?? DEFAULT_HYPER_API_URL,
  );
  const rawAuthUrl = nonEmpty(options?.authUrl) ?? nonEmpty(process.env.HYPER_AUTH_URL);
  const authUrl = rawAuthUrl ? normalizeOrigin(rawAuthUrl) : await discoverAuthOrigin(apiUrl);

  const existing = loadStoredAuth(options?.authPath);
  const cachedClientId =
    existing && existing.authUrl === authUrl ? nonEmpty(existing.clientId) : undefined;
  let usedCachedClient = Boolean(cachedClientId);
  let clientId = cachedClientId ?? (await registerClient(authUrl));

  const requestDeviceCode = async (cid: string) => {
    const form = new URLSearchParams({
      client_id: cid,
      resource: `${apiUrl}/mcp`,
      scope: AGENT_OAUTH_SCOPES,
    });
    const res = await fetch(`${authUrl}/v1/auth/mcp/device/code`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { res, json };
  };

  let { res, json } = await requestDeviceCode(clientId);
  if (!res.ok && usedCachedClient && json.error === "invalid_client") {
    usedCachedClient = false;
    clientId = await registerClient(authUrl);
    ({ res, json } = await requestDeviceCode(clientId));
  }

  if (!res.ok) {
    throw new Error(
      `Device login start failed (${res.status}): ${String(json.error_description ?? json.error ?? res.statusText)}`,
    );
  }

  const deviceCode = typeof json.device_code === "string" ? json.device_code.trim() : "";
  const userCode = typeof json.user_code === "string" ? json.user_code.trim() : "";
  const verificationUri =
    typeof json.verification_uri === "string" ? json.verification_uri.trim() : "";
  const verificationUriComplete =
    typeof json.verification_uri_complete === "string" && json.verification_uri_complete.trim()
      ? json.verification_uri_complete.trim()
      : verificationUri;

  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error(
      "Device login start returned an incomplete response (missing device_code, user_code, or verification_uri).",
    );
  }

  return {
    apiUrl,
    authUrl,
    clientId,
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    intervalSeconds:
      typeof json.interval === "number" && json.interval >= 1 ? json.interval : 5,
    expiresInSeconds:
      typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 600,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export async function pollDeviceLogin(
  start: DeviceLoginStart,
  options?: { readonly authPath?: string; readonly signal?: AbortSignal },
): Promise<StoredHyperAuth> {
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
      device_code: start.deviceCode,
    });
    const res = await fetch(`${start.authUrl}/v1/auth/mcp/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      signal: options?.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    if (res.ok) {
      const accessToken = typeof json.access_token === "string" ? json.access_token.trim() : "";
      if (!accessToken) {
        throw new Error("Device token exchange succeeded but returned an empty access_token.");
      }
      if (options?.signal?.aborted) {
        throw new Error("Cancelled");
      }
      const expiresIn =
        typeof json.expires_in === "number" && json.expires_in > 0
          ? json.expires_in
          : 3600;
      const stored: StoredHyperAuth = {
        apiUrl: start.apiUrl,
        authUrl: start.authUrl,
        clientId: start.clientId,
        accessToken,
        expiresAtMs: Date.now() + expiresIn * 1000,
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
    throw new Error(
      `Device token exchange failed (${res.status}): ${String(json.error_description ?? err ?? res.statusText)}`,
    );
  }

  throw new Error("Device sign-in timed out before approval.");
}

/** Lists active Hyper calls the signed-in user is currently participating in. */
export async function listActiveCallSessions(options?: {
  readonly apiUrl?: string;
  readonly meetingCode?: string;
  readonly authPath?: string;
}): Promise<readonly ActiveCallSession[]> {
  const creds = resolveHyperAccessToken(options);
  if (!creds) {
    throw new Error(
      "Not signed in to Hyper yet. Call `hyper_call_login` (or run `hyper-headless-cli login`) first.",
    );
  }
  const url = new URL(`${creds.apiUrl}/v1/agent/sessions/active`);
  if (options?.meetingCode?.trim()) {
    url.searchParams.set("meetingCode", options.meetingCode.trim());
  }
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${creds.accessToken}`,
      accept: "application/json",
    },
  });
  const json = (await res.json().catch(() => ({}))) as {
    sessions?: ActiveCallSession[];
    error?: string;
    error_description?: string;
    message?: string;
  };
  if (!res.ok) {
    throw new Error(
      json.error_description ??
        json.message ??
        json.error ??
        `Failed to list active sessions (${res.status})`,
    );
  }
  return Array.isArray(json.sessions) ? json.sessions : [];
}
