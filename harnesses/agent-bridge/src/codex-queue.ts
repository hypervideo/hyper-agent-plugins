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
import { join, resolve } from "node:path";

export interface ResolvedCodexSession {
  readonly threadId: string;
  readonly cwd?: string;
  readonly codexHome?: string;
}

export function inferCodexHome(cwdHint?: string): string {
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

export function isPluginCachePath(pathStr: string): boolean {
  const normalized = pathStr.replaceAll("\\", "/");
  return normalized.includes("/plugins/cache/");
}

function readFirstLine(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.toString("utf8", 0, bytes);
    const nl = chunk.indexOf("\n");
    return (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function findLatestCodexRollout(
  codexHome: string,
  preferredCwd?: string,
): ResolvedCodexSession | null {
  const sessionsRoot = join(codexHome, "sessions");
  const candidates: Array<{ readonly path: string; readonly mtimeMs: number }> = [];

  const collect = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        collect(full, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        try {
          candidates.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          // Ignore races.
        }
      }
    }
  };

  collect(sessionsRoot, 0);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let latestAny: ResolvedCodexSession | null = null;
  const limit = Math.min(candidates.length, 15);
  for (let i = 0; i < limit; i++) {
    const line = readFirstLine(candidates[i]!.path);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        payload?: { id?: string; session_id?: string; cwd?: string };
      };
      const id = parsed.payload?.id ?? parsed.payload?.session_id;
      const rolloutCwd = parsed.payload?.cwd;
      if (typeof id !== "string" || !id) continue;
      const found: ResolvedCodexSession = {
        threadId: id,
        ...(typeof rolloutCwd === "string" && rolloutCwd ? { cwd: rolloutCwd } : {}),
        codexHome,
      };
      if (!latestAny) latestAny = found;
      if (preferredCwd && rolloutCwd && resolve(rolloutCwd) === resolve(preferredCwd)) {
        return found;
      }
    } catch {
      // Skip unreadable rollout header.
    }
  }
  return latestAny;
}

export function resolveActiveCodexSession(
  cwd?: string,
  codexHomeHint?: string,
): ResolvedCodexSession | null {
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

export function queueIntoCodexThread(options: {
  readonly resolved: ResolvedCodexSession | null;
  readonly turnId: string;
  readonly prompt: string;
  readonly fallbackCwd?: string;
  readonly log: (line: string) => void;
}): void {
  const resolved = options.resolved ?? resolveActiveCodexSession(options.fallbackCwd);
  if (!resolved) {
    options.log(
      `No active Codex thread ID found for turn ${options.turnId}; ensure CODEX_THREAD_ID is set or Codex session rollouts exist.`,
    );
    return;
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
  const child = spawn(
    codexBin,
    ["queue", "--thread", resolved.threadId, "--message", message, "--resume"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    },
  );
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text) options.log(`[codex queue] ${text}`);
  });
  child.on("error", (err) => {
    options.log(`[codex queue] failed to spawn ${codexBin}: ${err.message}`);
  });
}
