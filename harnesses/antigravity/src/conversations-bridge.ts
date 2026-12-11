/**
 * Antigravity local `ConversationService` Connect-HTTP client & Hyper call bridge.
 *
 * Talks to the local Antigravity Language Server (`http://$ANTIGRAVITY_LS_ADDRESS`
 * with `Connect-Protocol-Version: 1` and `x-antigravity-csrf-token`) so Hyper
 * call sessions can create, tag, and track conversations cleanly alongside
 * either the plugin's MCP server or a headless `agy acp` bridge.
 */

import { runAcpRelay, type AcpRelayOptions } from "@hypervideo/agent-bridge";

export interface AntigravityLsConfig {
  /** Base address such as `"127.0.0.1:42123"` or `"http://127.0.0.1:42123"`. */
  readonly address: string;
  readonly csrfToken: string;
  readonly fetchImpl?: typeof fetch;
}

export interface AntigravityConversationSummary {
  readonly conversationId: string;
  readonly title?: string;
  readonly tags?: readonly string[];
  readonly status?: string;
}

function normalizeBaseUrl(address: string): string {
  const trimmed = address.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

export class AntigravityConversationsClient {
  private readonly baseUrl: string;
  private readonly csrfToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: AntigravityLsConfig) {
    this.baseUrl = normalizeBaseUrl(config.address);
    this.csrfToken = config.csrfToken;
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Creates a client from standard Antigravity runtime environment variables, or returns null if unset. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): AntigravityConversationsClient | null {
    const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!address || !csrfToken) return null;
    return new AntigravityConversationsClient({ address, csrfToken });
  }

  private async callRpc<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}/product.v1.ConversationService/${method}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": this.csrfToken,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Antigravity ConversationService.${method} failed (${res.status}): ${detail}`,
      );
    }
    return (await res.json()) as T;
  }

  async createConversation(input: {
    readonly title?: string;
    readonly prompt?: string;
    readonly workspaceUri?: string;
    readonly tags?: readonly string[];
  }): Promise<AntigravityConversationSummary> {
    return await this.callRpc<AntigravityConversationSummary>("CreateConversation", input);
  }

  async getConversation(conversationId: string): Promise<AntigravityConversationSummary> {
    return await this.callRpc<AntigravityConversationSummary>("GetConversation", {
      conversationId,
    });
  }

  async updateConversation(input: {
    readonly conversationId: string;
    readonly title?: string;
    readonly tags?: readonly string[];
    readonly pinned?: boolean;
  }): Promise<AntigravityConversationSummary> {
    return await this.callRpc<AntigravityConversationSummary>("UpdateConversation", input);
  }

  async listConversations(): Promise<readonly AntigravityConversationSummary[]> {
    const res = await this.callRpc<{
      readonly conversations?: readonly AntigravityConversationSummary[];
    }>("ListConversations", {});
    return res.conversations ?? [];
  }
}

/**
 * Convenience helper connecting `agy acp` to a live Hyper call with zero native binaries.
 */
export async function connectAntigravityAcp(
  options: Omit<AcpRelayOptions, "command" | "agentName"> & {
    readonly agyBinary?: string;
    readonly extraArgs?: readonly string[];
  },
): Promise<number> {
  const binary = options.agyBinary ?? "agy";
  return await runAcpRelay({
    ...options,
    command: [binary, "acp", ...(options.extraArgs ?? [])],
    agentName: "antigravity",
  });
}
