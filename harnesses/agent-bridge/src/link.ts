/**
 * Gateway link transport (`wss://.../link`) carrying typed `LinkFrame` JSON messages.
 */

import { EventEmitter } from "node:events";
import {
  type ApproveMode,
  type LinkFrame,
  makeExitFrame,
  makeHelloFrame,
  parseLinkFrame,
  serializeLinkFrame,
} from "./protocol.js";
import { WsClient } from "./ws-client.js";

const PING_INTERVAL_MS = 30_000;

export interface HyperCallLinkOptions {
  readonly url: string;
  readonly token: string;
  readonly agent: string;
  readonly approve: ApproveMode;
  readonly cwd: string;
  readonly timeoutMs?: number;
}

export class HyperCallLink extends EventEmitter {
  private readonly ws: WsClient;
  private readonly pingTimer: ReturnType<typeof setInterval>;
  private closed = false;
  private earlyFrames: LinkFrame[] = [];

  private constructor(ws: WsClient) {
    super();
    this.ws = ws;
    this.pingTimer = setInterval(() => {
      if (this.ws.isOpen) {
        this.ws.ping();
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();

    this.on("newListener", (event: string | symbol) => {
      if (event === "frame" && this.earlyFrames.length > 0) {
        queueMicrotask(() => {
          if (this.listenerCount("frame") === 0) return;
          const pending = this.earlyFrames;
          this.earlyFrames = [];
          for (const frame of pending) {
            this.emit("frame", frame);
          }
        });
      }
    });

    ws.on("text", (text: string) => {
      const frame = parseLinkFrame(text);
      if (frame !== null) {
        if (this.listenerCount("frame") === 0) {
          this.earlyFrames.push(frame);
        } else {
          this.emit("frame", frame);
        }
      }
    });

    ws.on("error", (err: Error) => {
      this.emit("error", err);
    });

    ws.on("close", (code: number, reason: string) => {
      this.cleanup();
      this.emit("close", code, reason);
    });
  }

  static async connect(options: HyperCallLinkOptions): Promise<HyperCallLink> {
    const ws = await WsClient.connect(options.url, {
      headers: {
        Authorization: `Bearer ${options.token}`,
      },
      timeoutMs: options.timeoutMs,
    });
    const link = new HyperCallLink(ws);
    link.send(makeHelloFrame(options.agent, options.approve, options.cwd));
    return link;
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.isOpen;
  }

  send(frame: LinkFrame): void {
    if (this.closed || !this.ws.isOpen) {
      return;
    }
    this.ws.sendText(serializeLinkFrame(frame));
  }

  close(exitCode: number | null = 0): void {
    if (this.closed) return;
    try {
      this.send(makeExitFrame(exitCode));
    } catch {
      // ignore errors while closing
    }
    this.cleanup();
    this.ws.close(1000, "agent disconnected");
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
  }
}
