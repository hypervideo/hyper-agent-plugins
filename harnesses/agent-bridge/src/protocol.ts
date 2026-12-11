/**
 * Wire-exact TypeScript definitions for the Hyper agent gateway link protocol.
 *
 * Matches `worker/agent-connector/src/lib.rs` (`Frame`, `Hello`, `Approve`, `Exit`)
 * and the ACP v1 JSON-RPC messages exchanged by `worker/agent-participant/src/agent.rs`.
 */

/** Link protocol version announced in `Hello`. */
export const LINK_PROTOCOL_VERSION = 1 as const;

/** Sentinel stdio MCP server command rewritten by the connector relay. */
export const MCP_RELAY_COMMAND = "hyper-agent" as const;

/** Sentinel stdio MCP server args rewritten by the connector relay. */
export const MCP_RELAY_ARGS = ["mcp"] as const;

/** Permission approval policy advertised in `Hello`. */
export type ApproveMode = "all" | "ask" | "reject";

export interface HelloData {
  readonly version: number;
  readonly agent: string;
  readonly approve: ApproveMode;
  readonly cwd: string;
}

export interface ExitData {
  readonly code: number | null;
}

export type JsonRpcId = string | number | null;

export interface JsonRpcMessage {
  readonly jsonrpc?: "2.0";
  readonly id?: JsonRpcId;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

/** One JSON frame carried over the gateway WebSocket (`wss://.../link`). */
export type LinkFrame =
  | { readonly channel: "hello"; readonly data: HelloData }
  | { readonly channel: "acp"; readonly data: JsonRpcMessage }
  | { readonly channel: "mcp"; readonly conn: number; readonly data: JsonRpcMessage }
  | { readonly channel: "mcp-open"; readonly conn: number }
  | { readonly channel: "mcp-close"; readonly conn: number }
  | { readonly channel: "exit"; readonly data: ExitData };

/** Tool call status values consumed by `worker/agent-participant/src/agent.rs`. */
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

/** Tool call kinds accepted by ACP v1 (`agent-client-protocol`). */
export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other";

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export interface AgentIdentity {
  /** Machine program name sent in `Hello.agent` (e.g. `"opencode"`, `"claude-code"`). */
  readonly program: string;
  /** ACP `agentInfo.name` (used by `Identity::detect` for vendor/branding). */
  readonly name: string;
  /** Human-readable tile/wake-word title (e.g. `"OpenCode"`, `"Claude Code"`, `"Antigravity"`). */
  readonly title: string;
  /** Semantic version string. */
  readonly version: string;
}

export function makeHelloFrame(
  agent: string,
  approve: ApproveMode,
  cwd: string,
): Extract<LinkFrame, { readonly channel: "hello" }> {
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

export function makeExitFrame(
  code: number | null,
): Extract<LinkFrame, { readonly channel: "exit" }> {
  return {
    channel: "exit",
    data: { code },
  };
}

/** Parses one incoming JSON frame from the gateway WebSocket, or `null` if invalid. */
export function parseLinkFrame(raw: string): LinkFrame | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("channel" in parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  switch (record.channel) {
    case "hello":
    case "acp":
    case "exit":
      if (typeof record.data !== "object" || record.data === null) {
        return null;
      }
      return parsed as LinkFrame;
    case "mcp":
      if (
        typeof record.conn !== "number" ||
        typeof record.data !== "object" ||
        record.data === null
      ) {
        return null;
      }
      return parsed as LinkFrame;
    case "mcp-open":
    case "mcp-close":
      if (typeof record.conn !== "number") {
        return null;
      }
      return parsed as LinkFrame;
    default:
      return null;
  }
}

export function serializeLinkFrame(frame: LinkFrame): string {
  return JSON.stringify(frame);
}

/** Extracts plain text from an ACP `session/prompt` `params.prompt` content block array. */
export function extractPromptText(params: Record<string, unknown> | undefined): string {
  const blocks = params?.prompt;
  if (!Array.isArray(blocks)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, unknown>).text as string);
    }
  }
  return parts.join("\n");
}

/** Extracts plain text from an ACP `session/new` `params.systemPrompt` (or `_meta.systemPrompt`), if present. */
export function extractSystemPrompt(params: Record<string, unknown> | undefined): string | null {
  const meta =
    typeof params?._meta === "object" && params._meta !== null
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const sp = params?.systemPrompt ?? meta?.systemPrompt;
  if (typeof sp === "string") {
    return sp.trim().length > 0 ? sp : null;
  }
  if (typeof sp !== "object" || sp === null) {
    return null;
  }
  const obj = sp as Record<string, unknown>;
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
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, unknown>).text as string);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/** Builds an ACP `session/update` notification frame for an assistant text chunk. */
export function makeAgentMessageChunkFrame(sessionId: string, text: string): LinkFrame {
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
export function makeToolCallFrame(
  sessionId: string,
  toolCallId: string,
  title: string,
  kind: AcpToolKind = "other",
  status: AcpToolStatus = "in_progress",
): LinkFrame {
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
export function makeToolCallUpdateFrame(
  sessionId: string,
  toolCallId: string,
  status: AcpToolStatus,
  title?: string,
): LinkFrame {
  const fields: Record<string, unknown> = { status };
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
