import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { encodePairingCode } from "../../agent-bridge/src/pairing.js";
import { MockGatewayServer } from "../../agent-bridge/tests/helpers/mock-gateway.js";
import HyperOpenCodePlugin, { type OpenCodePluginInput } from "../src/index.js";

describe("@hypervideo/opencode-plugin", () => {
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
  });

  it("registers /hyper command, joins via /hyper join, drives client.session.prompt, streams tool hooks, calls post_chat, and aborts on cancel", async () => {
    const chatLog: string[] = [];
    gateway = new MockGatewayServer({
      expectedToken: "tok-oc",
      mcpTools: [
        {
          name: "post_chat",
          description: "Post to meeting chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            chatLog.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      ],
    });
    const url = await gateway.start();
    const code = encodePairingCode({ url, token: "tok-oc" });

    const prompted: Array<{ id: string; text: string; system?: string }> = [];
    const aborted: string[] = [];
    let releaseSlowPrompt: (() => void) | null = null;

    const mockInput: OpenCodePluginInput = {
      directory: "/repo/hyper",
      client: {
        session: {
          prompt: async ({ path, body }) => {
            const text = body.parts.map((p) => p.text).join("\n");
            prompted.push({ id: path.id, text, system: body.system });
            if (text.includes("slow")) {
              await new Promise<void>((resolve) => {
                releaseSlowPrompt = resolve;
              });
              return { data: { parts: [{ type: "text", text: "late" }] } };
            }
            return { data: { parts: [{ type: "text", text: `OpenCode answered: ${text}` }] } };
          },
          abort: async ({ path }) => {
            aborted.push(path.id);
            releaseSlowPrompt?.();
          },
        },
      },
    };

    const hooks = await HyperOpenCodePlugin(mockInput);

    // 1. Config registers /hyper
    const cfg: Record<string, unknown> = {};
    await hooks.config?.(cfg);
    assert.ok((cfg.command as Record<string, unknown>).hyper);

    // 2. Join via /hyper join <code>
    const connPromise = gateway.waitForConnection();
    const parts: Array<{ type: string; text?: string }> = [{ type: "text", text: "orig" }];
    const joinExecPromise = hooks["command.execute.before"]?.(
      { command: "hyper", sessionID: "oc-sess-1", arguments: `join ${code}` },
      { parts },
    );

    const conn = await connPromise;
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
        params: { cwd: "/repo/hyper", systemPrompt: "Keep answers brief." },
      },
    });
    await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 2);
    await joinExecPromise;

    assert.ok(parts[0]?.text?.includes("connected"));

    // 3. Call hyper_post_chat native tool
    await hooks.tool!.hyper_post_chat!.execute(
      { text: "Hi from OpenCode" },
      { sessionID: "oc-sess-1" },
    );
    assert.deepEqual(chatLog, ["Hi from OpenCode"]);

    // 4. Receive spoken prompt + emit tool hooks during prompt
    const promptId = 3;
    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: promptId,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Check tests" }] },
      },
    });
    const promptRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === promptId);
    assert.equal(
      promptRes.channel === "acp"
        ? (promptRes.data.result as { stopReason: string }).stopReason
        : "",
      "end_turn",
    );
    assert.equal(prompted[0]?.id, "oc-sess-1");
    assert.equal(prompted[0]?.system, "Keep answers brief.");

    // 5. Slow prompt + tool hooks + session/cancel aborts OpenCode session
    conn.sendFrame({
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Run slow build" }] },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    await hooks["tool.execute.before"]?.(
      { tool: "bash", sessionID: "oc-sess-1", callID: "call-1" },
      {},
    );
    conn.sendFrame({
      channel: "acp",
      data: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } },
    });
    const cancelRes = await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 4);
    assert.deepEqual(aborted, ["oc-sess-1"]);
    assert.equal(
      cancelRes.channel === "acp"
        ? (cancelRes.data.result as { stopReason: string }).stopReason
        : "",
      "cancelled",
    );

    const toolCallFrame = conn.frames.find(
      (f) =>
        f.channel === "acp" &&
        f.data.method === "session/update" &&
        (f.data.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ===
          "tool_call",
    );
    assert.ok(toolCallFrame);

    await hooks.tool!.hyper_call_leave!.execute({}, { sessionID: "oc-sess-1" });
  });
});
