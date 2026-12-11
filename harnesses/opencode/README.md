# Hyper Plugin for OpenCode (`@hypervideo/opencode-plugin`)

Connect your active OpenCode session directly into a live Hyper video call — no `curl | sh` or extra binary needed.

## Install

Add the plugin to your `opencode.json` (project or `~/.config/opencode/opencode.json`):

```json
{
  "plugin": ["@hypervideo/opencode-plugin"]
}
```

## Use in a Hyper call

1. In a Hyper meeting, click **More → Connect local agent** and copy the pairing code (`hyper_link_v1...`).
2. Inside OpenCode, run:
   ```
   /hyper join hyper_link_v1.<pairing-code>
   ```
3. Speak to **OpenCode** in the call. Spoken prompts drive your active OpenCode session directly, tool calls appear live on the meeting tile, saying **"stop"** aborts the running OpenCode turn, and meeting tools (`hyper_post_chat`, open-canvas tools via `hyper_call_tool`) are immediately available.
4. Leave at any time with `/hyper leave`.
