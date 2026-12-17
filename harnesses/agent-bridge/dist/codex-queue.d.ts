/**
 * OpenAI Codex CLI thread discovery and `codex queue` dispatch for the native
 * Hyper Codex plugin.
 *
 * Resolves the active Codex thread from `CODEX_THREAD_ID` or the latest
 * rollout JSONL header under `<CODEX_HOME>/sessions`, and queues
 * incoming spoken Hyper call tasks onto that thread via `codex queue`.
 */
export interface ResolvedCodexSession {
    readonly threadId: string;
    readonly cwd?: string;
    readonly codexHome?: string;
}
export declare function inferCodexHome(cwdHint?: string): string;
export declare function isPluginCachePath(pathStr: string): boolean;
export declare function resolveActiveCodexSession(cwd?: string, codexHomeHint?: string): ResolvedCodexSession | null;
export declare function queueIntoCodexThread(options: {
    readonly resolved: ResolvedCodexSession | null;
    readonly turnId: string;
    readonly prompt: string;
    readonly fallbackCwd?: string;
    readonly log: (line: string) => void;
    readonly onFailure?: (err: Error) => void;
}): Promise<void>;
