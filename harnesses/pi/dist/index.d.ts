/**
 * Native Pi Coding Agent extension for Hyper Video Calls (`@hypervideo/pi-hyper`).
 *
 * Install:
 *   pi install npm:@hypervideo/pi-hyper
 *
 * Usage inside Pi:
 *   /hyper join hyper_link_v1.<pairing-code>
 *   /hyper status
 *   /hyper leave
 *
 * Integrates natively with Pi's ExtensionAPI:
 *  - Registers `/hyper` slash command + `hyper_call_join`, `hyper_call_leave`,
 *    `hyper_post_chat`, and `hyper_call_tool` (open-canvas, transcript, etc.)
 *  - Displays live connection state in Pi's TUI via `ctx.ui.setStatus` & `setWidget`
 *  - Feeds spoken call requests straight into Pi via `pi.sendUserMessage(...)`
 *  - Streams `tool_execution_start` / `tool_execution_end` live to the call tile
 *  - Aborts running turns immediately via `ctx.abort()` on spoken "stop"
 */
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
export default function hyperPiExtension(pi: PiExtensionAPI): void;
