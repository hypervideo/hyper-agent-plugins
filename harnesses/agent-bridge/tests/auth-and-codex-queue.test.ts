import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  AGENT_OAUTH_SCOPES,
  listActiveCallSessions,
  loadStoredAuth,
  pollDeviceLogin,
  startDeviceLogin,
} from "../src/auth.js";
import {
  HyperMcpServer,
  inferCodexHome,
  resolveActiveCodexSession,
} from "../src/mcp-server.js";
import { MockHeadlessEnv } from "./helpers/mock-headless-env.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

describe("OAuth Device Flow + Active Sessions + Codex Queue", () => {
  const tempDirs: string[] = [];
  let env: MockHeadlessEnv | null = null;

  afterEach(async () => {
    delete process.env.HYPER_CODEX_BIN;
    delete process.env.HYPER_CODEX_THREAD_FILE;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CODEX_HOME;
    delete process.env.HYPER_TEST_CTRL_PORT;
    delete process.env.HYPER_HEADLESS_CLI_BIN;
    delete process.env.HYPER_API_URL;
    delete process.env.HYPER_ACCESS_TOKEN;
    if (env) {
      await env.stop();
      env = null;
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("completes RFC 8628 device login, persists 0600 auth.json, and lists active call sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hyper-auth-test-"));
    tempDirs.push(dir);
    const authPath = join(dir, "auth.json");

    let tokenPolls = 0;
    let receivedScope = "";
    let receivedSessionsAuth = "";

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ authorization_servers: [base], resource: `${base}/mcp` }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/register") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ client_id: "hyper_oauth_test_client" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/device/code") {
        const form = new URLSearchParams(await readBody(req));
        receivedScope = form.get("scope") ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            device_code: "dev_code_123",
            user_code: "ABCD-EFGH",
            verification_uri: `${base}/oauth/mcp/device`,
            verification_uri_complete: `${base}/oauth/mcp/device?user_code=ABCD-EFGH`,
            interval: 1,
            expires_in: 300,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/mcp/token") {
        tokenPolls += 1;
        if (tokenPolls === 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "authorization_pending" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "hyper_tok_live_999",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/agent/sessions/active") {
        receivedSessionsAuth = req.headers.authorization ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sessions: [
              {
                sessionId: "sess-1",
                meetingName: "Sprint Planning",
                meetingCode: "abcd-efgh-ijkl",
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${port}`;

    try {
      const start = await startDeviceLogin({ apiUrl, authPath });
      assert.equal(receivedScope, AGENT_OAUTH_SCOPES);
      assert.equal(start.userCode, "ABCD-EFGH");

      const stored = await pollDeviceLogin(start, { authPath });
      assert.equal(stored.accessToken, "hyper_tok_live_999");
      assert.equal(loadStoredAuth(authPath)?.accessToken, "hyper_tok_live_999");
      assert.equal(statSync(authPath).mode & 0o777, 0o600);

      const sessions = await listActiveCallSessions({ authPath });
      assert.equal(receivedSessionsAuth, "Bearer hyper_tok_live_999");
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]?.meetingName, "Sprint Planning");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("discovers active Codex thread from CODEX_HOME rollout files and queues incoming headless-cli tasks", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "hyper-codex-home-"));
    tempDirs.push(codexHome);

    const cacheDir = join(codexHome, "plugins", "cache", "hypervideo-plugins", "hyper", "0.2.0");
    mkdirSync(cacheDir, { recursive: true });
    assert.equal(inferCodexHome(cacheDir), codexHome);

    const sessionDir = join(codexHome, "sessions", "2026", "12", "11");
    mkdirSync(sessionDir, { recursive: true });
    const threadId = "01a26704-5645-7242-ba8d-ae922273c359";
    writeFileSync(
      join(sessionDir, `rollout-2026-12-11T22-31-07-${threadId}.jsonl`),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: threadId, cwd: "/workspace/my-app" },
      })}\n`,
    );

    const resolved = resolveActiveCodexSession(cacheDir);
    assert.equal(resolved?.threadId, threadId);
    assert.equal(resolved?.cwd, "/workspace/my-app");
    assert.equal(resolved?.codexHome, codexHome);

    const captureFile = join(codexHome, "codex-queue-args.json");
    const fakeCodex = join(codexHome, "fake-codex.mjs");
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }));
`,
    );
    chmodSync(fakeCodex, 0o755);
    process.env.HYPER_CODEX_BIN = fakeCodex;
    process.env.HYPER_CODEX_THREAD_FILE = join(codexHome, "nonexistent-threads.json");

    env = new MockHeadlessEnv();
    await env.start();
    Object.assign(process.env, env.env);

    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HyperMcpServer({
      mode: "codex-queue",
      identity: { name: "codex", title: "Codex", version: "0.2.0", program: "codex" },
      defaultCwd: cacheDir,
      cliCommand: env.cliCommand,
      mcpClient: null,
      input,
      output,
      log: () => {},
    });
    server.start();

    try {
      await server.joinCall({});
      const conn = await env.waitForConnection();

      conn.emit({
        type: "task_received",
        task_id: "task-99",
        speaker_id: "p_owner",
        speaker: "Robin",
        request: "Check why the auth test failed",
        recent_transcript: "",
      });

      let captured: { argv: string[]; codexHome: string } | null = null;
      for (let i = 0; i < 40; i++) {
        try {
          captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
            argv: string[];
            codexHome: string;
          };
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      assert.ok(captured, "expected codex queue to be spawned");
      assert.equal(captured.argv[0], "queue");
      assert.equal(captured.argv[1], "--thread");
      assert.equal(captured.argv[2], threadId);
      assert.equal(captured.argv[3], "--message");
      assert.ok(captured.argv[4]?.includes("Check why the auth test failed"));
      assert.ok(captured.argv[4]?.includes("hyper_call_reply"));
      assert.equal(captured.argv[5], "--resume");
      assert.equal(captured.codexHome, codexHome);
    } finally {
      server.close();
    }
  });
});
