/**
 * Wire-exact TypeScript definitions for the Hyper agent gateway link protocol.
 *
 * Matches `worker/agent-connector/src/lib.rs` (`Frame`, `Hello`, `Approve`, `Exit`)
 * and the ACP v1 JSON-RPC messages exchanged by `worker/agent-participant/src/agent.rs`.
 */
/** Link protocol version announced in `Hello`. */
export const LINK_PROTOCOL_VERSION = 1;
/** Sentinel stdio MCP server command rewritten by the connector relay. */
export const MCP_RELAY_COMMAND = "hyper-agent";
/** Sentinel stdio MCP server args rewritten by the connector relay. */
export const MCP_RELAY_ARGS = ["mcp"];
export function makeHelloFrame(agent, approve, cwd) {
    return {
        channel: "hello",
        data: {
            version: LINK_PROTOCOL_VERSION,
            agent,
            approve,
            cwd,
        },
    };
}
export function makeExitFrame(code) {
    return {
        channel: "exit",
        data: { code },
    };
}
/** Parses one incoming JSON frame from the gateway WebSocket, or `null` if invalid. */
export function parseLinkFrame(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return null;
    }
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    }
    catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null || !("channel" in parsed)) {
        return null;
    }
    const record = parsed;
    switch (record.channel) {
        case "hello":
        case "acp":
        case "exit":
            if (typeof record.data !== "object" || record.data === null) {
                return null;
            }
            return parsed;
        case "mcp":
            if (typeof record.conn !== "number" ||
                typeof record.data !== "object" ||
                record.data === null) {
                return null;
            }
            return parsed;
        case "mcp-open":
        case "mcp-close":
            if (typeof record.conn !== "number") {
                return null;
            }
            return parsed;
        default:
            return null;
    }
}
export function serializeLinkFrame(frame) {
    return JSON.stringify(frame);
}
/** Extracts plain text from an ACP `session/prompt` `params.prompt` content block array. */
export function extractPromptText(params) {
    const blocks = params?.prompt;
    if (!Array.isArray(blocks)) {
        return "";
    }
    const parts = [];
    for (const block of blocks) {
        if (typeof block === "object" &&
            block !== null &&
            block.type === "text" &&
            typeof block.text === "string") {
            parts.push(block.text);
        }
    }
    return parts.join("\n");
}
/** Extracts plain text from an ACP `session/new` `params.systemPrompt` (or `_meta.systemPrompt`), if present. */
export function extractSystemPrompt(params) {
    const meta = typeof params?._meta === "object" && params._meta !== null
        ? params._meta
        : undefined;
    const sp = params?.systemPrompt ?? meta?.systemPrompt;
    if (typeof sp === "string") {
        return sp.trim().length > 0 ? sp : null;
    }
    if (typeof sp !== "object" || sp === null) {
        return null;
    }
    const obj = sp;
    if (typeof obj.append === "string" && obj.append.trim().length > 0) {
        return obj.append;
    }
    const content = obj.content;
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return null;
    }
    const parts = [];
    for (const block of content) {
        if (typeof block === "object" &&
            block !== null &&
            typeof block.text === "string") {
            parts.push(block.text);
        }
    }
    return parts.length > 0 ? parts.join("\n") : null;
}
/** Builds an ACP `session/update` notification frame for an assistant text chunk. */
export function makeAgentMessageChunkFrame(sessionId, text) {
    return {
        channel: "acp",
        data: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
                sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                        type: "text",
                        text,
                    },
                },
            },
        },
    };
}
/** Builds an ACP `session/update` notification frame for starting a tool call. */
export function makeToolCallFrame(sessionId, toolCallId, title, kind = "other", status = "in_progress") {
    return {
        channel: "acp",
        data: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
                sessionId,
                update: {
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title,
                    kind,
                    status,
                },
            },
        },
    };
}
/** Builds an ACP `session/update` notification frame for updating a tool call's status. */
export function makeToolCallUpdateFrame(sessionId, toolCallId, status, title) {
    const fields = { status };
    if (title !== undefined) {
        fields.title = title;
    }
    return {
        channel: "acp",
        data: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
                sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    ...fields,
                },
            },
        },
    };
}
//# sourceMappingURL=protocol.js.map