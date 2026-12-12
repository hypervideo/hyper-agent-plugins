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
  loadStoredAuth,
  pollDeviceLogin,
  requestZeroArgCallJoin,
  startDeviceLogin,
} from "../src/auth.js";
import {
  HyperMcpServer,
  inferCodexHome,
  resolveActiveCodexSession,
} from "../src/mcp-server.js";
import { encodePairingCode } from "../src/pairing.js";
import { MockGatewayServer } from "./helpers/mock-gateway.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

describe("Zero-arg OAuth Device Flow + Join Requests + Codex Queue", () => {
  const tempDirs: string[] = [];
  let gateway: MockGatewayServer | null = null;

  afterEach(async () => {
    delete process.env.HYPER_CODEX_BIN;
    delete process.env.HYPER_CODEX_THREAD_FILE;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CODEX_HOME;
    if (gateway) {
      await gateway.stop();
      gateway = null;
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("completes RFC 8628 device login, persists 0600 auth.json, and resolves zero-arg call join", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hyper-auth-test-"));
    tempDirs.push(dir);
    const authPath = join(dir, "auth.json");

    let tokenPolls = 0;
    let joinPolls = 0;
    let receivedScope = "";
    let receivedJoinAuth = "";
    let receivedJoinBody: Record<string, unknown> = {};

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

      if (req.method === "POST" && url.pathname === "/v1/agent/join-requests") {
        receivedJoinAuth = req.headers.authorization ?? "";
        receivedJoinBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            requestId: "sess-1.req-1",
            meetingName: "Sprint Planning",
            meetingCode: "abcd-efgh-ijkl",
            expiresAtMs: Date.now() + 90_000,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/agent/join-requests/sess-1.req-1") {
        joinPolls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (joinPolls === 1) {
          res.end(JSON.stringify({ status: "pending" }));
        } else {
          res.end(
            JSON.stringify({
              status: "approved",
              url: "wss://worker.example.com/v1/plugins/agent/run-9/link",
              token: "gw_ephemeral_token",
            }),
          );
        }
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

      const statuses: string[] = [];
      const approved = await requestZeroArgCallJoin({
        agentName: "Codex",
        vendor: "openai",
        cwd: "/repo/hyper",
        authPath,
        onStatus: (m) => statuses.push(m),
      });

      assert.equal(receivedJoinAuth, "Bearer hyper_tok_live_999");
      assert.equal(receivedJoinBody.agentName, "Codex");
      assert.equal(receivedJoinBody.vendor, "openai");
      assert.equal(receivedJoinBody.cwd, "/repo/hyper");
      assert.equal(approved.url, "wss://worker.example.com/v1/plugins/agent/run-9/link");
      assert.equal(approved.token, "gw_ephemeral_token");
      assert.equal(approved.meetingName, "Sprint Planning");
      assert.ok(statuses.some((s) => s.includes("Sprint Planning")));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("discovers active Codex thread & workspace cwd from CODEX_HOME rollout files and queues incoming turns", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "hyper-codex-home-"));
    tempDirs.push(codexHome);

    // Infer CODEX_HOME from a plugin cache path even when CODEX_HOME env is stripped
    const cacheDir = join(codexHome, "plugins", "cache", "hypervideo-plugins", "hyper", "0.1.0");
    mkdirSync(cacheDir, { recursive: true });
    assert.equal(inferCodexHome(cacheDir), codexHome);

    // Write a Codex rollout file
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

    // Create a fake `codex` binary that captures queued CLI args to a file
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

    gateway = new MockGatewayServer({ expectedToken: "tok-codex-queue" });
    const wsUrl = await gateway.start();
    const pairingCode = encodePairingCode({ url: wsUrl, token: "tok-codex-queue" });

    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HyperMcpServer({
      mode: "codex-queue",
      identity: { name: "codex", title: "Codex", version: "0.1.0", program: "codex" },
      defaultCwd: cacheDir,
      input,
      output,
      log: () => {},
    });
    server.start();

    try {
      const connPromise = gateway.waitForConnection();
      const joinPromise = server.joinCall({ link: pairingCode });
      const conn = await connPromise;

      const hello = await conn.waitForFrame((f) => f.channel === "hello");
      assert.equal(hello.channel === "hello" ? hello.data.cwd : "", "/workspace/my-app");

      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } },
      });
      await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 1);
      conn.sendFrame({
        channel: "acp",
        data: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/workspace/my-app" } },
      });
      await conn.waitForFrame((f) => f.channel === "acp" && f.data.id === 2);
      await joinPromise;

      // Send a spoken prompt from the call
      conn.sendFrame({
        channel: "acp",
        data: {
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: {
            sessionId: "s1",
            prompt: [{ type: "text", text: "Check why the auth test failed" }],
          },
        },
      });

      // Wait for fake-codex to capture the queue invocation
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
