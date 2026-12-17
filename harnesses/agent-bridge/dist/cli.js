#!/usr/bin/env node
/**
 * `hyper-agent` — Zero-dependency TypeScript harness wrapper driving
 * `hyper-headless-cli` + `hyper-lite`'s canonical `/mcp` server.
 *
 * Subcommands:
 *   hyper-agent login          [--api <url>] [--auth <url>]
 *   hyper-agent setup          [hyper-headless-cli setup args...]
 *   hyper-agent sessions       [--api <url>]
 *   hyper-agent claude-channel [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 *   hyper-agent codex-plugin   [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 *   hyper-agent mcp-server     [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 */
import { spawn } from "node:child_process";
import { listActiveCallSessions, pollDeviceLogin, startDeviceLogin } from "./auth.js";
import { resolveHeadlessCliBinary } from "./headless-cli.js";
import { HyperMcpServer } from "./mcp-server.js";
function usage() {
    return [
        "hyper-agent — connect coding-agent harnesses to live Hyper video calls via hyper-headless-cli",
        "",
        "Usage:",
        "  hyper-agent login          [--api <url>] [--auth <url>]",
        "  hyper-agent setup          [--provider openai-realtime|none] [--api-key-env OPENAI_API_KEY] ...",
        "  hyper-agent sessions       [--api <url>]",
        "  hyper-agent claude-channel [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]",
        "  hyper-agent codex-plugin   [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]",
        "  hyper-agent mcp-server     [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]",
    ].join("\n");
}
async function main(argv) {
    const [sub, ...rest] = argv;
    if (!sub || sub === "-h" || sub === "--help") {
        process.stderr.write(`${usage()}\n`);
        return 0;
    }
    if (sub === "login") {
        let apiUrl;
        let authUrl;
        for (let i = 0; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--api")
                apiUrl = rest[++i];
            else if (arg?.startsWith("--api="))
                apiUrl = arg.slice("--api=".length);
            else if (arg === "--auth")
                authUrl = rest[++i];
            else if (arg?.startsWith("--auth="))
                authUrl = arg.slice("--auth=".length);
        }
        const start = await startDeviceLogin({ apiUrl, authUrl });
        process.stderr.write(`\nSign in to Hyper:\n  Open: ${start.verificationUriComplete}\n  Code: ${start.userCode}\n\nWaiting for browser approval...\n`);
        const stored = await pollDeviceLogin(start);
        process.stderr.write(`Signed in to ${stored.apiUrl}! You can now join calls with zero arguments (/hyper:join).\n`);
        return 0;
    }
    if (sub === "setup") {
        const bin = resolveHeadlessCliBinary();
        return await new Promise((resolve, reject) => {
            const child = spawn(bin, ["setup", ...rest], { stdio: "inherit" });
            child.on("error", reject);
            child.on("exit", (code) => resolve(code ?? 0));
        });
    }
    if (sub === "sessions") {
        let apiUrl;
        for (let i = 0; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--api")
                apiUrl = rest[++i];
            else if (arg?.startsWith("--api="))
                apiUrl = arg.slice("--api=".length);
        }
        const sessions = await listActiveCallSessions({ apiUrl });
        process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
        return 0;
    }
    if (sub === "claude-channel" || sub === "codex-plugin" || sub === "mcp-server") {
        let cwd = process.cwd();
        let cliBin;
        let name = sub === "claude-channel"
            ? "claude-code"
            : sub === "codex-plugin"
                ? "codex"
                : "hyper-mcp-agent";
        let title = sub === "claude-channel"
            ? "Claude Code"
            : sub === "codex-plugin"
                ? "Codex"
                : "Hyper Agent";
        let program = sub === "claude-channel"
            ? "claude"
            : sub === "codex-plugin"
                ? "codex"
                : "agent";
        for (let i = 0; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--cwd")
                cwd = rest[++i] ?? cwd;
            else if (arg === "--name")
                name = rest[++i] ?? name;
            else if (arg === "--title")
                title = rest[++i] ?? title;
            else if (arg === "--program")
                program = rest[++i] ?? program;
            else if (arg === "--cli")
                cliBin = rest[++i];
        }
        const server = new HyperMcpServer({
            mode: sub === "claude-channel"
                ? "claude-channel"
                : sub === "codex-plugin"
                    ? "codex-queue"
                    : "standard",
            identity: {
                name,
                title,
                version: "0.2.0",
                program,
            },
            defaultCwd: cwd,
            cliBin,
        });
        server.start();
        await new Promise((resolve) => {
            process.stdin.on("end", resolve);
            process.on("SIGINT", () => {
                server.close();
                resolve();
            });
            process.on("SIGTERM", () => {
                server.close();
                resolve();
            });
        });
        return 0;
    }
    throw new Error(`Unknown subcommand "${sub}".\n\n${usage()}`);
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