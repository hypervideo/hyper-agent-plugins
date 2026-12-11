# Hyper Plugin for Hermes Agent (Nous Research)

Pure-Python zero-dependency Hermes Agent plugin (`plugin.yaml` + `__init__.py` + `bridge.py`) that registers **Hyper Video Calls** directly as a native Hermes Messaging Gateway platform and toolset — no `curl | sh`, Node runtime, or Rust binary required.

## Install

Copy or symlink `harnesses/hermes` into `~/.hermes/plugins/hyper`:

```bash
mkdir -p ~/.hermes/plugins
cp -r harnesses/hermes ~/.hermes/plugins/hyper
```

## Usage

1. In a Hyper meeting, open **More → Connect local agent** and copy the pairing code (`hyper_link_v1...`).
2. Ask Hermes to join (or invoke `hyper_call_join` / configure the `hyper` platform):
   - Tool: `hyper_call_join(link="hyper_link_v1.<pairing-code>")`
   - Hermes connects over pure-Python `asyncio` WebSockets (`Authorization: Bearer`), announces `"Hermes"` as the wake word, mirrors Hermes tool calls live to the meeting tile via `on_tool_start` / `on_tool_end`, exposes `hyper_post_chat` and `hyper_call_tool` (open-canvas tools), and cancels cleanly on spoken `"stop"`.
3. Disconnect anytime with `hyper_call_leave()`.

## Run tests

```bash
python3 -m unittest discover -s harnesses/hermes -p 'test_*.py' -v
```
