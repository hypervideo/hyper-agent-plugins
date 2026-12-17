#!/usr/bin/env node
/**
 * `hyper-codex` — Connect OpenAI Codex CLI to a live Hyper video call via
 * local `hyper-headless-cli` and `codex app-server`.
 *
 * Usage:
 *   hyper-codex connect [--approve ask|all|reject] [--cwd <dir>] [--model <id>] [--meeting <code>]
 */
import { connectCodexAppServer } from "./app-server-bridge.js";
function usage() {
    return [
        "hyper-codex — connect OpenAI Codex CLI to live Hyper video calls via hyper-headless-cli",
        "",
        "Usage:",
        "  hyper-codex connect [--approve ask|all|reject] [--cwd <dir>] [--model <id>] [--meeting <code>] [--api <url>]",
    ].join("\n");
}
async function main(argv) {
    const [sub, ...rest] = argv;
    if (!sub || sub === "-h" || sub === "--help") {
        process.stderr.write(`${usage()}\n`);
        return 0;
    }
    if (sub !== "connect") {
        throw new Error(`Unknown subcommand "${sub}".\n\n${usage()}`);
    }
    let approve = "ask";
    let cwd = process.cwd();
    let model;
    let meetingCode;
    let apiUrl;
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--approve") {
            const val = rest[++i];
            if (val === "ask" || val === "all" || val === "reject")
                approve = val;
            else
                throw new Error(`Invalid --approve "${val ?? ""}"`);
        }
        else if (arg.startsWith("--approve=")) {
            const val = arg.slice("--approve=".length);
            if (val === "ask" || val === "all" || val === "reject")
                approve = val;
            else
                throw new Error(`Invalid --approve "${val}"`);
        }
        else if (arg === "--cwd") {
            cwd = rest[++i] ?? cwd;
        }
        else if (arg.startsWith("--cwd=")) {
            cwd = arg.slice("--cwd=".length) || cwd;
        }
        else if (arg === "--model") {
            model = rest[++i];
        }
        else if (arg.startsWith("--model=")) {
            model = arg.slice("--model=".length);
        }
        else if (arg === "--meeting" || arg === "--meeting-code") {
            meetingCode = rest[++i];
        }
        else if (arg.startsWith("--meeting=")) {
            meetingCode = arg.slice("--meeting=".length);
        }
        else if (arg === "--api") {
            apiUrl = rest[++i];
        }
        else if (arg.startsWith("--api=")) {
            apiUrl = arg.slice("--api=".length);
        }
        else if (!meetingCode && !arg.startsWith("-")) {
            meetingCode = arg;
        }
    }
    const running = await connectCodexAppServer({
        meetingCode,
        apiUrl,
        cwd,
        approve,
        model,
    });
    process.on("SIGINT", () => running.close());
    process.on("SIGTERM", () => running.close());
    return await running.done;
}
main(process.argv.slice(2))
    .then((code) => {
    process.exitCode = code;
})
    .catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
});
//# sourceMappingURL=cli.js.map