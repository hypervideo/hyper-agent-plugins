import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodePairingCode, encodePairingUri, parsePairingInput } from "../src/pairing.js";
import {
  extractPromptText,
  extractSystemPrompt,
  LINK_PROTOCOL_VERSION,
  makeAgentMessageChunkFrame,
  makeToolCallFrame,
  makeToolCallUpdateFrame,
} from "../src/protocol.js";

describe("pairing code & URI parsing", () => {
  const sampleUrl = "wss://worker.hyper.test/v1/plugins/agent/run-42/link";
  const sampleToken = "tok_live_abc123._-XYZ";

  it("round-trips hyper_link_v1 pairing codes", () => {
    const code = encodePairingCode({ url: sampleUrl, token: sampleToken });
    assert.equal(code.startsWith("hyper_link_v1."), true);
    assert.deepEqual(parsePairingInput(code), { url: sampleUrl, token: sampleToken });
  });

  it("round-trips hyper-agent://join URIs", () => {
    const uri = encodePairingUri({ url: sampleUrl, token: sampleToken });
    assert.equal(uri.startsWith("hyper-agent://join?"), true);
    assert.deepEqual(parsePairingInput(uri), { url: sampleUrl, token: sampleToken });
  });

  it("parses full CLI shell snippet pasted directly from Connect local agent dialog", () => {
    const snippet = `HYPER_AGENT_LINK_TOKEN='${sampleToken}' hyper-agent connect '${sampleUrl}' -- claude-agent-acp`;
    assert.deepEqual(parsePairingInput(snippet), { url: sampleUrl, token: sampleToken });
  });

  it("parses bare URL with fallback envToken or whitespace-separated URL + token", () => {
    assert.deepEqual(parsePairingInput(sampleUrl, sampleToken), {
      url: sampleUrl,
      token: sampleToken,
    });
    assert.deepEqual(parsePairingInput(`${sampleUrl} ${sampleToken}`), {
      url: sampleUrl,
      token: sampleToken,
    });
  });

  it("rejects non-WebSocket schemes and missing tokens", () => {
    assert.throws(() => parsePairingInput("https://example.com/link", sampleToken));
    assert.throws(() => parsePairingInput(sampleUrl));
    assert.throws(() => parsePairingInput("hyper_link_v1.!!!not-valid-json!!!"));
  });
});

describe("protocol frame wire parity with Rust agent-connector", () => {
  it("protocol version matches Rust PROTOCOL_VERSION = 1", () => {
    assert.equal(LINK_PROTOCOL_VERSION, 1);
  });

  it("builds exact ACP session/update frames", () => {
    assert.deepEqual(makeAgentMessageChunkFrame("sess-1", "Done!"), {
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done!" },
          },
        },
      },
    });

    assert.deepEqual(makeToolCallFrame("sess-1", "tc-1", "Reading foo.ts", "read"), {
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Reading foo.ts",
            kind: "read",
            status: "in_progress",
          },
        },
      },
    });

    assert.deepEqual(makeToolCallUpdateFrame("sess-1", "tc-1", "completed", "Read foo.ts"), {
      channel: "acp",
      data: {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            title: "Read foo.ts",
          },
        },
      },
    });
  });

  it("extracts prompt text and systemPrompt across ACP payload shapes", () => {
    assert.equal(
      extractPromptText({
        prompt: [
          { type: "text", text: "Hello" },
          { type: "image", data: "..." },
          { type: "text", text: "World" },
        ],
      }),
      "Hello\nWorld",
    );
    assert.equal(extractSystemPrompt({ systemPrompt: "Be brief" }), "Be brief");
    assert.equal(
      extractSystemPrompt({ _meta: { systemPrompt: { append: "Call context" } } }),
      "Call context",
    );
  });
});
