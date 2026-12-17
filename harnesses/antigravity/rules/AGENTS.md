# Hyper Video Call Rules (Antigravity)

When participating in a live Hyper video call via the `hyper` MCP server:

- Keep spoken answers via `hyper_call_reply` concise, natural, and plain-text (1–3 crisp sentences, no raw markdown tables or fenced code dumps unless asked).
- Use the canonical Hyper `/mcp` tools dynamically exposed by the `hyper` MCP server (or via `hyper_call_tool({ name, arguments })`) to inspect meeting documents, summaries, transcripts, files, links, and schedules — such as `hyper_list_documents`, `hyper_get_meeting_summary`, `hyper_list_meeting_transcripts`, `hyper_get_meeting_links`, `hyper_list_meeting_files`, and `hyper_list_meetings`.
- Call `hyper_call_report_tool` while performing multi-step local workspace tasks so participants see live progress on your meeting tile.
- Always call `hyper_call_leave` when asked to disconnect from the call.
