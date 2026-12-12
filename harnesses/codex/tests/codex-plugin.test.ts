import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { encodePairingCode } from "../../agent-bridge/src/pairing.js";
import { MockGatewayServer } from "../../agent-bridge/tests/helpers/mock-gateway.js";
import { connectCodexAppServer } from "../src/app-server-bridge.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

// Mock `codex app-server` JSON-RPC 2.0 stdio server
const MOCK_CODEX_APP_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeTurn = null;
let interruptTimer = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.1" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
    return;
  }
  if (msg.method === "turn/start") {
    const text = (msg.params.input || []).map((i) => i.text || "").join(" ");
    activeTurn = "turn-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurn } } });

    if (text.includes("cancel")) {
      send({ jsonrpc: "2.0", method: "item/started", params: { item: { id: "it-slow", type: "commandExecution", command: "sleep 60" } } });
      return;
    }

    send({ jsonrpc: "2.0", method: "item/started", params: { item: { id: "it-1", type: "commandExecution", command: "git status" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "it-1", type: "commandExecution", status: "completed" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Codex checked: " } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "all clean." } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: activeTurn, status: "completed" } } });
    activeTurn = null;
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: msg.params.turnId, status: "interrupted" } } });
    activeTurn = null;
  }
});
`;

describe("OpenAI Codex CLI Hyper plugin", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("ships valid native Codex plugin manifest (.codex-plugin/plugin.json), .mcp.json, marketplace.json, and skills", () => {
    const codexManifest = JSON.parse(
      readFileSync(resolve(PLUGIN_ROOT, ".codex-plugin/plugin.json"), "utf8"),
    ) as {
      name: string;
      mcpServers: string;
      skills: string;
    };
    assert.equal(codexManifest.name, "hyper");
    assert.equal(codexManifest.mcpServers, "./.mcp.json");
    assert.equal(codexManifest.skills, "./skills/");

    const dotMcp = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; cwd?: string }>;
    };
    assert.equal(dotMcp.mcpServers.hyper?.command, "node");
    assert.deepEqual(dotMcp.mcpServers.hyper?.args, ["./scripts/codex-mcp-server.mjs"]);
    assert.equal(dotMcp.mcpServers.hyper?.cwd, ".");

    const marketplace = JSON.parse(
      readFileSync(resolve(PLUGIN_ROOT, "../../.agents/plugins/marketplace.json"), "utf8"),
    ) as {
      name: string;
      plugins: Array<{ name: string; source: { path: string } }>;
    };
    assert.equal(marketplace.name, "hypervideo-plugins");
    assert.equal(marketplace.plugins[0]?.name, "hyper");
    assert.equal(marketplace.plugins[0]?.source.path, "./harnesses/codex");

    const skill = readFileSync(resolve(PLUGIN_ROOT, "skills/hyper-call/SKILL.md"), "utf8");
    assert.ok(skill.includes("hyper_call_join"));
    assert.ok(skill.includes("codex app-server"));
  });

  it("connectCodexAppServer drives codex app-server turns, streams deltas & tools, and interrupts on cancel", async () => {
    gateway = new MockGatewayServer({ expectedToken: "tok-codex" });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-codex" });

    const connPromise = gateway.waitForConnection();
    const running = await connectCodexAppServer({
      link: code,
      cwd: process.cwd(),
      approve: "all",
      command: ["node", "-e", MOCK_CODEX_APP_SERVER],
      log: () => {},
    });

    try {
      const conn = await connPromise;
      const hello = await conn.waitForFrame((f) => f.channel === "hello");
      assert.equal(hello.channel === "hello" ? hello.data.agent : "", "codex");

      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
      });
      const initRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
      assert.equal(
        initRes.channel === "acp"
          ? (initRes.data.result as { agentInfo: { title: string } }).agentInfo.title
          : "",
        "Codex",
      );

      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/repo/codex" } },
      });
      await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 2);

      // 1. Normal turn with item start/complete + streamed delta
      conn.sendFrame({
        channel: "acp",
        data: {
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: { sessionId: "s1", prompt: [{ type: "text", text: "Check git status" }] },
        },
      });
      const turnRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);
      assert.equal(
        turnRes.channel === "acp" ? (turnRes.data.result as { stopReason: string }).stopReason : "",
        "end_turn",
      );

      const streamedText = conn.frames
        .filter(
          (f) =>
            f.channel === "acp" &&
            f.data.method === "session/update" &&
            (f.data.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ===
              "agent_message_chunk",
        )
        .map((f) =>
          f.channel === "acp"
            ? ((f.data.params?.update as { content?: { text?: string } } | undefined)?.content
                ?.text ?? "")
            : "",
        )
        .join("");
      assert.equal(streamedText, "Codex checked: all clean.");

      // 2. Slow turn + session/cancel -> turn/interrupt
      conn.sendFrame({
        channel: "acp",
        data: {
          jsonrpc: "2.0",
          id: 4,
          method: "session/prompt",
          params: { sessionId: "s1", prompt: [{ type: "text", text: "cancel this command" }] },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
      });
      const cancelRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 4);
      assert.equal(
        cancelRes.channel === "acp"
          ? (cancelRes.data.result as { stopReason: string }).stopReason
          : "",
        "cancelled",
      );
    } finally {
      running.close();
      await running.done;
    }
  });
});
