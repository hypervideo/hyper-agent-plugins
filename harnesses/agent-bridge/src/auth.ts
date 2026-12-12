/**
 * Zero-dependency OAuth Device Flow (`hyper login`) and zero-arg call join
 * client for Hyper Agent Plugins.
 *
 * Uses Hyper's existing RFC 8628 MCP OAuth Device Authorization server
 * (`/.well-known/oauth-protected-resource/mcp` -> `/v1/auth/mcp/device/code`
 * -> `/v1/auth/mcp/token`) and `/v1/agent/join-requests` for 1-click in-call
 * approval without copying any pairing hash.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_HYPER_API_URL = "https://api.hyper.video";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const AGENT_OAUTH_SCOPES = "workspaces:read meetings:read meetings:write";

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

export interface ZeroArgJoinOptions {
  readonly agentName: string;
  readonly vendor?: "claude" | "openai" | "gemini" | "unknown";
  readonly cwd?: string;
  readonly hostname?: string;
  readonly meetingCode?: string;
  readonly apiUrl?: string;
  readonly authPath?: string;
  readonly signal?: AbortSignal;
  readonly onStatus?: (message: string) => void;
}

export interface ApprovedCallJoin {
  readonly url: string;
  readonly token: string;
  readonly meetingName?: string;
  readonly meetingCode?: string;
}

export function defaultAuthFilePath(): string {
  return process.env.HYPER_AUTH_FILE?.trim() || join(homedir(), ".hyper", "auth.json");
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  return parsed.origin;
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
  mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
  writeFileSync(authPath, `${JSON.stringify(auth, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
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
  if (typeof json.client_id !== "string" || !json.client_id) {
    throw new Error("OAuth client registration returned no client_id.");
  }
  return json.client_id;
}

export async function startDeviceLogin(options?: {
  readonly apiUrl?: string;
  readonly authUrl?: string;
  readonly authPath?: string;
}): Promise<DeviceLoginStart> {
  const apiUrl = normalizeOrigin(
    options?.apiUrl ?? process.env.HYPER_API_URL ?? DEFAULT_HYPER_API_URL,
  );
  const authUrl = options?.authUrl
    ? normalizeOrigin(options.authUrl)
    : process.env.HYPER_AUTH_URL
      ? normalizeOrigin(process.env.HYPER_AUTH_URL)
      : await discoverAuthOrigin(apiUrl);

  const existing = loadStoredAuth(options?.authPath);
  const clientId =
    existing && existing.authUrl === authUrl && existing.clientId
      ? existing.clientId
      : await registerClient(authUrl);

  const form = new URLSearchParams({
    client_id: clientId,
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
  if (!res.ok) {
    throw new Error(
      `Device login start failed (${res.status}): ${String(json.error_description ?? json.error ?? res.statusText)}`,
    );
  }

  return {
    apiUrl,
    authUrl,
    clientId,
    deviceCode: String(json.device_code ?? ""),
    userCode: String(json.user_code ?? ""),
    verificationUri: String(json.verification_uri ?? ""),
    verificationUriComplete: String(
      json.verification_uri_complete ?? json.verification_uri ?? "",
    ),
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
    await sleep(intervalMs, options?.signal);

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
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    if (res.ok && typeof json.access_token === "string") {
      const expiresIn =
        typeof json.expires_in === "number" && json.expires_in > 0
          ? json.expires_in
          : 3600;
      const stored: StoredHyperAuth = {
        apiUrl: start.apiUrl,
        authUrl: start.authUrl,
        clientId: start.clientId,
        accessToken: json.access_token,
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

export async function requestZeroArgCallJoin(
  options: ZeroArgJoinOptions,
): Promise<ApprovedCallJoin> {
  const stored = loadStoredAuth(options.authPath);
  const envToken = process.env.HYPER_ACCESS_TOKEN?.trim();
  const accessToken = envToken || stored?.accessToken;
  const apiUrl = normalizeOrigin(
    options.apiUrl ??
      process.env.HYPER_API_URL ??
      stored?.apiUrl ??
      DEFAULT_HYPER_API_URL,
  );

  if (!accessToken) {
    throw new Error(
      "Not signed in to Hyper yet. Call `hyper_call_login` (or run `hyper-agent login`) once, or pass a one-time `hyper_link_v1...` pairing code.",
    );
  }
  if (!envToken && stored && stored.expiresAtMs <= Date.now()) {
    throw new Error(
      "Your Hyper sign-in expired. Call `hyper_call_login` (or run `hyper-agent login`) to refresh it.",
    );
  }

  const createRes = await fetch(`${apiUrl}/v1/agent/join-requests`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      agentName: options.agentName,
      ...(options.vendor ? { vendor: options.vendor } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      hostname: options.hostname ?? osHostname(),
      ...(options.meetingCode ? { meetingCode: options.meetingCode } : {}),
    }),
  });
  const created = (await createRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!createRes.ok) {
    throw new Error(
      String(
        created.error_description ??
          created.error ??
          `Could not request call join (${createRes.status})`,
      ),
    );
  }

  const requestId = String(created.requestId ?? "");
  const meetingName =
    typeof created.meetingName === "string" ? created.meetingName : undefined;
  const meetingCode =
    typeof created.meetingCode === "string" ? created.meetingCode : undefined;
  const expiresAtMs =
    typeof created.expiresAtMs === "number"
      ? created.expiresAtMs
      : Date.now() + 90_000;

  options.onStatus?.(
    meetingName
      ? `Waiting for your 1-click approval inside "${meetingName}"…`
      : "Waiting for your 1-click approval inside your active Hyper call…",
  );

  while (Date.now() < expiresAtMs + 5_000) {
    await sleep(1_000, options.signal);

    const pollRes = await fetch(
      `${apiUrl}/v1/agent/join-requests/${encodeURIComponent(requestId)}`,
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
        },
      },
    );
    const poll = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!pollRes.ok) {
      throw new Error(
        String(
          poll.error_description ??
            poll.error ??
            `Join approval poll failed (${pollRes.status})`,
        ),
      );
    }

    if (
      poll.status === "approved" &&
      typeof poll.url === "string" &&
      typeof poll.token === "string"
    ) {
      return {
        url: poll.url,
        token: poll.token,
        meetingName,
        meetingCode,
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
