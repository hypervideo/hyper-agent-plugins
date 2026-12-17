import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  buildHeadlessCliJoinArgs,
  HyperHeadlessProcess,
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

  it("HyperHeadlessProcess.leave() resolves cleanly on signal exit and when a grandchild keeps stdout open", async () => {
    // 1) Child spawns a grandchild inheriting stdout (sleeps 3s), ignores `leave`, and dies on SIGTERM.
    const grandchildScript = `
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], {
        stdio: ["ignore", 1, 2],
      });
      process.stdout.write(JSON.stringify({
        type: "ready",
        session_id: "s-gc",
        meeting_code: "gc-code",
        meeting_name: "GC",
        participant_id: "p1",
        owner_user_public_id: "u1",
        voice_enabled: false,
        wake_word_available: false,
      }) + "\\n");
      process.stdin.resume();
      setInterval(() => {}, 1000);
    `;
    const proc1 = HyperHeadlessProcess.spawn({
      command: [process.execPath, "-e", grandchildScript],
      leaveTimeoutMs: 100,
    });
    await new Promise<void>((resolve) => proc1.once("ready", () => resolve()));
    let closeReason1 = "";
    proc1.once("close", (_code: number, reason: string) => {
      closeReason1 = reason;
    });
    const t0 = Date.now();
    await proc1.leave();
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 < 1_500, `Expected leave() to resolve quickly, took ${elapsed1}ms`);
    assert.equal(proc1.isOpen, false);
    assert.equal(closeReason1, "signal:SIGTERM");

    // 2) Child ignores BOTH `leave` and `SIGTERM` and spawns a grandchild holding stdout -> SIGKILL + fallback resolves cleanly.
    const stubbornScript = `
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], {
        stdio: ["ignore", 1, 2],
      });
      process.stdout.write(JSON.stringify({
        type: "ready",
        session_id: "s-stubborn",
        meeting_code: "st-code",
        meeting_name: "Stubborn",
        participant_id: "p1",
        owner_user_public_id: "u1",
        voice_enabled: false,
        wake_word_available: false,
      }) + "\\n");
      process.stdin.resume();
      setInterval(() => {}, 1000);
    `;
    const proc2 = HyperHeadlessProcess.spawn({
      command: [process.execPath, "-e", stubbornScript],
      leaveTimeoutMs: 100,
    });
    await new Promise<void>((resolve) => proc2.once("ready", () => resolve()));
    let closeReason2 = "";
    proc2.once("close", (_code: number, reason: string) => {
      closeReason2 = reason;
    });
    const t1 = Date.now();
    await proc2.leave();
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 1_500, `Expected SIGKILL fallback leave() to resolve quickly, took ${elapsed2}ms`);
    assert.equal(proc2.isOpen, false);
    assert.equal(closeReason2, "signal:SIGKILL");
  });

  it("HyperCallSession buffers task_received during listTools(), rejects if closed during onReady, and invokes onClose/signal", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    // 1) task_received arriving during listTools() is buffered until connect() commits (after onReady).
    const order: string[] = [];
    let emitBufferedDuringListTools = true;
    const slowBufferingMcp = new HyperLiteMcpClient({
      url: env.mcpUrl,
      accessToken: "tok",
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (emitBufferedDuringListTools) {
          emitBufferedDuringListTools = false;
          const activeConn = await env!.waitForConnection();
          activeConn.emit({
            type: "task_received",
            task_id: "task-buffered-1",
            speaker_id: "p_1",
            speaker: "Robin",
            request: "Buffered during init",
            recent_transcript: "",
          });
          await new Promise((r) => setTimeout(r, 60));
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const session = await HyperCallSession.connect({
      identity: { name: "test", title: "Test", version: "0.2.0" },
      cliCommand: env.cliCommand,
      mcpClient: slowBufferingMcp,
      onReady: async () => {
        order.push("onReady:start");
        await new Promise((r) => setTimeout(r, 30));
        order.push("onReady:end");
      },
      onPrompt: async (turn) => {
        order.push(`onPrompt:${turn.taskId}`);
        return "buffered-reply";
      },
    });
    const conn1 = await env.waitForConnection();
    const reply1 = await conn1.waitForCommand(
      (c) => c.type === "task_reply" && c.task_id === "task-buffered-1",
    );
    assert.equal(reply1.type === "task_reply" ? reply1.spoken_summary : "", "buffered-reply");
    assert.deepEqual(order, ["onReady:start", "onReady:end", "onPrompt:task-buffered-1"]);
    await session.disconnect();

    // 2) Child exiting during onReady() causes connect() to reject, invokes onClose, and drops buffered tasks.
    let closeEvents = 0;
    let promptCalls = 0;
    await assert.rejects(
      () =>
        HyperCallSession.connect({
          identity: { name: "test", title: "Test", version: "0.2.0" },
          cliCommand: env!.cliCommand,
          mcpClient: null,
          onReady: async () => {
            const activeConn = await env!.waitForConnection();
            activeConn.emit({
              type: "task_received",
              task_id: "task-dropped",
              speaker_id: "p_1",
              speaker: "Robin",
              request: "Should never run",
              recent_transcript: "",
            });
            activeConn.exit(1);
            await new Promise((r) => setTimeout(r, 80));
          },
          onClose: () => {
            closeEvents += 1;
          },
          onPrompt: async () => {
            promptCalls += 1;
            return "nope";
          },
        }),
      /exited while finalizing session/,
    );
    assert.equal(closeEvents, 1);
    assert.equal(promptCalls, 0);

    // 3) Aborting signal during listTools() immediately aborts connect() and leaves child.
    const abortCtrl = new AbortController();
    const hangingMcp = new HyperLiteMcpClient({
      url: env.mcpUrl,
      accessToken: "tok",
      fetchImpl: async () => {
        setTimeout(() => abortCtrl.abort(), 30);
        return await new Promise<Response>(() => {});
      },
    });
    await assert.rejects(
      () =>
        HyperCallSession.connect({
          identity: { name: "test", title: "Test", version: "0.2.0" },
          cliCommand: env!.cliCommand,
          mcpClient: hangingMcp,
          signal: abortCtrl.signal,
          onPrompt: async () => "ok",
        }),
      /aborted/,
    );
  });

  it("HyperLiteMcpClient handles stateless (sessionId=null) concurrent 404 retry and close() during initialize()", async () => {
    let initCalls = 0;
    let toolCall404Budget = 2;
    const initGate: { release: (() => void) | null } = { release: null };
    let holdNextInit = false;

    const client = new HyperLiteMcpClient({
      url: "https://api.prod.hyper.video/mcp",
      accessToken: "tok_stateless",
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: { name?: string };
        };

        if (body.method === "initialize") {
          initCalls += 1;
          if (holdNextInit) {
            holdNextInit = false;
            await new Promise<void>((resolve) => {
              initGate.release = resolve;
            });
          } else {
            await new Promise((r) => setTimeout(r, 25));
          }
          // Stateless server: intentionally NO Mcp-Session-Id response header!
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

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
          if (toolCall404Budget > 0) {
            toolCall404Budget -= 1;
            return new Response("Session expired", { status: 404 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: `ok:${body.params?.name}` }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response("Not found", { status: 404 });
      },
    });

    await client.listTools({ refresh: true });
    assert.equal(initCalls, 1);

    // Two concurrent calls both hit HTTP 404 on a stateless server (sessionId === null):
    // monotonic sessionEpoch ensures they coalesce onto a SINGLE re-initialization!
    const [r1, r2] = await Promise.all([
      client.callTool("tool_a", {}),
      client.callTool("tool_b", {}),
    ]);
    assert.equal(initCalls, 2);
    assert.equal((r1.content[0] as { text?: string } | undefined)?.text, "ok:tool_a");
    assert.equal((r2.content[0] as { text?: string } | undefined)?.text, "ok:tool_b");

    // Calling close() while initialize() is in flight must reject the stale initialize
    // instead of resurrecting the closed client, and a subsequent call re-initializes cleanly.
    client.close();
    holdNextInit = true;
    const inFlight = client.listTools({ refresh: true });
    await new Promise((r) => setTimeout(r, 15));
    client.close();
    initGate.release?.();
    await assert.rejects(() => inFlight, /closed during initialization/);

    const afterReopen = await client.listTools({ refresh: true });
    assert.equal(afterReopen[0]?.name, "hyper_list_documents");
    assert.equal(initCalls, 4);
  });
});
