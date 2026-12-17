#!/usr/bin/env node
/**
 * `hyper-agent` — Zero-dependency stdio MCP / Channels server launcher driving
 * `hyper-headless-cli` + `hyper-lite`'s canonical `/mcp` server.
 *
 * Subcommands:
 *   hyper-agent claude-channel [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 *   hyper-agent codex-plugin   [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 *   hyper-agent mcp-server     [--cwd <dir>] [--name <name>] [--title <title>] [--cli <path>]
 */
import { HyperMcpServer } from "./mcp-server.js";
function usage() {
    return [
        "hyper-agent — connect coding-agent harnesses to live Hyper video calls via hyper-headless-cli",
        "",
        "Usage:",
        "  hyper-agent claude-channel [--cwd <dir>] [--name <name>] [--title <title>] [--wake-name <alias>]... [--cli <path>]",
        "  hyper-agent codex-plugin   [--cwd <dir>] [--name <name>] [--title <title>] [--wake-name <alias>]... [--cli <path>]",
        "  hyper-agent mcp-server     [--cwd <dir>] [--name <name>] [--title <title>] [--wake-name <alias>]... [--cli <path>]",
    ].join("\n");
}
async function main(argv) {
    const [sub, ...rest] = argv;
    if (!sub || sub === "-h" || sub === "--help") {
        process.stderr.write(`${usage()}\n`);
        return 0;
    }
    if (sub === "claude-channel" || sub === "codex-plugin" || sub === "mcp-server") {
        let cwd = process.cwd();
        let cliBin;
        const wakeNames = [];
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
        for (let i = 0; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--cwd")
                cwd = rest[++i] ?? cwd;
            else if (arg === "--name")
                name = rest[++i] ?? name;
            else if (arg === "--title")
                title = rest[++i] ?? title;
            else if (arg === "--wake-name") {
                const wake = rest[++i]?.trim();
                if (wake)
                    wakeNames.push(wake);
            }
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
                ...(wakeNames.length > 0 ? { wakeNames } : {}),
            },
            defaultCwd: cwd,
            cliBin,
        });
        server.start();
        await new Promise((resolve) => {
            let shuttingDown = false;
            const shutdown = () => {
                if (shuttingDown)
                    return;
                shuttingDown = true;
                process.stdin.off("end", shutdown);
                process.off("SIGINT", shutdown);
                process.off("SIGTERM", shutdown);
                void server.close().finally(resolve);
            };
            process.stdin.once("end", shutdown);
            process.once("SIGINT", shutdown);
            process.once("SIGTERM", shutdown);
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
