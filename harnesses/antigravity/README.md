# Hyper Plugin for Antigravity (`agy`)

Native Antigravity plugin (`plugin.json` + `mcp_config.json` + `rules/AGENTS.md` + `skills/hyper-call/SKILL.md`) connecting Antigravity sessions directly to live Hyper video calls — zero `curl | sh` or Rust binary required.

## Install

Install from `harnesses/antigravity` into your Antigravity plugins directory (`~/.gemini/antigravity/plugins/hyper` or workspace `.agents/plugins/hyper`), or add it via your Antigravity plugin config.

## Usage

### Option A: Inside any active Antigravity conversation (MCP)

1. Copy the pairing code (`hyper_link_v1...`) from Hyper's **More → Connect local agent** dialog.
2. Tell Antigravity: _"Join this Hyper call: `hyper_link_v1.<code...>`"_ — Antigravity calls `hyper_call_join`, listens for spoken requests via `hyper_call_wait_for_request`, uses `post_chat` and open-canvas tools automatically, and replies with `hyper_call_reply`.

### Option B: Dedicated headless `agy acp` session

```bash
npx -y @hypervideo/agent-bridge connect hyper_link_v1.<code...> -- agy acp
```

The plugin announces `"Antigravity"` so Hyper automatically activates the **"Antigravity"** / **"Anti Gravity"** / **"Gemini"** wake words.
