/**
 * Compact pairing code encoder/decoder for Hyper call gateway links.
 *
 * Allows users to paste a single short opaque token (`hyper_link_v1.<base64url>`)
 * into any harness's `/hyper join <code>` command instead of passing separate
 * `--url` and `HYPER_AGENT_LINK_TOKEN=...` arguments. Also accepts raw `--url` /
 * `HYPER_AGENT_LINK_TOKEN` strings or pasted connect commands seamlessly.
 */

export const PAIRING_PREFIX = "hyper_link_v1." as const;

export interface ParsedLinkCredentials {
  readonly url: string;
  readonly token: string;
}

function encodeBase64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeBase64Url(encoded: string): string {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const mod = padded.length % 4;
  const suffix = mod === 0 ? "" : "=".repeat(4 - mod);
  return Buffer.from(padded + suffix, "base64").toString("utf8");
}

function assertValidLinkUrl(raw: string): string {
  let parsed: URL;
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
    const isLoopback =
      host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (!isLoopback) {
      throw new Error("Plaintext ws:// links are only permitted for loopback testing; use wss://");
    }
  }
  return parsed.href;
}

/** Encodes `{ url, token }` into a single copyable `hyper_link_v1.<b64url>` pairing string. */
export function encodePairingCode(credentials: ParsedLinkCredentials): string {
  const url = assertValidLinkUrl(credentials.url);
  const token = credentials.token.trim();
  if (token.length === 0) {
    throw new Error("Hyper call link token must not be empty");
  }
  const payload = JSON.stringify({ t: token, u: url });
  return `${PAIRING_PREFIX}${encodeBase64Url(payload)}`;
}

/** Encodes `{ url, token }` into a `hyper-agent://join?url=...&token=...` deep-link URI. */
export function encodePairingUri(credentials: ParsedLinkCredentials): string {
  const url = assertValidLinkUrl(credentials.url);
  const token = credentials.token.trim();
  if (token.length === 0) {
    throw new Error("Hyper call link token must not be empty");
  }
  const params = new URLSearchParams({ url, token });
  return `hyper-agent://join?${params.toString()}`;
}

/**
 * Parses any of:
 * 1. A compact pairing code (`hyper_link_v1.<base64url>`)
 * 2. A `hyper-agent://join?url=...&token=...` deep link
 * 3. A pasted shell command containing `HYPER_AGENT_LINK_TOKEN=...` and `--url ...`
 * 4. Explicit `{ url, token }` flags (or `HYPER_AGENT_LINK_TOKEN` env fallback)
 */
export function parsePairingInput(
  input: string | ParsedLinkCredentials,
  envToken?: string,
): ParsedLinkCredentials {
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

  // 1. Compact pairing code: hyper_link_v1.<base64url>
  const codeMatch = trimmed.match(/hyper_link_v1\.([A-Za-z0-9_-]+)/);
  if (codeMatch?.[1]) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(decodeBase64Url(codeMatch[1]));
    } catch {
      throw new Error("Malformed hyper_link_v1 pairing code");
    }
    if (
      typeof decoded !== "object" ||
      decoded === null ||
      typeof (decoded as Record<string, unknown>).u !== "string" ||
      typeof (decoded as Record<string, unknown>).t !== "string"
    ) {
      throw new Error("Pairing code is missing url or token");
    }
    const { u, t } = decoded as { u: string; t: string };
    return { token: t.trim(), url: assertValidLinkUrl(u.trim()) };
  }

  // 2. Deep link: hyper-agent://join?url=...&token=...
  if (trimmed.startsWith("hyper-agent://")) {
    const deep = new URL(trimmed);
    const url = deep.searchParams.get("url")?.trim();
    const token = deep.searchParams.get("token")?.trim() || (envToken ?? "").trim();
    if (!url || !token) {
      throw new Error("hyper-agent:// link must include both url and token query parameters");
    }
    return { token, url: assertValidLinkUrl(url) };
  }

  // 3. Pasted CLI snippet (`HYPER_AGENT_LINK_TOKEN='...' ... [--url] 'wss://...'`)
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

  // 4. Whitespace-separated `<wss://...> [token]`
  const parts = trimmed.split(/\s+/);
  if (parts[0] && (parts[0].startsWith("wss://") || parts[0].startsWith("ws://"))) {
    const token = (parts[1] ?? envToken ?? "").trim();
    if (!token) {
      throw new Error("Missing link token (pass `<url> <token>` or set HYPER_AGENT_LINK_TOKEN)");
    }
    return { token, url: assertValidLinkUrl(parts[0]) };
  }

  throw new Error(
    "Unrecognized Hyper call link format. Expected a `hyper_link_v1...` pairing code, `hyper-agent://join?...` URI, or `wss://... <token>`.",
  );
}
