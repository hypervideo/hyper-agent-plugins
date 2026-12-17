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
    const posted: string[] = [];
    env = new MockHeadlessEnv({
      wakeWordAvailable: false,
      voiceEnabled: false,
      sseMcp: true,
      mcpTools: [
        {
          name: "post_chat",
          description: "Post message to Hyper chat",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          handler: (args) => {
            posted.push(String(args.text ?? ""));
            return { content: [{ type: "text", text: "posted" }] };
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

    await session.callMeetingTool("post_chat", { text: "Posted via canonical /mcp" });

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
    assert.deepEqual(posted, ["Posted via canonical /mcp"]);

    session.say("Ready for the next task.");
    const sayCmd = await conn.waitForCommand((c) => c.type === "say");
    assert.equal(sayCmd.type === "say" ? sayCmd.text : "", "Ready for the next task.");

    session.disconnect();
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

    session.disconnect();
    await conn.waitForCommand((c) => c.type === "leave");
  });
});
