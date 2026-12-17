/**
 * Native OpenCode plugin for Hyper Video Calls (`@hypervideo/opencode-plugin`).
 *
 * Install via `opencode.json`:
 *   { "plugin": ["@hypervideo/opencode-plugin"] }
 *
 * Usage inside OpenCode:
 *   /hyper login
 *   /hyper join [meeting-code]
 *   /hyper status
 *   /hyper leave
 *
 * Drives local `hyper-headless-cli join --stdio-bridge` + `hyper-lite`'s
 * canonical `/mcp` server via `HyperCallSession`:
 *  - Serializes incoming spoken tasks safely into `client.session.prompt(...)`
 *  - Streams live `tool.execute.before` / `tool.execute.after` progress to the
 *    Hyper agent tile task list
 *  - Exposes `hyper_call_login`, `hyper_call_join`, `hyper_call_leave`,
 *    `hyper_call_status`, `hyper_call_say`, and `hyper_call_tool` (canonical
 *    Hyper MCP) as native OpenCode tools
 */
import { type HyperLiteMcpClient } from "@hypervideo/agent-bridge";
/** Minimal structural subset of Zod / `@opencode-ai/plugin`'s `tool.schema`. */
export interface OpenCodeZodType {
    optional(): OpenCodeZodType;
    describe(description: string): OpenCodeZodType;
}
export interface OpenCodeZodSchema {
    string(): OpenCodeZodType;
    unknown(): OpenCodeZodType;
    record(key: OpenCodeZodType, value: OpenCodeZodType): OpenCodeZodType;
}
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
    readonly cliBin?: string;
    readonly cliCommand?: readonly string[];
    readonly mcpClient?: HyperLiteMcpClient | null;
    /** Optional Zod schema builder override (defaults to `@opencode-ai/plugin` `tool.schema` or `zod`). */
    readonly schema?: OpenCodeZodSchema;
}
export declare function createHyperOpenCodePlugin(pluginOptions?: HyperOpenCodePluginOptions): (ctx: OpenCodePluginInput) => Promise<OpenCodeHooks>;
export declare const HyperOpenCodePlugin: (ctx: OpenCodePluginInput) => Promise<OpenCodeHooks>;
export default HyperOpenCodePlugin;
