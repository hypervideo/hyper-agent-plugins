#!/usr/bin/env node
/**
 * `hyper-codex` — Connect OpenAI Codex CLI to a live Hyper video call without `curl | sh`.
 *
 * Usage:
 *   hyper-codex connect [--approve ask|all|reject] [--cwd <dir>] [--model <id>] [--acp] <pairing-code>
 */

import { type ApproveMode, requestZeroArgCallJoin } from "@hypervideo/agent-bridge";
import { connectCodexAcp, connectCodexAppServer } from "./app-server-bridge.js";

function usage(): string {
  return [
    "hyper-codex — connect OpenAI Codex CLI to live Hyper video calls",
    "",
    "Usage:",
    "  hyper-codex connect [--approve ask|all|reject] [--cwd <dir>] [--model <id>] [--acp] [pairing-code|url] [token]",
  ].join("\n");
}

async function main(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    process.stderr.write(`${usage()}\n`);
    return 0;
  }
  if (sub !== "connect") {
    throw new Error(`Unknown subcommand "${sub}".\n\n${usage()}`);
  }

  let approve: ApproveMode = "ask";
  let cwd = process.cwd();
  let model: string | undefined;
  let urlFlag: string | undefined;
  let tokenFlag: string | undefined;
  let useAcp = false;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--approve") {
      const val = rest[++i];
      if (val === "ask" || val === "all" || val === "reject") approve = val;
      else throw new Error(`Invalid --approve "${val ?? ""}"`);
    } else if (arg.startsWith("--approve=")) {
      const val = arg.slice("--approve=".length);
      if (val === "ask" || val === "all" || val === "reject") approve = val;
      else throw new Error(`Invalid --approve "${val}"`);
    } else if (arg === "--cwd") {
      cwd = rest[++i] ?? cwd;
    } else if (arg.startsWith("--cwd=")) {
      cwd = arg.slice("--cwd=".length) || cwd;
    } else if (arg === "--model") {
      model = rest[++i];
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--url") {
      urlFlag = rest[++i];
    } else if (arg.startsWith("--url=")) {
      urlFlag = arg.slice("--url=".length);
    } else if (arg === "--token") {
      tokenFlag = rest[++i];
    } else if (arg.startsWith("--token=")) {
      tokenFlag = arg.slice("--token=".length);
    } else if (arg === "--acp") {
      useAcp = true;
    } else {
      positional.push(arg);
    }
  }

  let linkPrimary = urlFlag ?? positional[0];
  let linkToken = tokenFlag ?? (urlFlag ? positional[0] : positional[1]);

  if (!linkPrimary) {
    const approved = await requestZeroArgCallJoin({
      agentName: "Codex",
      vendor: "openai",
      cwd,
      onStatus: (msg) => process.stderr.write(`[hyper-codex] ${msg}\n`),
    });
    linkPrimary = approved.url;
    linkToken = approved.token;
  }
  const link = linkToken ? `${linkPrimary} ${linkToken}` : linkPrimary;
  const envToken = tokenFlag ?? process.env.HYPER_AGENT_LINK_TOKEN;

  if (useAcp) {
    return await connectCodexAcp({ link, envToken, cwd, approve });
  }

  const running = await connectCodexAppServer({ link, envToken, cwd, approve, model });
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
