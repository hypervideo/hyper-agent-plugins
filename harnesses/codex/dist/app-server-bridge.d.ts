/**
 * Native bridge connecting Hyper Video Calls (`HyperCallSession` over
 * `hyper-headless-cli`) directly onto OpenAI Codex CLI's built-in JSON-RPC
 * `codex app-server` subprocess.
 */
import { type ApproveMode, HyperCallSession, type HyperLiteMcpClient } from "@hypervideo/agent-bridge";
export interface CodexAppServerBridgeOptions {
    /** Optional meeting short code when participating in multiple active calls. */
    readonly meetingCode?: string;
    /** Optional specific meeting session ID. */
    readonly sessionId?: string;
    readonly apiUrl?: string;
    readonly cwd?: string;
    readonly approve?: ApproveMode;
    /** Command to spawn Codex app-server (defaults to `["codex", "app-server"]`). */
    readonly command?: readonly string[];
    /** Override `hyper-headless-cli` binary path. */
    readonly cliBin?: string;
    /** Full custom command argv for `hyper-headless-cli` (used in tests). */
    readonly cliCommand?: readonly string[];
    /** Optional custom canonical MCP client (used in tests). */
    readonly mcpClient?: HyperLiteMcpClient | null;
    /** Optional model override passed to `thread/start`. */
    readonly model?: string;
    readonly log?: (line: string) => void;
    readonly env?: NodeJS.ProcessEnv;
}
export interface RunningCodexBridge {
    readonly session: HyperCallSession;
    readonly done: Promise<number>;
    readonly close: () => void;
}
export declare function connectCodexAppServer(options?: CodexAppServerBridgeOptions): Promise<RunningCodexBridge>;
