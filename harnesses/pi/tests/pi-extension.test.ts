import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { encodePairingCode } from "../../agent-bridge/src/pairing.js";
import { MockGatewayServer } from "../../agent-bridge/tests/helpers/mock-gateway.js";
import hyperPiExtension, {
  type PiEventPayload,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolDefinition,
} from "../src/index.js";

describe("@hypervideo/pi-hyper extension", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("handles /hyper join, updates TUI status/widget, drives sendUserMessage, streams tools, calls post_chat, and aborts on cancel", async () => {
    const chatLog: string[] = [];
    gateway = new MockGatewayServer({
      expectedToken: "tok-pi",
      mcpTools: [
        {
          name: "post_chat",
          description: "Post chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            chatLog.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
    });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-pi" });

    const listeners = new Map<
      string,
      Array<(e: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>>
    >();
    const commands = new Map<
      string,
      (args: string, ctx: PiExtensionContext) => Promise<void> | void
    >();
    const tools = new Map<string, PiToolDefinition>();
    const sentMessages: string[] = [];
    const statuses: Array<string | undefined> = [];
    let abortCount = 0;

    const ctx: PiExtensionContext = {
      cwd: "/repo/pi-demo",
      ui: {
        setStatus: (_k, text) => statuses.push(text),
        setWidget: () => {},
        notify: () => {},
      },
      abort: () => {
        abortCount++;
      },
    };

    const emit = async (event: string, payload: PiEventPayload) => {
      for (const fn of listeners.get(event) ?? []) {
        await fn(payload, ctx);
      }
    };

    const api: PiExtensionAPI = {
      on: (event, fn) => {
        const arr = listeners.get(event) ?? [];
        arr.push(fn);
        listeners.set(event, arr);
      },
      registerCommand: (name, def) => commands.set(name, def.handler),
      registerTool: (def) => tools.set(def.name, def),
      sendUserMessage: (content) => {
        sentMessages.push(content);
      },
    };

    hyperPiExtension(api);
    assert.ok(commands.has("hyper"));
    assert.ok(tools.has("hyper_post_chat"));

    // 1. Join via /hyper join <code>
    const connPromise = gateway.waitForConnection();
    const joinPromise = commands.get("hyper")!(`join ${code}`, ctx);
    const conn = await connPromise;

    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
    });
    await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/repo/pi-demo" } },
    });
    await joinPromise;

    assert.ok(statuses.some((s) => s?.includes("live")));

    // 2. Native tool hyper_post_chat
    await tools
      .get("hyper_post_chat")!
      .execute("tc-1", { text: "Hello from Pi" }, undefined, undefined, ctx);
    assert.deepEqual(chatLog, ["Hello from Pi"]);

    // 3. Spoken request -> sendUserMessage -> tool hooks -> agent_end reply
    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "List open PRs" }] },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0]!.includes("List open PRs"));

    await emit("tool_execution_start", { toolCallId: "t1", toolName: "bash" });
    await emit("tool_execution_end", { toolCallId: "t1", toolName: "bash", isError: false });
    await emit("message_end", {
      message: { role: "assistant", content: [{ type: "text", text: "There is 1 open PR." }] },
    });
    await emit("agent_end", {});

    const done = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 3);
    assert.equal(
      done.channel === "acp" ? (done.data.result as { stopReason: string }).stopReason : "",
      "end_turn",
    );

    // 4. session/cancel calls ctx.abort()
    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Long job" }] },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
    });
    const cancelled = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 4);
    assert.equal(abortCount, 1);
    assert.equal(
      cancelled.channel === "acp"
        ? (cancelled.data.result as { stopReason: string }).stopReason
        : "",
      "cancelled",
    );

    await commands.get("hyper")!("leave", ctx);
    assert.equal(statuses.at(-1), undefined);
  });
});
