/**
 * Native Pi Coding Agent extension for Hyper Video Calls (`@hypervideo/pi-hyper`).
 *
 * Install:
 *   pi install git:github.com/hypervideo/hyper-agent-plugins
 *
 * Usage inside Pi:
 *   /hyper login
 *   /hyper join [meeting-code]
 *   /hyper status
 *   /hyper leave
 *
 * Drives local `hyper-headless-cli join --stdio-bridge` + `hyper-lite`'s
 * canonical `/mcp` server via `HyperCallSession`.
 */
import { type HyperLiteMcpClient } from "@hypervideo/agent-bridge";
/** Structural subset of Pi's `ExtensionContext` / `ExtensionAPI` (zero runtime peer dep). */
export interface PiUiContext {
    readonly notify?: (message: string, level?: "info" | "warning" | "error") => void;
    readonly setStatus?: (key: string, text: string | undefined) => void;
    readonly setWidget?: (key: string, lines: readonly string[] | undefined) => void;
}
export interface PiExtensionContext {
    readonly cwd?: string;
    readonly ui?: PiUiContext;
    readonly abort?: () => void;
    readonly isIdle?: () => boolean;
}
export interface PiToolResult {
    readonly content: ReadonlyArray<{
        readonly type: "text";
        readonly text: string;
    }>;
    readonly details?: Record<string, unknown>;
}
export interface PiToolDefinition {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: PiExtensionContext) => Promise<PiToolResult>;
}
export interface PiEventPayload {
    readonly toolCallId?: string;
    readonly toolName?: string;
    readonly isError?: boolean;
    readonly message?: {
        readonly role?: string;
        readonly content?: string | ReadonlyArray<{
            readonly type?: string;
            readonly text?: string;
        }>;
    };
    readonly messages?: ReadonlyArray<{
        readonly role?: string;
        readonly content?: string | ReadonlyArray<{
            readonly type?: string;
            readonly text?: string;
        }>;
    }>;
}
export interface PiExtensionAPI {
    readonly on: (event: string, handler: (event: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>) => void;
    readonly registerCommand: (name: string, def: {
        readonly description: string;
        readonly handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    }) => void;
    readonly registerTool: (def: PiToolDefinition) => void;
    readonly sendUserMessage: (content: string, options?: {
        readonly deliverAs?: "steer" | "followUp";
    }) => void;
}
export interface HyperPiExtensionOptions {
    readonly cliBin?: string;
    readonly cliCommand?: readonly string[];
    readonly mcpClient?: HyperLiteMcpClient | null;
    /** Maximum time to wait for Pi to emit `agent_end` before failing the turn (default 300000ms). */
    readonly turnTimeoutMs?: number;
}
export declare function createHyperPiExtension(extOptions?: HyperPiExtensionOptions): (pi: PiExtensionAPI) => void;
declare const _default: (pi: PiExtensionAPI) => void;
export default _default;
