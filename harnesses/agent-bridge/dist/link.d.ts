/**
 * Gateway link transport (`wss://.../link`) carrying typed `LinkFrame` JSON messages.
 */
import { EventEmitter } from "node:events";
import { type ApproveMode, type LinkFrame } from "./protocol.js";
export interface HyperCallLinkOptions {
    readonly url: string;
    readonly token: string;
    readonly agent: string;
    readonly approve: ApproveMode;
    readonly cwd: string;
    readonly timeoutMs?: number;
}
export declare class HyperCallLink extends EventEmitter {
    private readonly ws;
    private readonly pingTimer;
    private closed;
    private earlyFrames;
    private constructor();
    static connect(options: HyperCallLinkOptions): Promise<HyperCallLink>;
    get isOpen(): boolean;
    send(frame: LinkFrame): void;
    close(exitCode?: number | null): void;
    private cleanup;
}
