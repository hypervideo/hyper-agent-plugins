import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { HyperLiteMcpClient } from "../../agent-bridge/src/hyper-mcp-client.js";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";
import {
  createHyperPiExtension,
  type PiEventPayload,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolDefinition,
} from "../src/index.js";

describe("@hypervideo/pi-hyper extension", () => {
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

  it("handles /hyper join via hyper-headless-cli, updates TUI status, drives sendUserMessage, streams progress, and calls canonical /mcp", async () => {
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
    const notifications: Array<{ msg: string; level?: string }> = [];

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      ui: {
        setStatus: (_k, text) => statuses.push(text),
        setWidget: () => {},
        notify: (msg, level) => notifications.push({ msg, level }),
      },
      abort: () => {},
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

    const extension = createHyperPiExtension({
      cliCommand: env.cliCommand,
      mcpClient: new HyperLiteMcpClient({
        url: env.mcpUrl,
        accessToken: "test-access-token",
      }),
    });
    extension(api);
    assert.ok(commands.has("hyper"));
    assert.ok(tools.has("hyper_call_tool"));
    assert.ok(!tools.has("hyper_post_chat"));

    await commands.get("hyper")!("join", ctx);
    const conn = await env.waitForConnection();
    assert.ok(statuses.some((s) => s?.includes("live")));

    await tools
      .get("hyper_call_tool")!
      .execute(
        "tc-1",
        { name: "hyper_list_documents", arguments: { query: "prs" } },
        undefined,
        undefined,
        ctx,
      );
    assert.deepEqual(docQueries, ["prs"]);

    conn.emit({
      type: "task_received",
      task_id: "task-pi-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "List open PRs",
      recent_transcript: "",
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

    const prog = await conn.waitForCommand((c) => c.type === "task_progress");
    assert.ok(prog.type === "task_progress" && prog.step.includes("bash"));

    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "There is 1 open PR.");

    await commands.get("hyper")!("leave", ctx);
    await conn.waitForCommand((c) => c.type === "leave");
    assert.equal(statuses.at(-1), undefined);
    assert.ok(notifications.length > 0);
  });

  it("handles sendUserMessage errors, ignores unrelated prior agent_end, aborts on disconnect, and catches /hyper errors", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const listeners = new Map<
      string,
      Array<(e: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>>
    >();
    const commands = new Map<
      string,
      (args: string, ctx: PiExtensionContext) => Promise<void> | void
    >();
    let throwNextSend = true;
    let abortCalls = 0;
    const notifications: Array<{ msg: string; level?: string }> = [];

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      isIdle: () => true,
      ui: {
        setStatus: () => {},
        setWidget: () => {},
        notify: (msg, level) => notifications.push({ msg, level }),
      },
      abort: () => {
        abortCalls += 1;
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
      registerTool: () => {},
      sendUserMessage: () => {
        if (throwNextSend) {
          throwNextSend = false;
          throw new Error("queue full");
        }
      },
    };

    const extension = createHyperPiExtension({
      cliCommand: env.cliCommand,
      mcpClient: null,
    });
    extension(api);

    // /hyper login with an invalid insecure URL notifies error instead of throwing unhandled rejection.
    await commands.get("hyper")!("login http://evil.example.com", ctx);
    assert.ok(notifications.some((n) => n.level === "error" && n.msg.includes("Hyper command failed")));

    await commands.get("hyper")!("join", ctx);
    const conn = await env.waitForConnection();

    // 1) sendUserMessage throwing fails task_1 cleanly without wedging serializePrompts.
    conn.emit({
      type: "task_received",
      task_id: "task-err-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "First",
      recent_transcript: "",
    });
    const failed = await conn.waitForCommand((c) => c.type === "task_failed");
    assert.equal(failed.type === "task_failed" ? failed.task_id : "", "task-err-1");

    // 2) Simulate an unrelated Pi turn already in progress before task_2 arrives.
    await emit("agent_start", {});
    conn.emit({
      type: "task_received",
      task_id: "task-busy-2",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Second",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 30));

    // Unrelated prior run finishes without our marker -> must be ignored!
    await emit("agent_end", {
      messages: [{ role: "assistant", content: "Old unrelated reply" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      conn.commands.some((c) => c.type === "task_reply" && c.task_id === "task-busy-2"),
      false,
    );

    // Now our turn runs and finishes -> triggers task_reply with our answer.
    await emit("agent_start", {});
    await emit("message_end", {
      message: { role: "assistant", content: "Actual second answer" },
    });
    await emit("agent_end", {});

    const reply = await conn.waitForCommand(
      (c) => c.type === "task_reply" && c.task_id === "task-busy-2",
    );
    assert.equal(reply.type === "task_reply" ? reply.spoken_summary : "", "Actual second answer");

    // 3) Start task_3, then disconnect -> must invoke ctx.abort().
    conn.emit({
      type: "task_received",
      task_id: "task-abort-3",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Third",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 30));
    await commands.get("hyper")!("leave", ctx);
    assert.equal(abortCalls, 1);
  });

  it("steered turn agent_end ignores pre-marker assistant text and timeout calls ctx.abort()", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const listeners = new Map<
      string,
      Array<(e: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>>
    >();
    const commands = new Map<
      string,
      (args: string, ctx: PiExtensionContext) => Promise<void> | void
    >();
    let abortCalls = 0;

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      isIdle: () => true,
      ui: {
        setStatus: () => {},
        setWidget: () => {},
        notify: () => {},
      },
      abort: () => {
        abortCalls += 1;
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
      registerTool: () => {},
      sendUserMessage: () => {},
    };

    const extension = createHyperPiExtension({
      cliCommand: env.cliCommand,
      mcpClient: null,
      turnTimeoutMs: 80,
    });
    extension(api);

    await commands.get("hyper")!("join", ctx);
    const conn = await env.waitForConnection();

    // 1) Steered turn finishes with ONLY pre-marker assistant text in event.messages:
    //    must NEVER leak that pre-marker assistant reply!
    await emit("agent_start", {});
    conn.emit({
      type: "task_received",
      task_id: "task-steer-pre",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Steered without post-marker reply",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 30));

    await emit("agent_end", {
      messages: [
        { role: "user", content: "unrelated earlier user prompt" },
        { role: "assistant", content: "LEAKED PRE-MARKER ASSISTANT TEXT" },
        { role: "user", content: "[Hyper Call Task task-steer-pre]\nSteered prompt" },
      ],
    });
    const reply1 = await conn.waitForCommand(
      (c) => c.type === "task_reply" && c.task_id === "task-steer-pre",
    );
    assert.equal(reply1.type, "task_reply");
    if (reply1.type === "task_reply") {
      assert.ok(!reply1.spoken_summary.includes("LEAKED PRE-MARKER"));
      assert.equal(reply1.spoken_summary, "Done.");
    }

    // 2) Steered turn with BOTH pre-marker and post-marker assistant messages picks post-marker only.
    await emit("agent_start", {});
    conn.emit({
      type: "task_received",
      task_id: "task-steer-post",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Steered with post-marker reply",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 30));

    await emit("agent_end", {
      messages: [
        { role: "assistant", content: "OLD PRE-MARKER TEXT" },
        { role: "user", content: "[Hyper Call Task task-steer-post]\nSteered prompt" },
        { role: "assistant", content: "POST-MARKER ANSWER" },
      ],
    });
    const reply2 = await conn.waitForCommand(
      (c) => c.type === "task_reply" && c.task_id === "task-steer-post",
    );
    assert.equal(reply2.type === "task_reply" ? reply2.spoken_summary : "", "POST-MARKER ANSWER");

    // 3) Turn timeout invokes ctx.abort() before sending task_failed.
    conn.emit({
      type: "task_received",
      task_id: "task-timeout-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Hang forever",
      recent_transcript: "",
    });
    const failed = await conn.waitForCommand(
      (c) => c.type === "task_failed" && c.task_id === "task-timeout-1",
    );
    assert.equal(failed.type, "task_failed");
    assert.equal(abortCalls, 1);

    await commands.get("hyper")!("leave", ctx);
  });

  it("turn timeout fails with task_failed (not task_reply) when ctx.abort() synchronously triggers agent_end", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const listeners = new Map<
      string,
      Array<(e: PiEventPayload, ctx: PiExtensionContext) => void | Promise<void>>
    >();
    const commands = new Map<
      string,
      (args: string, ctx: PiExtensionContext) => Promise<void> | void
    >();
    let abortCalls = 0;
    let syncAgentEndRan = false;

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      isIdle: () => true,
      ui: {
        setStatus: () => {},
        setWidget: () => {},
        notify: () => {},
      },
      abort: () => {
        abortCalls += 1;
        syncAgentEndRan = true;
        // Synchronously fire agent_end inside abort() with partial assistant text.
        for (const fn of listeners.get("agent_end") ?? []) {
          void fn(
            {
              messages: [
                { role: "assistant", content: "Partial reply from synchronous abort" },
              ],
            },
            ctx,
          );
        }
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
      registerTool: () => {},
      sendUserMessage: () => {},
    };

    const extension = createHyperPiExtension({
      cliCommand: env.cliCommand,
      mcpClient: null,
      turnTimeoutMs: 60,
    });
    extension(api);

    await commands.get("hyper")!("join", ctx);
    const conn = await env.waitForConnection();

    conn.emit({
      type: "task_received",
      task_id: "task-sync-abort-timeout",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Hang until timeout",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 15));

    // Also record partial streamed assistant text before timeout fires.
    await emit("message_end", {
      message: { role: "assistant", content: "Streamed partial text" },
    });

    const failed = await conn.waitForCommand(
      (c) => c.type === "task_failed" && c.task_id === "task-sync-abort-timeout",
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(failed.type, "task_failed");
    if (failed.type === "task_failed") {
      assert.ok(failed.error.includes("Timed out"));
    }
    assert.equal(abortCalls, 1);
    assert.equal(syncAgentEndRan, true);
    assert.equal(
      conn.commands.some(
        (c) => c.type === "task_reply" && c.task_id === "task-sync-abort-timeout",
      ),
      false,
    );

    await commands.get("hyper")!("leave", ctx);
  });
});
