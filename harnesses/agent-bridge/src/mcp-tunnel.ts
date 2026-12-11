/**
 * In-process MCP client tunneled over `HyperCallLink` (`mcp-open` / `mcp` / `mcp-close`).
 *
 * Exposes all `hyper-call` tools (`post_chat`, `transcript`, `participants`,
 * and any remote meeting open-canvas tools like `hyper_get_open_canvas`,
 * `hyper_get_canvas`, `hyper_use_canvas_tool`) directly to native harness plugins
 * without needing a separate Unix socket or `hyper-agent mcp` subprocess.
 */

import type { HyperCallLink } from "./link.js";
import type { JsonRpcMessage, LinkFrame } from "./protocol.js";

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<Record<string, unknown>>;
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export class HyperCallMcpClient {
  private readonly link: HyperCallLink;
  private readonly connId: number;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private initialized = false;
  private closed = false;
  private cachedTools: McpToolDefinition[] | null = null;
  private readonly onFrameBound: (frame: LinkFrame) => void;
  private readonly onCloseBound: () => void;

  constructor(link: HyperCallLink, connId = 1) {
    this.link = link;
    this.connId = connId;
    this.onFrameBound = (frame) => this.handleFrame(frame);
    this.onCloseBound = () => this.handleClosed("Hyper call link closed");
    this.link.on("frame", this.onFrameBound);
    this.link.on("close", this.onCloseBound);
  }

  /** Opens the tunneled MCP connection and completes the MCP `initialize` handshake. */
  async open(clientInfo = { name: "hyper-agent-bridge", version: "0.1.0" }): Promise<void> {
    if (this.initialized) return;
    if (this.closed) {
      throw new Error("MCP tunnel is already closed");
    }
    this.link.send({ channel: "mcp-open", conn: this.connId });
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo,
    });
    this.notify("notifications/initialized", {});
    this.initialized = true;
  }

  /** Lists all tools currently offered by the call's `hyper-call` MCP server. */
  async listTools(
    options: { readonly refresh?: boolean } = {},
  ): Promise<readonly McpToolDefinition[]> {
    if (!this.initialized) {
      await this.open();
    }
    if (!options.refresh && this.cachedTools !== null) {
      return this.cachedTools;
    }
    const result = (await this.request("tools/list", {})) as {
      readonly tools?: readonly McpToolDefinition[];
    };
    this.cachedTools = [...(result?.tools ?? [])];
    return this.cachedTools;
  }

  /** Invokes a tool on `hyper-call` (e.g. `post_chat`, `hyper_get_open_canvas`). */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<McpToolCallResult> {
    if (!this.initialized) {
      await this.open();
    }
    const result = (await this.request("tools/call", { name, arguments: args }, timeoutMs)) as
      | McpToolCallResult
      | undefined;
    return (
      result ?? {
        content: [{ type: "text", text: "" }],
      }
    );
  }

  close(): void {
    if (this.closed) return;
    if (this.initialized && this.link.isOpen) {
      this.link.send({ channel: "mcp-close", conn: this.connId });
    }
    this.handleClosed("MCP tunnel closed");
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.closed || !this.link.isOpen) {
      return Promise.reject(new Error("MCP tunnel is not open"));
    }
    const id = this.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.link.send({
        channel: "mcp",
        conn: this.connId,
        data: {
          jsonrpc: "2.0",
          id,
          method,
          params,
        },
      });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.link.isOpen) return;
    this.link.send({
      channel: "mcp",
      conn: this.connId,
      data: {
        jsonrpc: "2.0",
        method,
        params,
      },
    });
  }

  private handleFrame(frame: LinkFrame): void {
    if (frame.channel === "mcp-close" && frame.conn === this.connId) {
      this.handleClosed("Participant closed MCP tunnel");
      return;
    }
    if (frame.channel !== "mcp" || frame.conn !== this.connId) {
      return;
    }
    const msg: JsonRpcMessage = frame.data;
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private handleClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.link.off("frame", this.onFrameBound);
    this.link.off("close", this.onCloseBound);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
