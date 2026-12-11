import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { rewriteSessionNewMcpServers, runAcpRelay } from "../src/acp-relay.js";
import { encodePairingCode } from "../src/pairing.js";
import { MockGatewayServer } from "./helpers/mock-gateway.js";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const MOCK_ACP_CHILD_SCRIPT = `
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", title: "Mock ACP" } } });
    return;
  }
  if (msg.method === "session/new") {
    const server = (msg.params.mcpServers || []).find((s) => s.name === "hyper-call");
    if (server) {
      const mcp = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "pipe"] });
      const mrl = readline.createInterface({ input: mcp.stdout });
      mrl.on("line", (ml) => {
        const mm = JSON.parse(ml);
        if (mm.id === 101) {
          mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "post_chat", arguments: { text: "from-acp-child" } } }) + "\\n");
        } else if (mm.id === 102) {
          mcp.kill();
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "child-sess-1" } });
        }
      });
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 101, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mock", version: "1" } } }) + "\\n");
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "child-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 900,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "allow-1", kind: "allow_once", name: "Allow" },
          { optionId: "reject-1", kind: "reject_once", name: "Reject" }
        ]
      }
    });
    return;
  }
  if (msg.id === 900 && pendingPromptId !== null) {
    const chosen = msg.result && msg.result.outcome && msg.result.outcome.optionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm:" + chosen } }
      }
    });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    pendingPromptId = null;
  }
});
`;

describe("ACP subprocess relay & Unix-socket MCP proxy", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("rewrites hyper-call stdio MCP server entry without touching unrelated servers", () => {
    const rewritten = rewriteSessionNewMcpServers(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: {
          mcpServers: [
            { name: "hyper-call", command: "hyper-agent", args: ["mcp"] },
            { name: "remote-http", url: "https://example.com/mcp" },
          ],
        },
      },
      ["/usr/bin/node", "/app/dist/cli.js"],
      "/tmp/test.sock",
    );
    const servers = rewritten.params?.mcpServers as Array<Record<string, unknown>>;
    assert.deepEqual(servers[0], {
      name: "hyper-call",
      command: "/usr/bin/node",
      args: ["/app/dist/cli.js", "mcp", "--socket", "/tmp/test.sock"],
      env: [],
    });
    assert.deepEqual(servers[1], { name: "remote-http", url: "https://example.com/mcp" });
  });

  it("bridges real ACP child, tunneled Unix-socket MCP post_chat, and --approve all", async () => {
    const chatMessages: string[] = [];
    gateway = new MockGatewayServer({
      expectedToken: "tok-acp",
      mcpTools: [
        {
          name: "post_chat",
          description: "Post chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            chatMessages.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
    });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-acp" });

    const connPromise = gateway.waitForConnection();
    const relayPromise = runAcpRelay({
      link: code,
      command: ["node", "-e", MOCK_ACP_CHILD_SCRIPT],
      agentName: "codex-acp",
      approve: "all",
      mcpCommand: ["node", CLI_PATH],
      log: () => {},
    });

    const conn = await connPromise;
    await conn.waitForFrame((f) => f.channel === "hello");

    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
    });
    await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: {
          cwd: "/tmp",
          mcpServers: [{ name: "hyper-call", command: "hyper-agent", args: ["mcp"] }],
        },
      },
    });
    await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 2);
    assert.deepEqual(chatMessages, ["from-acp-child"]);

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: "child-sess-1", prompt: [{ type: "text", text: "Run check" }] },
      },
    });
    await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);

    const chunk = conn.frames.find(
      (f) =>
        f.channel === "acp" &&
        f.data.method === "session/update" &&
        (f.data.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ===
          "agent_message_chunk",
    );
    assert.equal(
      chunk?.channel === "acp"
        ? ((chunk.data.params?.update as { content?: { text?: string } } | undefined)?.content
            ?.text ?? "")
        : "",
      "perm:allow-1",
    );

    conn.sendFrame({ channel: "exit", data: { code: 0 } });
    const exitCode = await relayPromise;
    assert.equal(exitCode, 0);
  });
});
