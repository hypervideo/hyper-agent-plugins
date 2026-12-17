import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
    return { id, promise: waitFor((m) => m.id === id) };
  };

  const rpcResult = (method: string, params: Record<string, unknown> = {}) =>
    rpc(method, params).promise;

  const notify = (method: string, params: Record<string, unknown> = {}) => {
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  return { server, rpc: rpcResult, rpcWithId: rpc, notify, waitFor, messages };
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
    const docQueries: string[] = [];
    env = new MockHeadlessEnv({
      mcpTools: [
        {
          name: "hyper_list_documents",
          description: "List workspace documents",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          handler: (args) => {
            docQueries.push(String(args.query ?? ""));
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
    assert.deepEqual(parsedJoin.meetingTools, ["hyper_list_documents"]);

    const conn = await env.waitForConnection();
    const listed = await rpc("tools/list");
    const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    assert.ok(toolNames.includes("hyper_list_documents"));
    assert.ok(toolNames.includes("hyper_call_reply"));
    assert.ok(toolNames.includes("hyper_call_say"));
    assert.ok(!toolNames.includes("hyper_call_wait_for_request"));

    conn.emit({
      type: "task_received",
      task_id: "task-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Find the standup notes",
      recent_transcript: "",
    });

    const channelNotif = await waitFor((m) => m.method === "notifications/claude/channel");
    assert.ok(String(channelNotif.params?.content).includes("Find the standup notes"));
    const turnId = (channelNotif.params?.meta as { turn_id?: string } | undefined)?.turn_id ?? "";
    assert.equal(turnId, "task-1");

    await rpc("tools/call", {
      name: "hyper_list_documents",
      arguments: { query: "standup" },
    });
    await rpc("tools/call", {
      name: "hyper_call_report_tool",
      arguments: { turn_id: turnId, step: "Checked standup notes" },
    });
    const prog = await conn.waitForCommand((c) => c.type === "task_progress");
    assert.equal(prog.type === "task_progress" ? prog.step : "", "Checked standup notes");

    await rpc("tools/call", {
      name: "hyper_call_reply",
      arguments: {
        turn_id: turnId,
        answer: "I found the standup notes.",
        tile_summary: "Found notes",
      },
    });
    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "I found the standup notes.");
    assert.equal(reply.type === "task_reply" ? reply.tile_summary : "", "Found notes");
    assert.deepEqual(docQueries, ["standup"]);

    await rpc("tools/call", { name: "hyper_call_leave", arguments: {} });
    await conn.waitForCommand((c) => c.type === "leave");
    await server.close();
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
    await server.close();
  });

  it("handles notifications/cancelled cleanly without dropping the next incoming turn and reports signedIn via HYPER_ACCESS_TOKEN", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const { server, rpc, rpcWithId, notify } = createHarness("standard", env);
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });

    const statusRes = await rpc("tools/call", { name: "hyper_call_status", arguments: {} });
    const statusJson = JSON.parse(
      (statusRes.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { signedIn: boolean };
    assert.equal(statusJson.signedIn, true);

    await rpc("tools/call", { name: "hyper_call_join", arguments: {} });
    const conn = await env.waitForConnection();

    // Start a long wait, then cancel it via notifications/cancelled.
    const firstWait = rpcWithId("tools/call", {
      name: "hyper_call_wait_for_request",
      arguments: { timeout_ms: 30_000 },
    });
    await new Promise((r) => setTimeout(r, 25));
    notify("notifications/cancelled", { requestId: firstWait.id, reason: "user_cancelled" });

    const cancelledRes = await firstWait.promise;
    const cancelledPayload = JSON.parse(
      (cancelledRes.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { has_request: boolean; cancelled?: boolean };
    assert.equal(cancelledPayload.has_request, false);
    assert.equal(cancelledPayload.cancelled, true);

    // Emit a new task AFTER cancellation — it must NOT be swallowed by the cancelled waiter!
    conn.emit({
      type: "task_received",
      task_id: "task-after-cancel",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Summarize the diff",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 30));

    const nextWait = await rpc("tools/call", {
      name: "hyper_call_wait_for_request",
      arguments: { timeout_ms: 5_000 },
    });
    const nextPayload = JSON.parse(
      (nextWait.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { has_request: boolean; turn_id: string; prompt: string };
    assert.equal(nextPayload.has_request, true);
    assert.equal(nextPayload.turn_id, "task-after-cancel");
    assert.ok(nextPayload.prompt.includes("Summarize the diff"));

    await server.close();
  });

  it("memoizes close(), serializes hyper_call_leave behind in-flight join, and guards concurrent/post-close hyper_call_login", async () => {
    env = new MockHeadlessEnv({ autoReady: false });
    await env.start();
    Object.assign(process.env, env.env);

    const { server, rpc } = createHarness("standard", env);
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });

    // Start a join that hangs waiting for `ready`, then call hyper_call_leave concurrently.
    const joinPromise = rpc("tools/call", { name: "hyper_call_join", arguments: {} });
    await env.waitForConnection();
    const leaveRes = await rpc("tools/call", { name: "hyper_call_leave", arguments: {} });
    const leavePayload = JSON.parse(
      (leaveRes.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { disconnected: boolean };
    assert.equal(leavePayload.disconnected, true);

    const joinRes = await joinPromise;
    assert.equal((joinRes.result as { isError?: boolean }).isError, true);

    // Concurrent hyper_call_login + close() while startDeviceLogin is in flight must not spawn a stray poller.
    let tokenPollCount = 0;
    let releaseDeviceCode: (() => void) | null = null;
    const authServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const base = `http://127.0.0.1:${(authServer.address() as { port: number }).port}`;
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authorization_servers: [base] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/register") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ client_id: "login_guard_client" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/device/code") {
        await new Promise<void>((resolve) => {
          releaseDeviceCode = resolve;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            device_code: "dev_guard_1",
            user_code: "GRD1-2345",
            verification_uri: `${base}/oauth/mcp/device`,
            interval: 1,
            expires_in: 60,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/token") {
        tokenPollCount += 1;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "authorization_pending" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
    const authBase = `http://127.0.0.1:${(authServer.address() as { port: number }).port}`;

    try {
      const loginPromise = rpc("tools/call", {
        name: "hyper_call_login",
        arguments: { api_url: authBase, auth_url: authBase },
      });
      for (let i = 0; i < 40 && !releaseDeviceCode; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Concurrent server.close() calls must return the exact same memoized teardown promise
      // AND invalidate the in-flight login before pollDeviceLogin is ever started!
      const p1 = server.close();
      const p2 = server.close();
      assert.equal(p1, p2);
      await p1;

      (releaseDeviceCode as (() => void) | null)?.();
      const loginRes = await loginPromise;
      assert.equal((loginRes.result as { isError?: boolean }).isError, true);
      assert.equal(tokenPollCount, 0);
    } finally {
      (releaseDeviceCode as (() => void) | null)?.();
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }
  });
});
