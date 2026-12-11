/**
 * Zero-native-binary ACP subprocess relay & Unix-socket MCP bridge.
 *
 * Drop-in TypeScript replacement for the Rust `hyper-agent connect` and
 * `hyper-agent mcp --socket <path>` CLI:
 *  - Connects to the Hyper gateway WebSocket (`Authorization: Bearer <token>`)
 *  - Listens on a private `0600` Unix domain socket multiplexing `mcp-open` /
 *    `mcp` / `mcp-close` frames for the spawned ACP child's `hyper-call` MCP server
 *  - Rewrites any `hyper-call` stdio MCP entry in `session/new` so it invokes
 *    `node <cli.js> mcp --socket <path>` (zero Rust binary download required!)
 *  - Handles `session/request_permission` according to `approve: "ask" | "all" | "reject"`
 */
import { type ParsedLinkCredentials } from "./pairing.js";
import type { ApproveMode, JsonRpcMessage } from "./protocol.js";
export interface AcpRelayOptions {
    /** Pairing code (`hyper_link_v1...`), URI, or `{ url, token }`. */
    readonly link: string | ParsedLinkCredentials;
    readonly envToken?: string;
    /** Command and arguments for the ACP agent subprocess (e.g. `["codex-acp"]`). */
    readonly command: readonly string[];
    /** Override the `Hello.agent` name (defaults to `command[0]`). */
    readonly agentName?: string;
    readonly cwd?: string;
    readonly approve?: ApproveMode;
    /** Command prefix invoked by the ACP child for the `hyper-call` MCP server. */
    readonly mcpCommand?: readonly string[];
    /** Optional custom permission resolver (used in tests or non-TTY harnesses). */
    readonly onPermission?: (params: Record<string, unknown>) => Promise<string | null>;
    readonly log?: (line: string) => void;
    readonly env?: NodeJS.ProcessEnv;
}
/**
 * Rewrites any `hyper-call` stdio entry inside `session/new.params.mcpServers`
 * so the ACP subprocess connects to our local Unix-socket MCP bridge instead of
 * expecting a native Rust `hyper-agent` binary on `$PATH`.
 */
export declare function rewriteSessionNewMcpServers(msg: JsonRpcMessage, mcpCommand: readonly string[], socketPath: string): JsonRpcMessage;
/**
 * Runs a full ACP subprocess bridge until either the link closes or the child exits.
 * Returns the child exit code (0 on clean shutdown).
 */
export declare function runAcpRelay(options: AcpRelayOptions): Promise<number>;
/**
 * Stdio <-> Unix socket proxy invoked by ACP children as `hyper-agent mcp --socket <path>`.
 */
export declare function runMcpSocketProxy(socketPath: string): Promise<number>;
