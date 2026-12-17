/**
 * Zero-dependency OAuth Device Flow (`hyper_call_login`) and active session
 * discovery for Hyper Agent Plugins.
 *
 * Shares `~/.hyper/auth.json` with `hyper-headless-cli` so signing in once
 * authenticates both the local headless call client (`POST /v1/agent/join`)
 * and `hyper-lite`'s canonical `/mcp` endpoint.
 */
export declare const DEFAULT_HYPER_API_URL = "https://api.prod.hyper.video";
export declare const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export declare const AGENT_OAUTH_SCOPES = "calendars:read content:read content:write meetings:read meetings:write workspace-members:read workspaces:read";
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
export declare function defaultAuthFilePath(): string;
export declare function normalizeOrigin(raw: string): string;
export declare function loadStoredAuth(authPath?: string): StoredHyperAuth | null;
export declare function saveStoredAuth(auth: StoredHyperAuth, authPath?: string): void;
export declare function resolveHyperAccessToken(options?: {
    readonly apiUrl?: string;
    readonly authPath?: string;
}): {
    readonly apiUrl: string;
    readonly accessToken: string;
} | null;
export declare function discoverAuthOrigin(apiUrl: string): Promise<string>;
export declare function startDeviceLogin(options?: {
    readonly apiUrl?: string;
    readonly authUrl?: string;
    readonly authPath?: string;
}): Promise<DeviceLoginStart>;
export declare function pollDeviceLogin(start: DeviceLoginStart, options?: {
    readonly authPath?: string;
    readonly signal?: AbortSignal;
}): Promise<StoredHyperAuth>;
/** Lists active Hyper calls the signed-in user is currently participating in. */
export declare function listActiveCallSessions(options?: {
    readonly apiUrl?: string;
    readonly meetingCode?: string;
    readonly authPath?: string;
}): Promise<readonly ActiveCallSession[]>;
