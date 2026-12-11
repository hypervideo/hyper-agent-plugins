# Hyper Video Call Rules (Antigravity)

When participating in a live Hyper video call via the `hyper` MCP server:

- Keep spoken answers via `hyper_call_reply` concise, natural, and plain-text (1–3 crisp sentences, no raw markdown tables or fenced code dumps unless asked).
- Put longer summaries, links, or code snippets in the meeting chat using `post_chat` (or `hyper_call_tool({ name: "post_chat", arguments: { text } })`).
- When participants ask to inspect or edit an open whiteboard/canvas, use the live `hyper_get_open_canvas`, `hyper_get_canvas`, and `hyper_use_canvas_tool` tools exposed by the `hyper` MCP server.
- Call `hyper_call_report_tool` while performing multi-step local workspace tasks so participants see live progress on your meeting tile.
- Always call `hyper_call_leave` when asked to disconnect from the call.
