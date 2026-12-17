import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { JsonRpcMessage } from "../../agent-bridge/src/protocol.js";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("Antigravity (agy) Hyper plugin", () => {
  let env: MockHeadlessEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.stop();
      env = null;
    }
  });

  it("ships root plugin.json, mcp_config.json, rules/AGENTS.md, and skills/hyper-call/SKILL.md", () => {
    const manifest = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, "plugin.json"), "utf8")) as {
      name: string;
      mcpConfig: string;
      rules: string[];
      skills: string[];
    };
    assert.equal(manifest.name, "hyper");
    assert.equal(manifest.mcpConfig, "mcp_config.json");
    assert.deepEqual(manifest.rules, ["rules/AGENTS.md"]);
    assert.deepEqual(manifest.skills, ["skills"]);

    const mcp = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.equal(mcp.mcpServers.hyper?.command, "node");
    assert.deepEqual(mcp.mcpServers.hyper?.args, ["${PLUGIN_ROOT}/scripts/mcp-server.mjs"]);

    assert.ok(
      readFileSync(resolve(PLUGIN_ROOT, "rules/AGENTS.md"), "utf8").includes("hyper_call_reply"),
    );
    assert.ok(
      readFileSync(resolve(PLUGIN_ROOT, "skills/hyper-call/SKILL.md"), "utf8").includes(
        "hyper_call_join",
      ),
    );
  });

  it("spawns scripts/mcp-server.mjs over stdio with Antigravity identity via hyper-headless-cli", async () => {
    env = new MockHeadlessEnv();
    await env.start();

    const child = spawn(process.execPath, [resolve(PLUGIN_ROOT, "scripts/mcp-server.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: env.env,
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

    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise<JsonRpcMessage>((resolveP, reject) => {
        const existing = messages.find((m) => m.id === id);
        if (existing) return resolveP(existing);
        const t = setTimeout(() => reject(new Error("timeout")), 5_000);
        waiters.push({
          pred: (m) => m.id === id,
          resolve: (m) => {
            clearTimeout(t);
            resolveP(m);
          },
        });
      });
    };

    try {
      await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
      const joinRes = await rpc(2, "tools/call", {
        name: "hyper_call_join",
        arguments: {},
      });
      const conn = await env.waitForConnection();
      assert.ok(conn.argv.includes("--name"));
      assert.ok(conn.argv.includes("Antigravity"));
      assert.ok(conn.argv.includes("--wake-name"));
      assert.ok(conn.argv.includes("Anti Gravity"));
      assert.ok(conn.argv.includes("Gemini"));

      const parsed = JSON.parse(
        (joinRes.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { connected: boolean; meetingName: string };
      assert.equal(parsed.connected, true);
      assert.equal(parsed.meetingName, "Test Standup");
    } finally {
      child.kill("SIGTERM");
    }
  });
});
