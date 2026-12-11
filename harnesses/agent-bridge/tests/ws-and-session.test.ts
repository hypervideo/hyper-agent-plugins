import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { encodePairingCode } from "../src/pairing.js";
import { HyperCallSession } from "../src/session.js";
import { WsClient } from "../src/ws-client.js";
import { MockGatewayServer } from "./helpers/mock-gateway.js";

describe("WsClient & HyperCallSession loopback integration", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("WsClient rejects unauthorized tokens and handles >65KB + fragmented frames", async () => {
    gateway = new MockGatewayServer({ expectedToken: "secret-123" });
    const url = await gateway.start();

    await assert.rejects(
      () => WsClient.connect(url, { headers: { Authorization: "Bearer wrong" } }),
      /401/,
    );

    const connPromise = gateway.waitForConnection();
    const client = await WsClient.connect(url, {
      headers: { Authorization: "Bearer secret-123" },
    });
    const conn = await connPromise;

    const received: string[] = [];
    client.on("text", (msg: string) => received.push(msg));

    const big = "x".repeat(70_000);
    conn.sendText(JSON.stringify({ payload: big }));
    conn.sendFragmentedText(['{"frag":', '"hello ', 'world"}']);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(received.length, 2);
    assert.equal((JSON.parse(received[0]!) as { payload: string }).payload.length, 70_000);
    assert.equal((JSON.parse(received[1]!) as { frag: string }).frag, "hello world");

    client.close();
  });

  it("HyperCallSession completes ACP handshake, calls hyper-call MCP tools, streams updates, and handles cancel", async () => {
    const chatMessages: string[] = [];
    gateway = new MockGatewayServer({
      expectedToken: "tok-session",
      mcpTools: [
        {
          name: "post_chat",
          description: "Post a message into the Hyper call chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            chatMessages.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "posted" }] };
          },
        },
        {
          name: "hyper_get_open_canvas",
          description: "Inspect the open canvas",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({ content: [{ type: "text", text: '{"title":"Sprint"}' }] }),
        },
      ],
    });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-session" });

    let readyTools: string[] = [];
    let cancelled = false;
    const connPromise = gateway.waitForConnection();

    const session = await HyperCallSession.connect({
      link: code,
      identity: {
        name: "opencode",
        title: "OpenCode",
        version: "1.0.0",
        program: "opencode",
      },
      cwd: "/repo/demo",
      approve: "all",
      onReady: ({ tools }) => {
        readyTools = tools.map((t) => t.name);
      },
      onPrompt: async (turn) => {
        if (turn.prompt.includes("cancel me")) {
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              cancelled = true;
              resolve();
            });
          });
          return { stopReason: "cancelled" };
        }
        const toolId = turn.emitToolStart("Posting summary to chat", "execute");
        await turn.callMeetingTool("post_chat", { text: `Echo: ${turn.prompt}` });
        turn.emitToolUpdate(toolId, "completed", "Posted summary");
        return `Handled: ${turn.prompt}`;
      },
    });

    const conn = await connPromise;

    const hello = await conn.waitForFrame((f) => f.channel === "hello");
    assert.deepEqual(hello, {
      channel: "hello",
      data: { version: 1, agent: "opencode", approve: "all", cwd: "/repo/demo" },
    });

    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
    });
    const initRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
    assert.equal(
      initRes.channel === "acp"
        ? (initRes.data.result as { agentInfo: { title: string } }).agentInfo.title
        : "",
      "OpenCode",
    );

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/repo/demo", systemPrompt: "Speak concisely." },
      },
    });
    const newRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 2);
    const sessionId =
      newRes.channel === "acp" ? (newRes.data.result as { sessionId: string }).sessionId : "";
    assert.ok(sessionId.length > 0);

    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(readyTools, ["post_chat", "hyper_get_open_canvas"]);

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Summarize status" }] },
      },
    });
    const promptRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);
    assert.equal(
      promptRes.channel === "acp"
        ? (promptRes.data.result as { stopReason: string }).stopReason
        : "",
      "end_turn",
    );
    assert.deepEqual(chatMessages, ["Echo: Summarize status"]);

    const updates = conn.frames
      .filter((f) => f.channel === "acp" && f.data.method === "session/update")
      .map((f) =>
        f.channel === "acp"
          ? ((f.data.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ?? "")
          : "",
      );
    assert.deepEqual(updates, ["tool_call", "tool_call_update", "agent_message_chunk"]);

    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "please cancel me" }] },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } },
    });
    const cancelRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 4);
    assert.equal(cancelled, true);
    assert.equal(
      cancelRes.channel === "acp"
        ? (cancelRes.data.result as { stopReason: string }).stopReason
        : "",
      "cancelled",
    );

    session.disconnect();
  });
});
