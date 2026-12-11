import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { encodePairingCode } from "../../agent-bridge/src/pairing.js";
import type { JsonRpcMessage } from "../../agent-bridge/src/protocol.js";
import { MockGatewayServer } from "../../agent-bridge/tests/helpers/mock-gateway.js";
import { AntigravityConversationsClient } from "../src/conversations-bridge.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("Antigravity (agy) Hyper plugin", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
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
      readFileSync(resolve(PLUGIN_ROOT, "skills/hyper-call/SKILL.md"), "utf8").includes("agy acp"),
    );
  });

  it("AntigravityConversationsClient speaks Connect-HTTP with CSRF header", async () => {
    const received: Array<{ path: string; csrf?: string; proto?: string; body: unknown }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({
          path: req.url ?? "",
          csrf: String(req.headers["x-antigravity-csrf-token"] ?? ""),
          proto: String(req.headers["connect-protocol-version"] ?? ""),
          body: JSON.parse(body),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            conversationId: "conv-hyper-1",
            title: "Hyper Call",
            tags: ["hyper-call"],
          }),
        );
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new AntigravityConversationsClient({
        address: `127.0.0.1:${port}`,
        csrfToken: "csrf-xyz",
      });
      const conv = await client.createConversation({
        title: "Hyper Call",
        tags: ["hyper-call"],
      });
      assert.equal(conv.conversationId, "conv-hyper-1");
      assert.equal(received[0]?.path, "/product.v1.ConversationService/CreateConversation");
      assert.equal(received[0]?.csrf, "csrf-xyz");
      assert.equal(received[0]?.proto, "1");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("spawns scripts/mcp-server.mjs over stdio with Antigravity identity", async () => {
    gateway = new MockGatewayServer({ expectedToken: "tok-agy" });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-agy" });

    const child = spawn(process.execPath, [resolve(PLUGIN_ROOT, "scripts/mcp-server.mjs")], {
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
      const connPromise = gateway.waitForConnection();
      const joinPromise = rpc(2, "tools/call", {
        name: "hyper_call_join",
        arguments: { link: code },
      });
      const conn = await connPromise;
      const hello = await conn.waitForFrame((f) => f.channel === "hello");
      assert.equal(hello.channel === "hello" ? hello.data.agent : "", "antigravity");

      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
      });
      const initRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
      assert.equal(
        initRes.channel === "acp"
          ? (initRes.data.result as { agentInfo: { title: string } }).agentInfo.title
          : "",
        "Antigravity",
      );
      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp" } },
      });
      await joinPromise;
    } finally {
      child.kill("SIGTERM");
    }
  });
});
