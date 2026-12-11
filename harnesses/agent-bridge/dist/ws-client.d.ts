/**
 * Zero-dependency RFC 6455 WebSocket client for Node.js (>= 22) and Bun.
 *
 * Uses `node:http` / `node:https` `Upgrade: websocket` so custom headers such as
 * `Authorization: Bearer <token>` work identically on every Node.js and Bun
 * runtime without native addons or external `ws` dependencies.
 */
import { EventEmitter } from "node:events";
export interface WsConnectOptions {
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
}
export declare class WsClient extends EventEmitter {
    private socket;
    private buffer;
    private closed;
    private fragmentedOpcode;
    private fragmentedChunks;
    private earlyTexts;
    private earlyBinaries;
    private constructor();
    static connect(url: string, options?: WsConnectOptions): Promise<WsClient>;
    get isOpen(): boolean;
    sendText(text: string): void;
    ping(payload?: Buffer): void;
    close(code?: number, reason?: string): void;
    private sendFrame;
    private onData;
    private handleFrame;
    private deliverData;
    private finishClose;
}
