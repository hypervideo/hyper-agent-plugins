import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { HyperLiteMcpClient } from "../../agent-bridge/src/hyper-mcp-client.js";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";
import {
  createHyperOpenCodePlugin,
  type OpenCodePluginInput,
  type OpenCodeZodSchema,
  type OpenCodeZodType,
} from "../src/index.js";

function createFakeZodSchema(): OpenCodeZodSchema {
  const makeNode = (kind: string, meta: Record<string, unknown> = {}): OpenCodeZodType => {
    const node = {
      _zodKind: kind,
      ...meta,
      optional() {
        return makeNode("optional", { inner: node });
      },
      describe(description: string) {
        return makeNode(kind, { ...meta, description });
      },
    };
    return node;
  };
  return {
    string: () => makeNode("string"),
    unknown: () => makeNode("unknown"),
    record: (key, value) => makeNode("record", { key, value }),
  };
}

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

  it("registers /hyper command, uses Zod tool args, joins via hyper-headless-cli, drives client.session.prompt, forwards abort, and calls canonical /mcp", async () => {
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

    const prompted: Array<{ id: string; text: string; system?: string }> = [];
    const abortedIds: string[] = [];

    const mockInput: OpenCodePluginInput = {
      directory: process.cwd(),
      client: {
        session: {
          prompt: async ({ path, body }) => {
            const text = body.parts.map((p) => p.text).join("\n");
            prompted.push({ id: path.id, text, system: body.system });
            return { data: { parts: [{ type: "text", text: `OpenCode answered: ${text}` }] } };
          },
          abort: async ({ path }) => {
            abortedIds.push(path.id);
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
      schema: createFakeZodSchema(),
    });
    const hooks = await plugin(mockInput);

    // Ensure non-existent hyper_post_chat was removed and args use Zod schema objects, not JSON Schema.
    assert.equal(hooks.tool?.hyper_post_chat, undefined);
    const callToolArgs = hooks.tool!.hyper_call_tool!.args as Record<string, { _zodKind?: string }>;
    assert.equal(callToolArgs.name?._zodKind, "string");
    assert.equal(callToolArgs.arguments?._zodKind, "optional");
    assert.deepEqual(hooks.tool!.hyper_call_leave!.args, {});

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

    await hooks.tool!.hyper_call_tool!.execute(
      { name: "hyper_list_documents", arguments: { query: "standup" } },
      { sessionID: "oc-sess-1" },
    );
    assert.deepEqual(docQueries, ["standup"]);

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
    assert.deepEqual(abortedIds, []);
  });

  it("forwards turn.signal abort to ctx.client.session.abort when call disconnects mid-prompt", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const abortedIds: string[] = [];
    let releasePrompt: (() => void) | null = null;

    const mockInput: OpenCodePluginInput = {
      directory: process.cwd(),
      client: {
        session: {
          prompt: async () =>
            await new Promise((resolve) => {
              releasePrompt = () => resolve({ data: { parts: [] } });
            }),
          abort: async ({ path }) => {
            abortedIds.push(path.id);
            releasePrompt?.();
          },
        },
      },
    };

    const plugin = createHyperOpenCodePlugin({
      cliCommand: env.cliCommand,
      mcpClient: null,
      schema: createFakeZodSchema(),
    });
    const hooks = await plugin(mockInput);

    await hooks.tool!.hyper_call_join!.execute({}, { sessionID: "oc-abort-sess" });
    const conn = await env.waitForConnection();

    conn.emit({
      type: "task_received",
      task_id: "task-oc-abort",
      speaker_id: "p_1",
      speaker: "Robin",
      request: "Long task",
      recent_transcript: "",
    });
    await new Promise((r) => setTimeout(r, 40));

    await hooks.tool!.hyper_call_leave!.execute({}, { sessionID: "oc-abort-sess" });
    assert.deepEqual(abortedIds, ["oc-abort-sess"]);
  });

  it("throws an explicit error instead of registering empty-arg tools when neither @opencode-ai/plugin nor zod is installed", async () => {
    const mockInput: OpenCodePluginInput = {
      directory: process.cwd(),
      client: {
        session: {
          prompt: async () => ({ data: { parts: [] } }),
        },
      },
    };
    const plugin = createHyperOpenCodePlugin();
    await assert.rejects(() => plugin(mockInput), /requires.*@opencode-ai\/plugin/);
  });
});
