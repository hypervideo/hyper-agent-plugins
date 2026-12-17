import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { HyperLiteMcpClient } from "../src/hyper-mcp-client.js";
import { HyperMcpServer } from "../src/mcp-server.js";
import type { JsonRpcMessage } from "../src/protocol.js";
import { MockHeadlessEnv } from "./helpers/mock-headless-env.js";

function createHarness(mode: "claude-channel" | "standard", env: MockHeadlessEnv) {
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
      version: "0.2.0",
    },
    cliCommand: env.cliCommand,
    mcpClient: new HyperLiteMcpClient({
      url: env.mcpUrl,
      accessToken: "test-access-token",
    }),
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

describe("HyperMcpServer (Claude Channels & standard MCP modes over hyper-headless-cli)", () => {
  let env: MockHeadlessEnv | null = null;

  afterEach(async () => {
    delete process.env.HYPER_TEST_CTRL_PORT;
    delete process.env.HYPER_HEADLESS_CLI_BIN;
    delete process.env.HYPER_API_URL;
    delete process.env.HYPER_ACCESS_TOKEN;
    if (env) {
      await env.stop();
      env = null;
    }
  });

  it("claude-channel mode advertises claude/channel, pushes incoming tasks, proxies canonical /mcp tools, and completes reply", async () => {
    const posted: string[] = [];
    env = new MockHeadlessEnv({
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
    await env.start();
    Object.assign(process.env, env.env);

    const { server, rpc, waitFor } = createHarness("claude-channel", env);

    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const initCaps = (init.result as { capabilities: { experimental?: Record<string, unknown> } })
      .capabilities;
    assert.deepEqual(initCaps.experimental?.["claude/channel"], {});

    const joinRes = await rpc("tools/call", { name: "hyper_call_join", arguments: {} });
    const joinResult = joinRes.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(joinResult.isError, undefined);
    const parsedJoin = JSON.parse(joinResult.content[0]!.text) as {
      connected: boolean;
      meetingTools: string[];
    };
    assert.equal(parsedJoin.connected, true);
    assert.deepEqual(parsedJoin.meetingTools, ["post_chat"]);

    const conn = await env.waitForConnection();
    const listed = await rpc("tools/list");
    const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    assert.ok(toolNames.includes("post_chat"));
    assert.ok(toolNames.includes("hyper_call_reply"));
    assert.ok(toolNames.includes("hyper_call_say"));
    assert.ok(!toolNames.includes("hyper_call_wait_for_request"));

    conn.emit({
      type: "task_received",
      task_id: "task-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Drop a note in chat",
      recent_transcript: "",
    });

    const channelNotif = await waitFor((m) => m.method === "notifications/claude/channel");
    assert.ok(String(channelNotif.params?.content).includes("Drop a note in chat"));
    const turnId = (channelNotif.params?.meta as { turn_id?: string } | undefined)?.turn_id ?? "";
    assert.equal(turnId, "task-1");

    await rpc("tools/call", { name: "post_chat", arguments: { text: "Hello from Claude plugin" } });
    await rpc("tools/call", {
      name: "hyper_call_report_tool",
      arguments: { turn_id: turnId, step: "Posted note" },
    });
    const prog = await conn.waitForCommand((c) => c.type === "task_progress");
    assert.equal(prog.type === "task_progress" ? prog.step : "", "Posted note");

    await rpc("tools/call", {
      name: "hyper_call_reply",
      arguments: {
        turn_id: turnId,
        answer: "Done, I posted a note in chat.",
        tile_summary: "Note posted",
      },
    });
    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "Done, I posted a note in chat.");
    assert.equal(reply.type === "task_reply" ? reply.tile_summary : "", "Note posted");
    assert.deepEqual(posted, ["Hello from Claude plugin"]);

    await rpc("tools/call", { name: "hyper_call_leave", arguments: {} });
    await conn.waitForCommand((c) => c.type === "leave");
    server.close();
  });

  it("standard MCP mode delivers tasks via hyper_call_wait_for_request", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const { server, rpc } = createHarness("standard", env);
    const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const initCaps = (init.result as { capabilities: { experimental?: unknown } }).capabilities;
    assert.equal(initCaps.experimental, undefined);

    const listed = await rpc("tools/list");
    const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    assert.ok(toolNames.includes("hyper_call_wait_for_request"));

    await rpc("tools/call", { name: "hyper_call_join", arguments: {} });
    const conn = await env.waitForConnection();

    const waitPromise = rpc("tools/call", {
      name: "hyper_call_wait_for_request",
      arguments: { timeout_ms: 5000 },
    });
    conn.emit({
      type: "task_received",
      task_id: "task-2",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Check git status",
      recent_transcript: "",
    });

    const waitRes = await waitPromise;
    const payload = JSON.parse(
      (waitRes.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { has_request: boolean; prompt: string; turn_id: string };
    assert.equal(payload.has_request, true);
    assert.ok(payload.prompt.includes("Check git status"));
    assert.equal(payload.turn_id, "task-2");

    await rpc("tools/call", {
      name: "hyper_call_reply",
      arguments: { turn_id: payload.turn_id, answer: "Working tree is clean." },
    });

    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "Working tree is clean.");
    server.close();
  });
});
