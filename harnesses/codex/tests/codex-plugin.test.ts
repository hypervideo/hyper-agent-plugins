import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";
import { connectCodexAppServer } from "../src/app-server-bridge.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const MOCK_CODEX_APP_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.2" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
    return;
  }
  if (msg.method === "turn/start") {
    const activeTurn = "turn-1";
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurn } } });
    send({ jsonrpc: "2.0", method: "item/started", params: { item: { id: "it-1", type: "commandExecution", command: "git status" } } });
    send({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "it-1", type: "commandExecution", status: "completed" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Codex checked: " } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "all clean." } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: activeTurn, status: "completed" } } });
  }
});
`;

describe("OpenAI Codex CLI Hyper plugin", () => {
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

  it("ships valid native Codex plugin manifest (.codex-plugin/plugin.json), .mcp.json, marketplace.json, and skills", () => {
    const codexManifest = JSON.parse(
      readFileSync(resolve(PLUGIN_ROOT, ".codex-plugin/plugin.json"), "utf8"),
    ) as {
      name: string;
      mcpServers: string;
      skills: string;
    };
    assert.equal(codexManifest.name, "hyper");
    assert.equal(codexManifest.mcpServers, "./.mcp.json");
    assert.equal(codexManifest.skills, "./skills/");

    const dotMcp = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; cwd?: string }>;
    };
    assert.equal(dotMcp.mcpServers.hyper?.command, "node");
    assert.deepEqual(dotMcp.mcpServers.hyper?.args, ["./scripts/codex-mcp-server.mjs"]);
    assert.equal(dotMcp.mcpServers.hyper?.cwd, ".");

    const marketplace = JSON.parse(
      readFileSync(resolve(PLUGIN_ROOT, "../../.agents/plugins/marketplace.json"), "utf8"),
    ) as {
      name: string;
      plugins: Array<{ name: string; source: { path: string } }>;
    };
    assert.equal(marketplace.name, "hypervideo-plugins");
    assert.equal(marketplace.plugins[0]?.name, "hyper");
    assert.equal(marketplace.plugins[0]?.source.path, "./harnesses/codex");

    const skill = readFileSync(resolve(PLUGIN_ROOT, "skills/hyper-call/SKILL.md"), "utf8");
    assert.ok(skill.includes("hyper_call_join"));
  });

  it("connectCodexAppServer drives codex app-server turns over hyper-headless-cli and reports progress + reply", async () => {
    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const running = await connectCodexAppServer({
      cwd: process.cwd(),
      approve: "all",
      command: ["node", "-e", MOCK_CODEX_APP_SERVER],
      cliCommand: env.cliCommand,
      mcpClient: null,
      log: () => {},
    });

    try {
      const conn = await env.waitForConnection();
      assert.ok(conn.argv.includes("Codex"));

      conn.emit({
        type: "task_received",
        task_id: "task-codex-1",
        speaker_id: "p_1",
        speaker: "Robin",
        request: "Check git status",
        recent_transcript: "",
      });

      const prog = await conn.waitForCommand((c) => c.type === "task_progress");
      assert.ok(prog.type === "task_progress" && prog.step.includes("git status"));

      const reply = await conn.waitForCommand((c) => c.type === "task_reply");
      assert.equal(
        reply.type === "task_reply" ? reply.spoken_summary : "",
        "Codex checked: all clean.",
      );
    } finally {
      running.close();
      await running.done;
    }
  });
});
