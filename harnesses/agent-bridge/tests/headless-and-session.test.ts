import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  buildHeadlessCliJoinArgs,
  resolveHeadlessCliBinary,
} from "../src/headless-cli.js";
import { HyperLiteMcpClient } from "../src/hyper-mcp-client.js";
import { parseBridgeEvent } from "../src/protocol.js";
import { HyperCallSession } from "../src/session.js";
import { MockHeadlessEnv } from "./helpers/mock-headless-env.js";

describe("hyper-headless-cli driver, canonical MCP client & HyperCallSession", () => {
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

  it("builds CLI args cleanly and resolves binary override", () => {
    assert.equal(resolveHeadlessCliBinary("/custom/hyper-headless-cli"), "/custom/hyper-headless-cli");
    const args = buildHeadlessCliJoinArgs({
      configPath: "/tmp/agent.toml",
      authPath: "/tmp/auth.json",
      apiUrl: "https://api.prod.hyper.video",
      meetingCode: "abc-defg-hij",
      displayName: "Claude Code",
      wakeNames: ["Claude"],
      voiceProvider: "none",
    });
    assert.deepEqual(args, [
      "--config",
      "/tmp/agent.toml",
      "--auth-file",
      "/tmp/auth.json",
      "join",
      "--stdio-bridge",
      "--shutdown-on-stdin-close",
      "--api-url",
      "https://api.prod.hyper.video",
      "--meeting-code",
      "abc-defg-hij",
      "--name",
      "Claude Code",
      "--voice-provider",
      "none",
      "--wake-name",
      "Claude",
    ]);
  });

  it("parses BridgeEvent lines cleanly", () => {
    const parsed = parseBridgeEvent(
      JSON.stringify({
        type: "task_received",
        task_id: "task-1",
        speaker_id: "p_1",
        speaker: "Robin",
        request: "Run tests",
        recent_transcript: "",
      }),
    );
    assert.equal(parsed?.type, "task_received");
    assert.equal(parseBridgeEvent("not json"), null);
  });

  it("connects via hyper-headless-cli, talks to canonical /mcp (SSE), handles tasks & manual mode", async () => {
    const queries: string[] = [];
    env = new MockHeadlessEnv({
      wakeWordAvailable: false,
      voiceEnabled: false,
      sseMcp: true,
      mcpTools: [
        {
          name: "hyper_list_documents",
          description: "List workspace documents",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          handler: (args) => {
            queries.push(String(args.query ?? ""));
            return { content: [{ type: "text", text: JSON.stringify({ items: [] }) }] };
          },
        },
      ],
    });
    await env.start();
    Object.assign(process.env, env.env);

    const mcpClient = new HyperLiteMcpClient({
      url: env.mcpUrl,
      accessToken: "test-access-token",
    });

    const session = await HyperCallSession.connect({
      identity: {
        name: "claude-code",
        title: "Claude Code",
        version: "0.2.0",
        wakeNames: ["Claude"],
      },
      cliCommand: env.cliCommand,
      mcpClient,
      onPrompt: async (turn) => {
        turn.emitProgress("Running unit tests");
        return { answer: "All tests pass.", tileSummary: "Tests green" };
      },
    });

    const conn = await env.waitForConnection();
    assert.ok(conn.argv.includes("--stdio-bridge"));
    assert.ok(conn.argv.includes("Claude Code"));
    assert.equal(session.wakeWordAvailable, false);
    assert.equal(session.listenMode, "manual");
    assert.equal(session.readyInfo?.voiceEnabled, false);

    await session.callMeetingTool("hyper_list_documents", { query: "standup" });

    conn.emit({
      type: "task_received",
      task_id: "task-7",
      speaker_id: "p_owner",
      speaker: "Robin",
      request: "Check unit tests",
      recent_transcript: "Robin: let's ship",
    });

    const progress = await conn.waitForCommand((c) => c.type === "task_progress");
    assert.equal(progress.type === "task_progress" ? progress.step : "", "Running unit tests");

    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.task_id : "", "task-7");
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "All tests pass.");
    assert.equal(reply.type === "task_reply" ? reply.tile_summary : "", "Tests green");
    assert.deepEqual(queries, ["standup"]);

    session.say("Ready for the next task.");
    const sayCmd = await conn.waitForCommand((c) => c.type === "say");
    assert.equal(sayCmd.type === "say" ? sayCmd.text : "", "Ready for the next task.");

    await session.disconnect();
    await conn.waitForCommand((c) => c.type === "leave");
  });

  it("serializes incoming tasks when serializePrompts is enabled and handles bridgeError safely", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const events: string[] = [];
    const logs: string[] = [];

    const session = await HyperCallSession.connect({
      identity: { name: "test", title: "Test", version: "0.2.0" },
      cliCommand: env.cliCommand,
      mcpClient: null,
      serializePrompts: true,
      log: (line) => logs.push(line),
      onPrompt: async (turn) => {
        events.push(`start:${turn.taskId}`);
        await new Promise((r) => setTimeout(r, 40));
        events.push(`end:${turn.taskId}`);
        return `done:${turn.taskId}`;
      },
    });

    const conn = await env.waitForConnection();
    conn.emit({ type: "error", message: "non-fatal voice warning" });
    conn.emit({
      type: "task_received",
      task_id: "t1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "First",
      recent_transcript: "",
    });
    conn.emit({
      type: "task_received",
      task_id: "t2",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Second",
      recent_transcript: "",
    });

    await conn.waitForCommand((c) => c.type === "task_reply" && c.task_id === "t2");
    assert.deepEqual(events, ["start:t1", "end:t1", "start:t2", "end:t2"]);
    assert.ok(logs.some((l) => l.includes("non-fatal voice warning")));

    await session.disconnect();
    await conn.waitForCommand((c) => c.type === "leave");
  });

  it("HyperLiteMcpClient coalesces concurrent initialize(), sends MCP-Protocol-Version, and retries once on HTTP 404", async () => {
    let initCalls = 0;
    let sessionSeq = 0;
    let expiredOnce = false;
    const seenProtocolHeaders: Array<string | null> = [];
    const requestedProtocolVersions: string[] = [];

    const client = new HyperLiteMcpClient({
      url: "https://api.prod.hyper.video/mcp",
      accessToken: "tok_123",
      fetchImpl: async (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: { protocolVersion?: string; name?: string };
        };

        if (body.method === "initialize") {
          initCalls += 1;
          sessionSeq += 1;
          requestedProtocolVersions.push(String(body.params?.protocolVersion ?? ""));
          // Delay slightly to overlap concurrent callers.
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": `sess-${sessionSeq}`,
              },
            },
          );
        }

        seenProtocolHeaders.push(headers["mcp-protocol-version"] ?? null);

        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }

        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "hyper_list_documents" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (body.method === "tools/call") {
          if (!expiredOnce && headers["mcp-session-id"] === "sess-1") {
            expiredOnce = true;
            return new Response("Session expired", { status: 404 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: `ok:${headers["mcp-session-id"]}` }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response("Not found", { status: 404 });
      },
    });

    // Two concurrent listTools() calls must share a single initialize() round-trip.
    const [toolsA, toolsB] = await Promise.all([
      client.listTools({ refresh: true }),
      client.listTools({ refresh: true }),
    ]);
    assert.equal(initCalls, 1);
    assert.deepEqual(requestedProtocolVersions, ["2025-06-18"]);
    assert.equal(toolsA[0]?.name, "hyper_list_documents");
    assert.equal(toolsB[0]?.name, "hyper_list_documents");
    assert.ok(seenProtocolHeaders.length >= 3);
    assert.ok(seenProtocolHeaders.every((v) => v === "2025-06-18"));

    // Simulate HTTP 404 expired session -> client re-initializes and retries once.
    const callRes = await client.callTool("hyper_list_documents", {});
    assert.equal(initCalls, 2);
    assert.equal(
      (callRes.content[0] as { text?: string } | undefined)?.text,
      "ok:sess-2",
    );
  });

  it("sends task_failed on empty non-cancelled onPrompt return and rejects connect() if child exits during listTools()", async () => {
    env = new MockHeadlessEnv({
      mcpTools: [
        {
          name: "hyper_list_documents",
          description: "List docs",
          inputSchema: { type: "object" },
          handler: () => ({ content: [{ type: "text", text: "{}" }] }),
        },
      ],
    });
    await env.start();
    Object.assign(process.env, env.env);

    // 1) Explicit accessToken + apiUrl works without auth.json and empty onPrompt sends task_failed.
    delete process.env.HYPER_ACCESS_TOKEN;
    delete process.env.HYPER_API_URL;
    const session = await HyperCallSession.connect({
      identity: { name: "test", title: "Test", version: "0.2.0" },
      apiUrl: env.apiUrl,
      accessToken: "explicit-token",
      authPath: "/nonexistent/auth.json",
      cliCommand: env.cliCommand,
      onPrompt: async () => "   ",
    });
    const conn = await env.waitForConnection();
    assert.equal(session.readyInfo?.mcpUrl, env.mcpUrl);
    assert.deepEqual(
      session.readyInfo?.tools.map((t) => t.name),
      ["hyper_list_documents"],
    );

    conn.emit({
      type: "task_received",
      task_id: "task-empty-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Say something",
      recent_transcript: "",
    });
    const failedCmd = await conn.waitForCommand((c) => c.type === "task_failed");
    assert.equal(failedCmd.type, "task_failed");
    if (failedCmd.type === "task_failed") {
      assert.equal(failedCmd.task_id, "task-empty-1");
    }
    await session.disconnect();

    // 2) Child exiting during mcpClient.listTools() causes connect() to reject instead of returning ready.
    const slowMcp = new HyperLiteMcpClient({
      url: env.mcpUrl,
      accessToken: "tok",
      fetchImpl: async () => {
        // Kill the child while listTools() is awaiting MCP response.
        const activeConn = await env!.waitForConnection();
        activeConn.exit(1);
        await new Promise((r) => setTimeout(r, 80));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await assert.rejects(
      () =>
        HyperCallSession.connect({
          identity: { name: "test", title: "Test", version: "0.2.0" },
          cliCommand: env!.cliCommand,
          mcpClient: slowMcp,
          onPrompt: async () => "ok",
        }),
      /exited before session became ready/,
    );
  });
});
