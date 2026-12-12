#!/usr/bin/env node
/**
 * `hyper-agent` — Zero-dependency CLI bridging coding-agent harnesses to Hyper video calls.
 *
 * Subcommands:
 *   hyper-agent claude-channel [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]
 *   hyper-agent mcp-server     [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]
 *   hyper-agent connect        [--approve ask|all|reject] [--cwd <dir>] [--agent <name>] <pairing-code|url> [token] -- <acp-cmd...>
 *   hyper-agent mcp            --socket <path>
 *   hyper-agent encode-code    <url> <token>
 */
import { runAcpRelay, runMcpSocketProxy } from "./acp-relay.js";
import { pollDeviceLogin, requestZeroArgCallJoin, startDeviceLogin } from "./auth.js";
import { HyperMcpServer } from "./mcp-server.js";
import { encodePairingCode } from "./pairing.js";
function usage() {
    return [
        "hyper-agent — connect coding-agent harnesses to live Hyper video calls",
        "",
        "Usage:",
        "  hyper-agent login          [--api <url>] [--auth <url>]",
        "  hyper-agent claude-channel [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]",
        "  hyper-agent codex-plugin   [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]",
        "  hyper-agent mcp-server     [--approve ask|all|reject] [--cwd <dir>] [--name <name>] [--title <title>]",
        "  hyper-agent connect        [--approve ask|all|reject] [--cwd <dir>] [--agent <name>] <pairing-code|url> [token] -- <acp-cmd...>",
        "  hyper-agent mcp            --socket <path>",
        "  hyper-agent encode-code    <url> <token>",
    ].join("\n");
}
function parseApprove(raw) {
    if (!raw || raw === "ask")
        return "ask";
    if (raw === "all" || raw === "reject")
        return raw;
    throw new Error(`Invalid --approve value "${raw}". Expected ask, all, or reject.`);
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
    if (sub === "encode-code") {
        const [url, token] = rest;
        if (!url || !token) {
            throw new Error("Usage: hyper-agent encode-code <url> <token>");
        }
        process.stdout.write(`${encodePairingCode({ url, token })}\n`);
        return 0;
    }
    if (sub === "mcp") {
        let socketPath;
        for (let i = 0; i < rest.length; i++) {
            if (rest[i] === "--socket") {
                socketPath = rest[++i];
            }
        }
        if (!socketPath) {
            throw new Error("Usage: hyper-agent mcp --socket <path>");
        }
        return await runMcpSocketProxy(socketPath);
    }
    if (sub === "claude-channel" || sub === "codex-plugin" || sub === "mcp-server") {
        let approve = "ask";
        let cwd = process.cwd();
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
            if (arg === "--approve")
                approve = parseApprove(rest[++i]);
            else if (arg === "--cwd")
                cwd = rest[++i] ?? cwd;
            else if (arg === "--name")
                name = rest[++i] ?? name;
            else if (arg === "--title")
                title = rest[++i] ?? title;
            else if (arg === "--program")
                program = rest[++i] ?? program;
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
                version: "0.1.0",
                program,
            },
            defaultCwd: cwd,
            defaultApprove: approve,
        });
        server.start();
        // Auto-join when preconfigured via environment variables.
        const envLink = process.env.HYPER_AGENT_LINK ?? process.env.HYPER_AGENT_LINK_URL;
        if (envLink) {
            try {
                await server.joinCall({
                    link: envLink,
                    token: process.env.HYPER_AGENT_LINK_TOKEN,
                    cwd,
                    approve,
                });
            }
            catch (err) {
                process.stderr.write(`[hyper-agent] Auto-join failed: ${err instanceof Error ? err.message : String(err)}\n`);
            }
        }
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
    if (sub === "connect") {
        let approve = "ask";
        let cwd = process.cwd();
        let agentName;
        let urlFlag;
        let tokenFlag;
        const positional = [];
        let command = [];
        for (let i = 0; i < rest.length; i++) {
            const arg = rest[i];
            if (arg === "--") {
                command = rest.slice(i + 1);
                break;
            }
            if (arg === "--approve")
                approve = parseApprove(rest[++i]);
            else if (arg.startsWith("--approve="))
                approve = parseApprove(arg.slice("--approve=".length));
            else if (arg === "--cwd")
                cwd = rest[++i] ?? cwd;
            else if (arg.startsWith("--cwd="))
                cwd = arg.slice("--cwd=".length) || cwd;
            else if (arg === "--agent")
                agentName = rest[++i];
            else if (arg.startsWith("--agent="))
                agentName = arg.slice("--agent=".length);
            else if (arg === "--url")
                urlFlag = rest[++i];
            else if (arg.startsWith("--url="))
                urlFlag = arg.slice("--url=".length);
            else if (arg === "--token")
                tokenFlag = rest[++i];
            else if (arg.startsWith("--token="))
                tokenFlag = arg.slice("--token=".length);
            else
                positional.push(arg);
        }
        let linkPrimary = urlFlag ?? positional[0];
        let linkToken = tokenFlag ?? (urlFlag ? positional[0] : positional[1]);
        if (command.length === 0) {
            throw new Error("Usage: hyper-agent connect [--approve ask|all|reject] [--cwd <dir>] [--url <url>] [pairing-code|url] [token] -- <acp-cmd...>");
        }
        if (!linkPrimary) {
            const approved = await requestZeroArgCallJoin({
                agentName: agentName ?? command[0] ?? "Local agent",
                cwd,
                onStatus: (msg) => process.stderr.write(`[hyper-agent] ${msg}\n`),
            });
            linkPrimary = approved.url;
            linkToken = approved.token;
        }
        const linkInput = linkToken ? `${linkPrimary} ${linkToken}` : linkPrimary;
        return await runAcpRelay({
            link: linkInput,
            envToken: tokenFlag ?? process.env.HYPER_AGENT_LINK_TOKEN,
            command,
            agentName,
            cwd,
            approve,
        });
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