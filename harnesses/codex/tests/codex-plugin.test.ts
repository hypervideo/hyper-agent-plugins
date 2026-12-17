import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { JsonRpcMessage } from "../../agent-bridge/src/protocol.js";
import { MockHeadlessEnv } from "../../agent-bridge/tests/helpers/mock-headless-env.js";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("OpenAI Codex CLI Hyper plugin", () => {
  const tempDirs: string[] = [];
  let env: MockHeadlessEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.stop();
      env = null;
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

  it("spawns scripts/codex-mcp-server.mjs over stdio, joins via hyper-headless-cli, queues tasks, and completes replies", async () => {
    env = new MockHeadlessEnv();
    await env.start();

    const dir = mkdtempSync(join(tmpdir(), "hyper-codex-plugin-test-"));
    tempDirs.push(dir);
    const captureFile = join(dir, "codex-queue-args.json");
    const fakeCodex = join(dir, "fake-codex.mjs");
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)));
`,
    );
    chmodSync(fakeCodex, 0o755);

    const child = spawn(
      process.execPath,
      [resolve(PLUGIN_ROOT, "scripts/codex-mcp-server.mjs")],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...env.env,
          CODEX_THREAD_ID: "thr-codex-live-1",
          HYPER_CODEX_BIN: fakeCodex,
        },
      },
    );

    const messages: JsonRpcMessage[] = [];
    const waiters: Array<{
      pred: (m: JsonRpcMessage) => boolean;
      resolve: (m: JsonRpcMessage) => void;
    }> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as JsonRpcMessage;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });

    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise<JsonRpcMessage>((resolveP, reject) => {
        const existing = messages.find((m) => m.id === id);
        if (existing) return resolveP(existing);
        const t = setTimeout(() => reject(new Error("timeout")), 5_000);
        waiters.push({
          pred: (m) => m.id === id,
          resolve: (m) => {
            clearTimeout(t);
            resolveP(m);
          },
        });
      });
    };

    try {
      await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });

      const listed = await rpc(2, "tools/list");
      const toolNames = (listed.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      assert.ok(toolNames.includes("hyper_call_join"));
      assert.ok(toolNames.includes("hyper_call_reply"));
      assert.ok(!toolNames.includes("hyper_call_wait_for_request"));

      const joinRes = await rpc(3, "tools/call", { name: "hyper_call_join", arguments: {} });
      const parsedJoin = JSON.parse(
        (joinRes.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { connected: boolean; meetingName: string };
      assert.equal(parsedJoin.connected, true);
      assert.equal(parsedJoin.meetingName, "Test Standup");

      const conn = await env.waitForConnection();
      assert.ok(conn.argv.includes("--name"));
      assert.ok(conn.argv.includes("Codex"));

      conn.emit({
        type: "task_received",
        task_id: "task-codex-1",
        speaker_id: "p_1",
        speaker: "Robin",
        request: "Check git status",
        recent_transcript: "",
      });

      let queuedArgv: string[] | null = null;
      for (let i = 0; i < 40; i++) {
        try {
          queuedArgv = JSON.parse(readFileSync(captureFile, "utf8")) as string[];
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      assert.ok(queuedArgv, "expected codex queue to be invoked");
      assert.equal(queuedArgv[0], "queue");
      assert.equal(queuedArgv[1], "--thread");
      assert.equal(queuedArgv[2], "thr-codex-live-1");
      assert.ok(queuedArgv[4]?.includes("Check git status"));

      await rpc(4, "tools/call", {
        name: "hyper_call_report_tool",
        arguments: { turn_id: "task-codex-1", step: "Checking git status" },
      });
      const prog = await conn.waitForCommand((c) => c.type === "task_progress");
      assert.equal(prog.type === "task_progress" ? prog.step : "", "Checking git status");

      await rpc(5, "tools/call", {
        name: "hyper_call_reply",
        arguments: { turn_id: "task-codex-1", answer: "Codex checked: all clean." },
      });
      const reply = await conn.waitForCommand((c) => c.type === "task_reply");
      assert.equal(
        reply.type === "task_reply" ? reply.spoken_summary : "",
        "Codex checked: all clean.",
      );
    } finally {
      child.kill("SIGTERM");
    }
  });
});
