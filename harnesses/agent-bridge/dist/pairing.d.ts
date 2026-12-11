/**
 * Compact pairing code encoder/decoder for Hyper call gateway links.
 *
 * Allows users to paste a single short opaque token (`hyper_link_v1.<base64url>`)
 * into any harness's `/hyper join <code>` command instead of passing separate
 * `--url` and `HYPER_AGENT_LINK_TOKEN=...` arguments. Also accepts raw `--url` /
 * `HYPER_AGENT_LINK_TOKEN` strings or pasted connect commands seamlessly.
 */
export declare const PAIRING_PREFIX: "hyper_link_v1.";
export interface ParsedLinkCredentials {
    readonly url: string;
    readonly token: string;
}
/** Encodes `{ url, token }` into a single copyable `hyper_link_v1.<b64url>` pairing string. */
export declare function encodePairingCode(credentials: ParsedLinkCredentials): string;
/** Encodes `{ url, token }` into a `hyper-agent://join?url=...&token=...` deep-link URI. */
export declare function encodePairingUri(credentials: ParsedLinkCredentials): string;
/**
 * Parses any of:
 * 1. A compact pairing code (`hyper_link_v1.<base64url>`)
 * 2. A `hyper-agent://join?url=...&token=...` deep link
 * 3. A pasted shell command containing `HYPER_AGENT_LINK_TOKEN=...` and `--url ...`
 * 4. Explicit `{ url, token }` flags (or `HYPER_AGENT_LINK_TOKEN` env fallback)
 */
export declare function parsePairingInput(input: string | ParsedLinkCredentials, envToken?: string): ParsedLinkCredentials;
