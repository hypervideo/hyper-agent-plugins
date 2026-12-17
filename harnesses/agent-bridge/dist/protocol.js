/**
 * Wire-exact TypeScript definitions for `hyper-headless-cli`'s NDJSON stdio
 * bridge (`worker/headless-cli/src/bridge.rs` and `protocol.rs`) plus MCP
 * JSON-RPC 2.0 helper types.
 */
/** Parses one stdout NDJSON line from `hyper-headless-cli`, or returns `null` if invalid. */
export function parseBridgeEvent(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    }
    catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null)
        return null;
    const obj = parsed;
    switch (obj.type) {
        case "ready":
            if (typeof obj.session_id !== "string" ||
                typeof obj.meeting_code !== "string" ||
                typeof obj.participant_id !== "string") {
                return null;
            }
            return parsed;
        case "state":
            if (typeof obj.state !== "string" || typeof obj.name !== "string") {
                return null;
            }
            return parsed;
        case "task_received":
            if (typeof obj.task_id !== "string" ||
                typeof obj.request !== "string" ||
                typeof obj.speaker !== "string") {
                return null;
            }
            return parsed;
        case "transcript":
            if (typeof obj.text !== "string" || typeof obj.speaker !== "string") {
                return null;
            }
            return parsed;
        case "error":
            if (typeof obj.message !== "string")
                return null;
            return parsed;
        case "ended":
            if (typeof obj.reason !== "string")
                return null;
            return parsed;
        default:
            return null;
    }
}
export function serializeBridgeCommand(command) {
    return JSON.stringify(command);
}
//# sourceMappingURL=protocol.js.map