/**
 * Zero-dependency OAuth Device Flow (`hyper login`) and zero-arg call join
 * client for Hyper Agent Plugins.
 *
 * Uses Hyper's existing RFC 8628 MCP OAuth Device Authorization server
 * (`/.well-known/oauth-protected-resource/mcp` -> `/v1/auth/mcp/device/code`
 * -> `/v1/auth/mcp/token`) and `/v1/agent/join-requests` for 1-click in-call
 * approval without copying any pairing hash.
 */
export declare const DEFAULT_HYPER_API_URL = "https://api.hyper.video";
export declare const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export declare const AGENT_OAUTH_SCOPES = "workspaces:read meetings:read meetings:write";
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
export declare function defaultAuthFilePath(): string;
export declare function loadStoredAuth(authPath?: string): StoredHyperAuth | null;
export declare function saveStoredAuth(auth: StoredHyperAuth, authPath?: string): void;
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
export declare function requestZeroArgCallJoin(options: ZeroArgJoinOptions): Promise<ApprovedCallJoin>;
