/**
 * Zero-dependency Streamable HTTP MCP client talking directly to `hyper-lite`'s
 * canonical `/mcp` server (`https://api.prod.hyper.video/mcp`) using the
 * user's stored OAuth bearer token (`~/.hyper/auth.json`).
 *
 * Replaces the retired gateway WebSocket MCP tunnel so chat, canvas, docs, and
 * meeting context tools flow straight through Hyper's canonical MCP surface.
 */

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<Record<string, unknown>>;
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface HyperLiteMcpClientOptions {
  /** Base MCP endpoint URL (e.g. `https://api.prod.hyper.video/mcp`). */
  readonly url: string;
  /** OAuth bearer access token (`~/.hyper/auth.json`). */
  readonly accessToken: string;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly fetchImpl?: typeof fetch;
}

function parseSseJsonMessages(raw: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    const joined = dataLines.join("\n").trim();
    if (!joined) continue;
    try {
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === "object") {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON SSE keepalives/comments.
    }
  }
  return results;
}

export class HyperLiteMcpClient {
  private readonly url: string;
  private readonly accessToken: string;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly fetchImpl: typeof fetch;
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized = false;
  private cachedTools: McpToolDefinition[] | null = null;

  constructor(options: HyperLiteMcpClientOptions) {
    this.url = options.url;
    this.accessToken = options.accessToken;
    this.clientName = options.clientName ?? "hyper-agent-plugin";
    this.clientVersion = options.clientVersion ?? "0.2.0";
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  get mcpUrl(): string {
    return this.url;
  }

  private async postRpc(
    body: Record<string, unknown>,
    expectResponse: boolean,
  ): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }

    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) {
      this.sessionId = sid;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyper MCP HTTP ${res.status}: ${text || res.statusText}`);
    }

    if (!expectResponse || res.status === 202 || res.status === 204) {
      return null;
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const raw = await res.text();
    if (!raw.trim()) {
      return null;
    }

    let message: Record<string, unknown> | undefined;
    if (contentType.includes("text/event-stream")) {
      const events = parseSseJsonMessages(raw);
      message =
        events.find((ev) => ev.id === body.id) ??
        events.find((ev) => "result" in ev || "error" in ev);
    } else {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        message = (parsed as Array<Record<string, unknown>>).find((m) => m.id === body.id);
      } else if (parsed && typeof parsed === "object") {
        message = parsed as Record<string, unknown>;
      }
    }

    if (!message) {
      throw new Error("Hyper MCP returned no JSON-RPC response payload.");
    }
    if (message.error && typeof message.error === "object") {
      const err = message.error as { code?: number; message?: string };
      throw new Error(`Hyper MCP error (${err.code ?? -32000}): ${err.message ?? "unknown"}`);
    }
    return message;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.postRpc(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: {
            name: this.clientName,
            version: this.clientVersion,
          },
        },
      },
      true,
    );
    await this.postRpc(
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      },
      false,
    );
    this.initialized = true;
  }

  async listTools(options?: { readonly refresh?: boolean }): Promise<readonly McpToolDefinition[]> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!options?.refresh && this.cachedTools !== null) {
      return this.cachedTools;
    }
    const msg = await this.postRpc(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/list",
        params: {},
      },
      true,
    );
    const result = msg?.result as { tools?: McpToolDefinition[] } | undefined;
    this.cachedTools = Array.isArray(result?.tools) ? result.tools : [];
    return this.cachedTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpToolCallResult> {
    if (!this.initialized) {
      await this.initialize();
    }
    const msg = await this.postRpc(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      },
      true,
    );
    const result = msg?.result as McpToolCallResult | undefined;
    if (!result || !Array.isArray(result.content)) {
      return { content: [{ type: "text", text: JSON.stringify(result ?? {}) }] };
    }
    return result;
  }

  close(): void {
    this.initialized = false;
    this.cachedTools = null;
    this.sessionId = null;
  }
}
