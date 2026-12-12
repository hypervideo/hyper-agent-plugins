#!/usr/bin/env node
/**
 * Optional Codex SessionStart hook helper.
 *
 * Reads hook JSON `{ session_id, cwd }` from stdin (or `CODEX_THREAD_ID`) and
 * records the active thread ID in `~/.hyper/codex-threads.json` (`0600`).
 * Note: `codex-mcp-server.mjs` also automatically discovers the active thread
 * from `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl` even without hooks.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const statePath =
  process.env.HYPER_CODEX_THREAD_FILE?.trim() ||
  join(homedir(), ".hyper", "codex-threads.json");

async function main() {
  let raw = "";
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) {
      raw += chunk.toString("utf8");
    }
  }

  let sessionId = process.env.CODEX_THREAD_ID?.trim() || "";
  let cwd = process.cwd();
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.session_id === "string" && parsed.session_id.trim()) {
        sessionId = parsed.session_id.trim();
      }
      if (typeof parsed.cwd === "string" && parsed.cwd.trim()) {
        cwd = parsed.cwd.trim();
      }
    } catch {
      // Ignore malformed stdin.
    }
  }

  if (!sessionId) return;

  let existing = { byCwd: {} };
  try {
    const prev = JSON.parse(readFileSync(statePath, "utf8"));
    if (prev && typeof prev === "object") {
      existing = {
        ...prev,
        byCwd: prev.byCwd && typeof prev.byCwd === "object" ? { ...prev.byCwd } : {},
      };
    }
  } catch {
    // First write.
  }

  existing.latest = sessionId;
  existing.latestCwd = cwd;
  existing.byCwd[cwd] = sessionId;
  existing.updatedAt = new Date().toISOString();

  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  writeFileSync(statePath, `${JSON.stringify(existing, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

main().catch(() => {
  // Never block Codex session startup.
});
