import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { HyperMcpServer } from "../src/mcp-server.js";
import { encodePairingCode } from "../src/pairing.js";
import type { JsonRpcMessage } from "../src/protocol.js";
import { MockGatewayServer } from "./helpers/mock-gateway.js";

function createHarness(mode: "claude-channel" | "standard") {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages: JsonRpcMessage[] = [];
  const waiters: Array<{
    pred: (m: JsonRpcMessage) => boolean;
    resolve: (m: JsonRpcMessage) => void;
  }> = [];

  let buf = "";
  stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as JsonRpcMessage;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    }
  });

  const server = new HyperMcpServer({
    mode,
    identity: {
      name: mode === "claude-channel" ? "claude-code" : "antigravity",
      title: mode === "claude-channel" ? "Claude Code" : "Antigravity",
      version: "0.1.0",
      program: mode === "claude-channel" ? "claude" : "antigravity",
    },
    input: stdin,
    output: stdout,
    log: () => {},
  });
  server.start();

  let nextId = 1;
  const waitFor = (pred: (m: JsonRpcMessage) => boolean, timeoutMs = 5_000) => {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for MCP message")),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };

  const rpc = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return waitFor((m) => m.id === id);
  };

  return { server, rpc, waitFor, messages };
}

describe("HyperMcpServer (Claude Channels & standard MCP modes)", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("claude-channel mode advertises claude/channel, pushes incoming prompts, proxies meeting tools, and completes reply", async () => {
    const posted: string[] = [];
    gateway = new MockGatewayServer({
      expectedToken: "tok-claude",
      mcpTools: [
        {
          name: "post_chat",
          description: "Post into call chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            posted.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
    });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-claude" });

    const { server, rpc, waitFor } = createHarness("claude-channel");

    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const initCaps = (init.result as { capabilities: { experimental?: Record<string, unknown> } })
      .capabilities;
    assert.deepEqual(initCaps.experimental?.["claude/channel"], {});

    const connPromise = gateway.waitForConnection();
    const joinPromise = rpc("tools/call", { name: "hyper_call_join", arguments: { link: code } });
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

    const joinRes = await joinPromise;
    const joinResult = joinRes.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(joinResult.isError, undefined);
    assert.deepEqual(
      (JSON.parse(joinResult.content[0]!.text) as { meetingTools: string[] }).meetingTools,
      ["post_chat"],
    );

    const listed = await rpc("tools/list");
    const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    assert.ok(toolNames.includes("post_chat"));
    assert.ok(toolNames.includes("hyper_call_reply"));

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Drop a note in chat" }] },
      },
    });

    const channelNotif = await waitFor((m) => m.method === "notifications/claude/channel");
    assert.equal(channelNotif.params?.content, "Drop a note in chat");
    const turnId = (channelNotif.params?.meta as { turn_id?: string } | undefined)?.turn_id ?? "";
    assert.ok(turnId.length > 0);

    await rpc("tools/call", { name: "post_chat", arguments: { text: "Hello from Claude plugin" } });
    await rpc("tools/call", {
      name: "hyper_call_report_tool",
      arguments: { turn_id: turnId, title: "Posted note", kind: "execute", status: "in_progress" },
    });
    await rpc("tools/call", {
      name: "hyper_call_reply",
      arguments: { turn_id: turnId, answer: "Done, I posted a note in chat." },
    });

    const acpDone = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);
    assert.equal(
      acpDone.channel === "acp" ? (acpDone.data.result as { stopReason: string }).stopReason : "",
      "end_turn",
    );
    assert.deepEqual(posted, ["Hello from Claude plugin"]);

    await rpc("tools/call", { name: "hyper_call_leave", arguments: {} });
    server.close();
  });

  it("standard MCP mode delivers prompts via hyper_call_wait_for_request", async () => {
    gateway = new MockGatewayServer({ expectedToken: "tok-std" });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-std" });

    const { server, rpc } = createHarness("standard");
    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const initCaps = (init.result as { capabilities: { experimental?: unknown } }).capabilities;
    assert.equal(initCaps.experimental, undefined);

    const connPromise = gateway.waitForConnection();
    const joinPromise = rpc("tools/call", { name: "hyper_call_join", arguments: { link: code } });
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

    const waitPromise = rpc("tools/call", {
      name: "hyper_call_wait_for_request",
      arguments: { timeout_ms: 5000 },
    });
    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 10,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Check git status" }] },
      },
    });

    const waitRes = await waitPromise;
    const payload = JSON.parse(
      (waitRes.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { has_request: boolean; prompt: string; turn_id: string };
    assert.equal(payload.has_request, true);
    assert.equal(payload.prompt, "Check git status");

    await rpc("tools/call", {
      name: "hyper_call_reply",
      arguments: { turn_id: payload.turn_id, answer: "Working tree is clean." },
    });

    const done = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 10);
    assert.equal(
      done.channel === "acp" ? (done.data.result as { stopReason: string }).stopReason : "",
      "end_turn",
    );
    server.close();
  });
});
