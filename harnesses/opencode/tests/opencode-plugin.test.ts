import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { HyperLiteMcpClient } from "../../agent-bridge/src/hyper-mcp-client.js";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";
import { createHyperOpenCodePlugin, type OpenCodePluginInput } from "../src/index.js";

describe("@hypervideo/opencode-plugin", () => {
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

  it("registers /hyper command, joins via hyper-headless-cli, drives client.session.prompt, streams tool progress, and calls canonical /mcp", async () => {
    const chatLog: string[] = [];
    env = new MockHeadlessEnv({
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
    await env.start();
    Object.assign(process.env, env.env);

    const prompted: Array<{ id: string; text: string; system?: string }> = [];

    const mockInput: OpenCodePluginInput = {
      directory: process.cwd(),
      client: {
        session: {
          prompt: async ({ path, body }) => {
            const text = body.parts.map((p) => p.text).join("\n");
            prompted.push({ id: path.id, text, system: body.system });
            return { data: { parts: [{ type: "text", text: `OpenCode answered: ${text}` }] } };
          },
        },
      },
    };

    const plugin = createHyperOpenCodePlugin({
      cliCommand: env.cliCommand,
      mcpClient: new HyperLiteMcpClient({
        url: env.mcpUrl,
        accessToken: "test-access-token",
      }),
    });
    const hooks = await plugin(mockInput);

    const cfg: Record<string, unknown> = {};
    await hooks.config?.(cfg);
    assert.ok((cfg.command as Record<string, unknown>).hyper);

    const parts: Array<{ type: string; text?: string }> = [{ type: "text", text: "orig" }];
    await hooks["command.execute.before"]?.(
      { command: "hyper", sessionID: "oc-sess-1", arguments: "join" },
      { parts },
    );
    assert.ok(parts[0]?.text?.includes("connected"));

    const conn = await env.waitForConnection();

    await hooks.tool!.hyper_post_chat!.execute(
      { text: "Hi from OpenCode" },
      { sessionID: "oc-sess-1" },
    );
    assert.deepEqual(chatLog, ["Hi from OpenCode"]);

    conn.emit({
      type: "task_received",
      task_id: "task-oc-1",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Check tests",
      recent_transcript: "",
    });

    const reply = await conn.waitForCommand((c) => c.type === "task_reply");
    assert.equal(reply.type === "task_reply" ? reply.task_id : "", "task-oc-1");
    assert.ok(
      reply.type === "task_reply" && reply.spoken_summary.includes("Check tests"),
    );
    assert.equal(prompted[0]?.id, "oc-sess-1");

    await hooks.tool!.hyper_call_leave!.execute({}, { sessionID: "oc-sess-1" });
    await conn.waitForCommand((c) => c.type === "leave");
  });
});
