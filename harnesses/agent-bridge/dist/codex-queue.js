/**
 * OpenAI Codex CLI thread discovery and `codex queue` dispatch for the native
 * Hyper Codex plugin.
 *
 * Resolves the active Codex thread from `CODEX_THREAD_ID` or the latest
 * rollout JSONL header under `<CODEX_HOME>/sessions`, and queues
 * incoming spoken Hyper call tasks onto that thread via `codex queue`.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
const MAX_ROLLOUT_FIRST_LINE_BYTES = 1024 * 1024;
const ROLLOUT_CHUNK_BYTES = 8192;
const ROLLOUT_UUID_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
export function inferCodexHome(cwdHint) {
    if (process.env.CODEX_HOME?.trim()) {
        return process.env.CODEX_HOME.trim();
    }
    const probe = resolve(cwdHint || process.cwd());
    const marker = join("plugins", "cache");
    const idx = probe.indexOf(marker);
    if (idx > 0) {
        return probe.slice(0, idx).replace(/[/\\]+$/, "");
    }
    return join(homedir(), ".codex");
}
export function isPluginCachePath(pathStr) {
    const normalized = pathStr.replaceAll("\\", "/");
    return normalized.includes("/plugins/cache/");
}
function extractRolloutFilenameUuid(filePath) {
    const match = ROLLOUT_UUID_RE.exec(basename(filePath));
    return match?.[1] ?? null;
}
function readFirstLine(filePath) {
    let fd = null;
    try {
        fd = openSync(filePath, "r");
        const chunks = [];
        let totalBytes = 0;
        let offset = 0;
        const buf = Buffer.allocUnsafe(ROLLOUT_CHUNK_BYTES);
        while (totalBytes < MAX_ROLLOUT_FIRST_LINE_BYTES) {
            const toRead = Math.min(ROLLOUT_CHUNK_BYTES, MAX_ROLLOUT_FIRST_LINE_BYTES - totalBytes);
            const bytes = readSync(fd, buf, 0, toRead, offset);
            if (bytes <= 0)
                break;
            offset += bytes;
            const slice = Buffer.from(buf.subarray(0, bytes));
            const nl = slice.indexOf(0x0a);
            if (nl >= 0) {
                chunks.push(slice.subarray(0, nl));
                return Buffer.concat(chunks).toString("utf8").trim();
            }
            chunks.push(slice);
            totalBytes += bytes;
        }
        if (totalBytes >= MAX_ROLLOUT_FIRST_LINE_BYTES) {
            return null;
        }
        return Buffer.concat(chunks).toString("utf8").trim() || null;
    }
    catch {
        return null;
    }
    finally {
        if (fd !== null) {
            try {
                closeSync(fd);
            }
            catch {
                // Ignore close errors.
            }
        }
    }
}
function findLatestCodexRollout(codexHome, preferredCwd) {
    const sessionsRoot = join(codexHome, "sessions");
    const candidates = [];
    const collect = (dir, depth) => {
        if (depth > 4)
            return;
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                collect(full, depth + 1);
            }
            else if (entry.isFile() &&
                entry.name.startsWith("rollout-") &&
                entry.name.endsWith(".jsonl")) {
                try {
                    candidates.push({ path: full, mtimeMs: statSync(full).mtimeMs });
                }
                catch {
                    // Ignore races.
                }
            }
        }
    };
    collect(sessionsRoot, 0);
    if (candidates.length === 0)
        return null;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let latestAny = null;
    const limit = Math.min(candidates.length, 15);
    for (let i = 0; i < limit; i++) {
        const filePath = candidates[i].path;
        const line = readFirstLine(filePath);
        let found = null;
        if (line) {
            try {
                const parsed = JSON.parse(line);
                const id = parsed.payload?.id ?? parsed.payload?.session_id;
                const rolloutCwd = parsed.payload?.cwd;
                if (typeof id === "string" && id) {
                    found = {
                        threadId: id,
                        ...(typeof rolloutCwd === "string" && rolloutCwd ? { cwd: rolloutCwd } : {}),
                        codexHome,
                    };
                }
            }
            catch {
                // Fall through to filename UUID fallback.
            }
        }
        if (!found) {
            const fallbackUuid = extractRolloutFilenameUuid(filePath);
            if (fallbackUuid) {
                found = { threadId: fallbackUuid, codexHome };
            }
        }
        if (!found)
            continue;
        if (!latestAny)
            latestAny = found;
        if (preferredCwd && found.cwd && resolve(found.cwd) === resolve(preferredCwd)) {
            return found;
        }
    }
    return latestAny;
}
export function resolveActiveCodexSession(cwd, codexHomeHint) {
    const codexHome = codexHomeHint ?? inferCodexHome(cwd);
    const effectiveCwd = cwd && !isPluginCachePath(cwd) ? cwd : undefined;
    if (process.env.CODEX_THREAD_ID?.trim()) {
        return {
            threadId: process.env.CODEX_THREAD_ID.trim(),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            codexHome,
        };
    }
    return findLatestCodexRollout(codexHome, effectiveCwd);
}
export function queueIntoCodexThread(options) {
    const resolved = options.resolved ?? resolveActiveCodexSession(options.fallbackCwd);
    if (!resolved) {
        const err = new Error(`No active Codex thread ID found for turn ${options.turnId}; ensure CODEX_THREAD_ID is set or Codex session rollouts exist.`);
        options.log(err.message);
        options.onFailure?.(err);
        return Promise.reject(err);
    }
    const message = [
        `[Hyper Call Voice Request — turn_id: ${options.turnId}]`,
        options.prompt,
        "",
        `Handle this request and ALWAYS finish by calling \`hyper_call_reply\` with turn_id="${options.turnId}" and a concise plain-text spoken answer.`,
    ].join("\n");
    const codexBin = process.env.HYPER_CODEX_BIN?.trim() || "codex";
    const childEnv = {
        ...process.env,
        ...(resolved.codexHome ? { CODEX_HOME: resolved.codexHome } : {}),
    };
    return new Promise((resolvePromise, rejectPromise) => {
        let settled = false;
        const stderrLines = [];
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            options.onFailure?.(err);
            rejectPromise(err);
        };
        const child = spawn(codexBin, ["queue", "--thread", resolved.threadId, "--message", message, "--resume"], {
            stdio: ["ignore", "ignore", "pipe"],
            env: childEnv,
        });
        child.stderr?.on("data", (chunk) => {
            const text = chunk.toString("utf8").trim();
            if (!text)
                return;
            for (const line of text.split(/\r?\n/)) {
                if (!line.trim())
                    continue;
                stderrLines.push(line.trim());
                if (stderrLines.length > 20) {
                    stderrLines.shift();
                }
                options.log(`[codex queue] ${line.trim()}`);
            }
        });
        child.on("error", (err) => {
            const wrapped = new Error(`[codex queue] failed to spawn ${codexBin}: ${err.message}`);
            options.log(wrapped.message);
            fail(wrapped);
        });
        child.on("close", (code, signal) => {
            if (settled)
                return;
            if (code === 0) {
                settled = true;
                resolvePromise();
                return;
            }
            const detail = stderrLines.at(-1);
            const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
            const err = new Error(`[codex queue] ${codexBin} exited with ${status}${detail ? `: ${detail}` : ""}`);
            options.log(err.message);
            fail(err);
        });
    });
}
