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
    const chatLog: string[] = [];
    env = new MockHeadlessEnv({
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

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      ui: {
        setStatus: (_k, text) => statuses.push(text),
        setWidget: () => {},
        notify: () => {},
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
    assert.ok(tools.has("hyper_post_chat"));

    await commands.get("hyper")!("join", ctx);
    const conn = await env.waitForConnection();
    assert.ok(statuses.some((s) => s?.includes("live")));

    await tools
      .get("hyper_post_chat")!
      .execute("tc-1", { text: "Hello from Pi" }, undefined, undefined, ctx);
    assert.deepEqual(chatLog, ["Hello from Pi"]);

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
  });
});
