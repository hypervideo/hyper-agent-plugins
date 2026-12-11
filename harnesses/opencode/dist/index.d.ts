/**
 * Native OpenCode plugin for Hyper Video Calls (`@hypervideo/opencode-plugin`).
 *
 * Install via `opencode.json`:
 *   { "plugin": ["@hypervideo/opencode-plugin"] }
 *
 * Usage inside OpenCode:
 *   /hyper join hyper_link_v1.<pairing-code>
 *   /hyper status
 *   /hyper leave
 *
 * Connects the active OpenCode session directly to the Hyper call gateway over
 * WebSocket (`HyperCallSession`):
 *  - Serializes spoken prompts safely into `client.session.prompt(...)` so they
 *    never race with active tool executions
 *  - Cancels immediately via `client.session.abort(...)` when a participant
 *    says "stop"
 *  - Streams live `tool.execute.before` / `tool.execute.after` progress to the
 *    Hyper meeting activity card
 *  - Exposes `hyper_call_join`, `hyper_call_leave`, `hyper_call_status`,
 *    `hyper_post_chat`, and `hyper_call_tool` (open-canvas, transcript, etc.)
 *    as native OpenCode tools
 */
import { type ApproveMode } from "@hypervideo/agent-bridge";
/** Structural subset of `@opencode-ai/plugin`'s `PluginInput` so no runtime dep is required. */
export interface OpenCodeSessionClient {
    create?: (input?: {
        readonly body?: {
            readonly title?: string;
        };
    }) => Promise<{
        readonly data?: {
            readonly id?: string;
        };
        readonly id?: string;
    }>;
    prompt: (input: {
        readonly path: {
            readonly id: string;
        };
        readonly body: {
            readonly system?: string;
            readonly parts: ReadonlyArray<{
                readonly type: "text";
                readonly text: string;
            }>;
        };
    }) => Promise<{
        readonly data?: {
            readonly parts?: ReadonlyArray<{
                readonly type?: string;
                readonly text?: string;
            }>;
            readonly info?: {
                readonly error?: {
                    readonly message?: string;
                };
            };
        };
        readonly parts?: ReadonlyArray<{
            readonly type?: string;
            readonly text?: string;
        }>;
    }>;
    abort?: (input: {
        readonly path: {
            readonly id: string;
        };
    }) => Promise<unknown>;
}
export interface OpenCodePluginInput {
    readonly directory?: string;
    readonly worktree?: string;
    readonly client: {
        readonly session: OpenCodeSessionClient;
        readonly tui?: {
            readonly showToast?: (input: {
                readonly body: {
                    readonly title?: string;
                    readonly message: string;
                    readonly variant?: "info" | "success" | "warning" | "error";
                };
            }) => Promise<unknown>;
        };
    };
}
export interface OpenCodeToolDefinition {
    readonly description: string;
    readonly args?: Record<string, unknown>;
    readonly execute: (args: Record<string, unknown>, context: {
        readonly sessionID?: string;
    }) => Promise<string>;
}
export interface OpenCodeHooks {
    readonly config?: (config: Record<string, unknown>) => Promise<void> | void;
    readonly event?: (input: {
        readonly event: {
            readonly type: string;
            readonly properties?: Record<string, unknown>;
        };
    }) => Promise<void> | void;
    readonly "command.execute.before"?: (input: {
        readonly command: string;
        readonly sessionID?: string;
        readonly arguments?: string;
    }, output: {
        readonly parts: Array<{
            readonly type: string;
            readonly text?: string;
        }>;
    }) => Promise<void> | void;
    readonly "tool.execute.before"?: (input: {
        readonly tool: string;
        readonly sessionID?: string;
        readonly callID?: string;
    }, output: {
        readonly args?: Record<string, unknown>;
    }) => Promise<void> | void;
    readonly "tool.execute.after"?: (input: {
        readonly tool: string;
        readonly sessionID?: string;
        readonly callID?: string;
    }, output: {
        readonly title?: string;
        readonly output?: string;
        readonly metadata?: Record<string, unknown>;
    }) => Promise<void> | void;
    readonly tool?: Record<string, OpenCodeToolDefinition>;
}
export interface HyperOpenCodePluginOptions {
    readonly title?: string;
    readonly approve?: ApproveMode;
}
export declare function createHyperOpenCodePlugin(pluginOptions?: HyperOpenCodePluginOptions): (ctx: OpenCodePluginInput) => Promise<OpenCodeHooks>;
export declare const HyperOpenCodePlugin: (ctx: OpenCodePluginInput) => Promise<OpenCodeHooks>;
export default HyperOpenCodePlugin;
