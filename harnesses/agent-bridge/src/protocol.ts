/**
 * Wire-exact TypeScript definitions for `hyper-headless-cli`'s NDJSON stdio
 * bridge (`worker/headless-cli/src/bridge.rs` and `protocol.rs`) plus MCP
 * JSON-RPC 2.0 helper types.
 */

export type AgentTileState = "idle" | "listening" | "working" | "ready";

export type ListenMode = "wakeWord" | "manual";

export type AgentTaskStatus = "running" | "queued" | "completed" | "failed";

export interface AgentTask {
  readonly id: string;
  readonly title: string;
  readonly status: AgentTaskStatus;
  readonly asker?: string;
  readonly currentStep?: string;
  readonly summary?: string;
}

export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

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

export type ApproveMode = "all" | "ask" | "reject";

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

export interface AgentIdentity {
  /** Machine program name (e.g. `"opencode"`, `"claude-code"`, `"codex"`). */
  readonly program: string;
  /** Short agent identifier (e.g. `"claude-code"`). */
  readonly name: string;
  /** Human-readable tile/wake-word display name (e.g. `"Claude Code"`, `"OpenCode"`). */
  readonly title: string;
  /** Semantic version string. */
  readonly version: string;
  /** Optional extra wake-word aliases passed to `hyper-headless-cli --wake-name`. */
  readonly wakeNames?: readonly string[];
}

/** NDJSON event emitted by `hyper-headless-cli join --stdio-bridge` on stdout. */
export type BridgeEvent =
  | {
      readonly type: "ready";
      readonly session_id: string;
      readonly meeting_code: string;
      readonly meeting_name: string;
      readonly participant_id: string;
      readonly owner_user_public_id: string;
      readonly voice_enabled: boolean;
      readonly wake_word_available: boolean;
    }
  | {
      readonly type: "state";
      readonly state: AgentTileState;
      readonly listening: boolean;
      readonly listen_mode: ListenMode;
      readonly wake_word_available: boolean;
      readonly name: string;
      readonly summary?: string | null;
      readonly tasks: readonly AgentTask[];
    }
  | {
      readonly type: "task_received";
      readonly task_id: string;
      readonly speaker_id: string;
      readonly speaker: string;
      readonly request: string;
      readonly recent_transcript: string;
    }
  | {
      readonly type: "transcript";
      readonly speaker_id: string;
      readonly speaker: string;
      readonly text: string;
      readonly is_final: boolean;
    }
  | {
      readonly type: "error";
      readonly message: string;
    }
  | {
      readonly type: "ended";
      readonly reason: string;
    };

/** NDJSON command written to `hyper-headless-cli join --stdio-bridge` stdin. */
export type BridgeCommand =
  | {
      readonly type: "task_progress";
      readonly task_id: string;
      readonly step: string;
    }
  | {
      readonly type: "task_reply";
      readonly task_id: string;
      readonly spoken_summary: string;
      readonly tile_summary?: string;
    }
  | {
      readonly type: "task_failed";
      readonly task_id: string;
      readonly error: string;
    }
  | {
      readonly type: "say";
      readonly text: string;
    }
  | {
      readonly type: "set_name";
      readonly name: string;
      readonly wake_names?: readonly string[];
    }
  | {
      readonly type: "leave";
    };

/** Parses one stdout NDJSON line from `hyper-headless-cli`, or returns `null` if invalid. */
export function parseBridgeEvent(raw: string): BridgeEvent | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  switch (obj.type) {
    case "ready":
      if (
        typeof obj.session_id !== "string" ||
        typeof obj.meeting_code !== "string" ||
        typeof obj.participant_id !== "string"
      ) {
        return null;
      }
      return parsed as BridgeEvent;
    case "state":
      if (typeof obj.state !== "string" || typeof obj.name !== "string") {
        return null;
      }
      return parsed as BridgeEvent;
    case "task_received":
      if (
        typeof obj.task_id !== "string" ||
        typeof obj.request !== "string" ||
        typeof obj.speaker !== "string"
      ) {
        return null;
      }
      return parsed as BridgeEvent;
    case "transcript":
      if (typeof obj.text !== "string" || typeof obj.speaker !== "string") {
        return null;
      }
      return parsed as BridgeEvent;
    case "error":
      if (typeof obj.message !== "string") return null;
      return parsed as BridgeEvent;
    case "ended":
      if (typeof obj.reason !== "string") return null;
      return parsed as BridgeEvent;
    default:
      return null;
  }
}

export function serializeBridgeCommand(command: BridgeCommand): string {
  return JSON.stringify(command);
}
