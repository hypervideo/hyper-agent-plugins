import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { encodePairingCode } from "../../agent-bridge/src/pairing.js";
import type { JsonRpcMessage } from "../../agent-bridge/src/protocol.js";
import { MockGatewayServer } from "../../agent-bridge/tests/helpers/mock-gateway.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(PLUGIN_ROOT, "../..");

describe("Claude Code Hyper plugin", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("ships valid marketplace.json, plugin.json, commands, and SKILL.md", () => {
    const marketplace = JSON.parse(
      readFileSync(resolve(REPO_ROOT, ".claude-plugin/marketplace.json"), "utf8"),
    ) as { name: string; plugins: Array<{ name: string; source: string }> };
    assert.equal(marketplace.name, "hypervideo-plugins");
    assert.equal(marketplace.plugins[0]?.name, "hyper");
    assert.equal(marketplace.plugins[0]?.source, "./harnesses/claude-code");

    const plugin = JSON.parse(
      readFileSync(resolve(PLUGIN_ROOT, ".claude-plugin/plugin.json"), "utf8"),
    ) as { name: string; mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(plugin.name, "hyper");
    assert.equal(plugin.mcpServers.hyper?.command, "node");
    assert.deepEqual(plugin.mcpServers.hyper?.args, [
      "${CLAUDE_PLUGIN_ROOT}/scripts/channel-server.mjs",
    ]);

    const joinCmd = readFileSync(resolve(PLUGIN_ROOT, "commands/join.md"), "utf8");
    assert.ok(joinCmd.includes("hyper_call_join"));
    const skill = readFileSync(resolve(PLUGIN_ROOT, "skills/hyper-call/SKILL.md"), "utf8");
    assert.ok(
      skill.includes("notifications/claude/channel") ||
        skill.includes("claude/channel") ||
        skill.includes("--channels"),
    );
  });

  it("spawns scripts/channel-server.mjs over stdio and completes a live channel turn", async () => {
    gateway = new MockGatewayServer({ expectedToken: "tok-cc-spawn" });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-cc-spawn" });

    const child = spawn(process.execPath, [resolve(PLUGIN_ROOT, "scripts/channel-server.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: JsonRpcMessage[] = [];
    const waiters: Array<{
      pred: (m: JsonRpcMessage) => boolean;
      resolve: (m: JsonRpcMessage) => void;
    }> = [];

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as JsonRpcMessage;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });

    const waitFor = (pred: (m: JsonRpcMessage) => boolean, timeoutMs = 5_000) => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<JsonRpcMessage>((resolveP, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timeout waiting for stdio MCP")),
          timeoutMs,
        );
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolveP(m);
          },
        });
      });
    };

    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return waitFor((m) => m.id === id);
    };

    try {
      const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
      assert.deepEqual(
        (init.result as { capabilities: { experimental: Record<string, unknown> } }).capabilities
          .experimental["claude/channel"],
        {},
      );

      const connPromise = gateway.waitForConnection();
      const joinPromise = rpc(2, "tools/call", {
        name: "hyper_call_join",
        arguments: { link: code },
      });
      const conn = await connPromise;
      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
      });
      await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp" } },
      });
      await joinPromise;

      conn.sendFrame({
        channel: "acp",
        data: {
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: { sessionId: "s1", prompt: [{ type: "text", text: "What branch are we on?" }] },
        },
      });
      const notif = await waitFor((m) => m.method === "notifications/claude/channel");
      assert.equal(notif.params?.content, "What branch are we on?");
      const turnId = (notif.params?.meta as { turn_id?: string } | undefined)?.turn_id ?? "";
      assert.ok(turnId.length > 0);

      await rpc(3, "tools/call", {
        name: "hyper_call_reply",
        arguments: { turn_id: turnId, answer: "We are on robin/harness-plugins." },
      });
      const done = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);
      assert.equal(
        done.channel === "acp" ? (done.data.result as { stopReason: string }).stopReason : "",
        "end_turn",
      );
    } finally {
      child.kill("SIGTERM");
    }
  });
});
