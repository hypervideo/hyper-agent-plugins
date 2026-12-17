"""Integration tests for the Hermes Agent Hyper plugin (pure Python stdlib + hyper-headless-cli)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import __init__ as hermes_plugin  # type: ignore[import-not-found]
from bridge import (  # type: ignore[import-not-found]
    AGENT_OAUTH_SCOPES,
    HyperCallBridge,
    HyperLiteMcpClient,
    list_active_sessions,
    load_stored_auth,
    poll_device_login,
    resolve_access_token,
    save_stored_auth,
    start_device_login,
)

FAKE_HEADLESS_CLI_PY = r'''
import json, os, sys, threading

log_path = os.environ["HERMES_TEST_CMD_LOG"]
task_trigger = os.environ["HERMES_TEST_TRIGGER"]

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

emit({
    "type": "ready",
    "session_id": "sess-hermes-1",
    "meeting_code": "herm-es00-call",
    "meeting_name": "Hermes Standup",
    "participant_id": "p_agent_hermes",
    "owner_user_public_id": "usr_owner",
    "voice_enabled": True,
    "wake_word_available": False,
})

def trigger_watcher():
    import time
    for _ in range(200):
        if os.path.exists(task_trigger):
            with open(task_trigger, "r", encoding="utf-8") as fh:
                payload = json.load(fh)
            os.unlink(task_trigger)
            emit(payload)
            return
        time.sleep(0.02)

threading.Thread(target=trigger_watcher, daemon=True).start()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    cmd = json.loads(line)
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(cmd) + "\n")
    if cmd.get("type") == "leave":
        emit({"type": "ended", "reason": "leave"})
        break
'''


class _FakeHermesContext:
    def __init__(self) -> None:
        self.platforms: Dict[str, Any] = {}
        self.tools: Dict[str, Any] = {}
        self.hooks: Dict[str, Any] = {}

    def register_platform(self, name: str, adapter: Any) -> None:
        self.platforms[name] = adapter

    def register_tool(self, name: str, toolset: str, schema: Dict[str, Any], handler: Any) -> None:
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler}

    def register_hook(self, name: str, handler: Any) -> None:
        self.hooks[name] = handler


class TestHermesHyperPlugin(unittest.IsolatedAsyncioTestCase):
    async def test_register_and_full_headless_cli_plus_canonical_mcp_lifecycle(self) -> None:
        doc_queries: List[str] = []

        class _McpHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def _send(self, code: int, body: Dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Mcp-Session-Id", "mcp-py-1")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                method = body.get("method")
                rpc_id = body.get("id")
                if method == "notifications/initialized":
                    self.send_response(202)
                    self.end_headers()
                    return
                if method == "initialize":
                    self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {
                                "protocolVersion": "2025-06-18",
                                "capabilities": {"tools": {}},
                                "serverInfo": {"name": "hyper-lite-mcp", "version": "1.0.0"},
                            },
                        },
                    )
                elif method == "tools/list":
                    self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {
                                "tools": [
                                    {
                                        "name": "hyper_list_documents",
                                        "description": "List workspace documents",
                                        "inputSchema": {"type": "object"},
                                    }
                                ]
                            },
                        },
                    )
                elif method == "tools/call":
                    args = (body.get("params") or {}).get("arguments") or {}
                    doc_queries.append(str(args.get("query") or ""))
                    self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"content": [{"type": "text", "text": "ok"}]},
                        },
                    )

        srv = HTTPServer(("127.0.0.1", 0), _McpHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"

        with tempfile.TemporaryDirectory() as tmp:
            fake_cli = os.path.join(tmp, "fake_cli.py")
            cmd_log = os.path.join(tmp, "cmds.jsonl")
            trigger = os.path.join(tmp, "trigger.json")
            with open(fake_cli, "w", encoding="utf-8") as fh:
                fh.write(FAKE_HEADLESS_CLI_PY)

            os.environ["HERMES_TEST_CMD_LOG"] = cmd_log
            os.environ["HERMES_TEST_TRIGGER"] = trigger
            os.environ["HYPER_API_URL"] = base
            os.environ["HYPER_ACCESS_TOKEN"] = "py-test-token"

            ctx = _FakeHermesContext()
            adapter = hermes_plugin.register(ctx)
            adapter._cli_command = [sys.executable, fake_cli]  # type: ignore[attr-defined]
            self.assertIn("hyper", ctx.platforms)
            self.assertIn("hyper_call_join", ctx.tools)
            self.assertIn("hyper_call_say", ctx.tools)
            self.assertIn("hyper_call_tool", ctx.tools)
            self.assertNotIn("hyper_post_chat", ctx.tools)

            async def handle_message(ev: Dict[str, Any]) -> str:
                await ctx.hooks["on_tool_start"]("c1", "terminal")
                await ctx.hooks["on_tool_end"]("c1", "terminal", failed=False)
                return f"Hermes handled: {ev['text']}"

            adapter.set_message_handler(handle_message)

            try:
                join_out = json.loads(await ctx.tools["hyper_call_join"]["handler"]({}))
                self.assertTrue(join_out["connected"])
                self.assertEqual(join_out["meeting_name"], "Hermes Standup")
                self.assertFalse(join_out["wake_word_available"])
                self.assertEqual(join_out["meeting_tools"], ["hyper_list_documents"])

                await ctx.tools["hyper_call_tool"]["handler"](
                    {"name": "hyper_list_documents", "arguments": {"query": "standup"}}
                )
                self.assertEqual(doc_queries, ["standup"])

                with open(trigger, "w", encoding="utf-8") as fh:
                    json.dump(
                        {
                            "type": "task_received",
                            "task_id": "task-py-1",
                            "speaker_id": "p_1",
                            "speaker": "Robin",
                            "request": "Check status",
                            "recent_transcript": "",
                        },
                        fh,
                    )

                cmds: List[Dict[str, Any]] = []
                for _ in range(100):
                    if os.path.exists(cmd_log):
                        with open(cmd_log, "r", encoding="utf-8") as fh:
                            cmds = [json.loads(line) for line in fh if line.strip()]
                        if any(c.get("type") == "task_reply" for c in cmds):
                            break
                    await asyncio.sleep(0.03)

                self.assertTrue(any(c.get("type") == "task_progress" for c in cmds))
                reply = next(c for c in cmds if c.get("type") == "task_reply")
                self.assertEqual(reply["task_id"], "task-py-1")
                self.assertEqual(reply["spoken_summary"], "Hermes handled: Check status")

                await ctx.hooks["on_shutdown"]()
            finally:
                srv.shutdown()
                srv.server_close()
                for k in ("HERMES_TEST_CMD_LOG", "HERMES_TEST_TRIGGER", "HYPER_API_URL", "HYPER_ACCESS_TOKEN"):
                    os.environ.pop(k, None)

    async def test_device_login_and_list_active_sessions(self) -> None:
        self.assertEqual(
            AGENT_OAUTH_SCOPES,
            "calendars:read content:read content:write meetings:read meetings:write workspace-members:read workspaces:read",
        )
        state = {"token_polls": 0}

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def _send(self, code: int, body: Dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                base = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                if self.path == "/.well-known/oauth-protected-resource/mcp":
                    self._send(200, {"authorization_servers": [base], "resource": f"{base}/mcp"})
                elif self.path == "/v1/agent/sessions/active":
                    self._send(
                        200,
                        {
                            "sessions": [
                                {
                                    "sessionId": "sess-py-1",
                                    "meetingName": "Standup",
                                    "meetingCode": "aaaa-bbbb-cccc",
                                }
                            ]
                        },
                    )
                else:
                    self._send(404, {})

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length)
                base = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                if self.path == "/v1/auth/mcp/register":
                    self._send(201, {"client_id": "hyper_oauth_py"})
                elif self.path == "/v1/auth/mcp/device/code":
                    self._send(
                        200,
                        {
                            "device_code": "py_dev",
                            "user_code": "HERM-1234",
                            "verification_uri": f"{base}/oauth/mcp/device",
                            "verification_uri_complete": f"{base}/oauth/mcp/device?user_code=HERM-1234",
                            "interval": 1,
                            "expires_in": 300,
                        },
                    )
                elif self.path == "/v1/auth/mcp/token":
                    state["token_polls"] += 1
                    if state["token_polls"] == 1:
                        self._send(400, {"error": "authorization_pending"})
                    else:
                        self._send(200, {"access_token": "py_access_tok", "expires_in": 3600})
                else:
                    self._send(404, {})

        srv = HTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"
        try:
            with tempfile.TemporaryDirectory() as tmp:
                auth_path = os.path.join(tmp, "auth.json")
                start = await start_device_login(api_url=base, auth_path=auth_path)
                self.assertEqual(start["userCode"], "HERM-1234")
                stored = await poll_device_login(start, auth_path=auth_path)
                self.assertEqual(stored["accessToken"], "py_access_tok")
                self.assertEqual((load_stored_auth(auth_path) or {}).get("accessToken"), "py_access_tok")

                sessions = await list_active_sessions(auth_path=auth_path)
                self.assertEqual(len(sessions), 1)
                self.assertEqual(sessions[0]["meetingName"], "Standup")
        finally:
            srv.shutdown()
            srv.server_close()

    async def test_cross_origin_token_rejection_and_atomic_0600_auth(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            auth_path = os.path.join(tmp, "auth.json")
            save_stored_auth(
                {
                    "apiUrl": "https://api.prod.hyper.video",
                    "authUrl": "https://auth.prod.hyper.video",
                    "clientId": "cid_1",
                    "accessToken": "prod_secret_token",
                    "expiresAtMs": int((time.time() + 3600) * 1000),
                },
                auth_path=auth_path,
            )
            self.assertEqual(os.stat(auth_path).st_mode & 0o777, 0o600)

            os.environ.pop("HYPER_ACCESS_TOKEN", None)
            os.environ["HYPER_API_URL"] = "   "
            try:
                origin, tok = resolve_access_token(api_url="  ", auth_path=auth_path) or ("", "")
                self.assertEqual(origin, "https://api.prod.hyper.video")
                self.assertEqual(tok, "prod_secret_token")

                with self.assertRaises(ValueError):
                    resolve_access_token(api_url="https://evil.example.com", auth_path=auth_path)

                with self.assertRaises(ValueError):
                    resolve_access_token(api_url="http://evil.example.com", auth_path=auth_path)
            finally:
                os.environ.pop("HYPER_API_URL", None)

    async def test_mcp_client_coalescing_crlf_sse_protocol_header_and_404_retry(self) -> None:
        state: Dict[str, Any] = {
            "init_calls": 0,
            "session_seq": 0,
            "expired_once": False,
            "protocol_headers": [],
        }

        class _SseHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                method = body.get("method")
                rpc_id = body.get("id")

                if method == "initialize":
                    state["init_calls"] += 1
                    state["session_seq"] += 1
                    sid = f"py-sess-{state['session_seq']}"
                    payload = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}},
                        }
                    )
                    # Emit CRLF SSE with an unrelated notification event first to verify id matching.
                    sse = (
                        'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\r\n\r\n'
                        f"event: message\r\ndata: {payload}\r\n\r\n"
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Mcp-Session-Id", sid)
                    self.send_header("Content-Length", str(len(sse)))
                    self.end_headers()
                    self.wfile.write(sse)
                    return

                state["protocol_headers"].append(self.headers.get("MCP-Protocol-Version"))

                if method == "notifications/initialized":
                    self.send_response(202)
                    self.end_headers()
                    return

                if method == "tools/list":
                    # Return JSON-RPC batch array response.
                    raw = json.dumps(
                        [
                            {"jsonrpc": "2.0", "id": 99999, "result": {"tools": []}},
                            {
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "result": {"tools": [{"name": "hyper_list_documents"}]},
                            },
                        ]
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if method == "tools/call":
                    sid = self.headers.get("Mcp-Session-Id")
                    if not state["expired_once"] and sid == "py-sess-1":
                        state["expired_once"] = True
                        self.send_response(404)
                        self.end_headers()
                        return
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"content": [{"type": "text", "text": f"ok:{sid}"}]},
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

        srv = HTTPServer(("127.0.0.1", 0), _SseHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            client = HyperLiteMcpClient(f"http://127.0.0.1:{srv.server_port}/mcp", "tok_py")
            t1, t2 = await asyncio.gather(
                client.list_tools(refresh=True),
                client.list_tools(refresh=True),
            )
            self.assertEqual(state["init_calls"], 1)
            self.assertEqual(t1[0]["name"], "hyper_list_documents")
            self.assertEqual(t2[0]["name"], "hyper_list_documents")
            self.assertTrue(all(v == "2025-06-18" for v in state["protocol_headers"]))

            res = await client.call_tool("hyper_list_documents", {})
            self.assertEqual(state["init_calls"], 2)
            self.assertEqual(res["content"][0]["text"], "ok:py-sess-2")
        finally:
            srv.shutdown()
            srv.server_close()

    async def test_stderr_over_64kb_does_not_deadlock_and_startup_crash_raises_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            # 1) Child writes > 128 KiB to stderr before ready -> must drain without deadlock.
            noisy_cli = os.path.join(tmp, "noisy_cli.py")
            with open(noisy_cli, "w", encoding="utf-8") as fh:
                fh.write(
                    "import json, sys\n"
                    "for i in range(2000):\n"
                    "    sys.stderr.write(f'log-line-{i}: ' + ('x' * 80) + '\\n')\n"
                    "sys.stderr.flush()\n"
                    "sys.stdout.write(json.dumps({'type':'ready','session_id':'s-noisy','meeting_code':'code','meeting_name':'Noisy','participant_id':'p1','owner_user_public_id':'u1','voice_enabled':False,'wake_word_available':True}) + '\\n')\n"
                    "sys.stdout.flush()\n"
                    "for line in sys.stdin:\n"
                    "    if json.loads(line).get('type') == 'leave':\n"
                    "        break\n"
                )

            async def _noop(_turn: Any) -> Optional[str]:
                return "ok"

            bridge = await HyperCallBridge.connect(
                _noop,
                cli_command=[sys.executable, noisy_cli],
                auth_path=os.path.join(tmp, "missing-auth.json"),
                ready_timeout=5.0,
            )
            self.assertEqual(bridge.session_id, "s-noisy")
            self.assertIn("log-line-1999", bridge.last_stderr)
            await bridge.disconnect()

            # 2) Child crashes immediately on startup -> connect() MUST raise RuntimeError with stderr tail.
            crash_cli = os.path.join(tmp, "crash_cli.py")
            with open(crash_cli, "w", encoding="utf-8") as fh:
                fh.write(
                    "import sys\n"
                    "sys.stderr.write('fatal: token revoked on startup\\n')\n"
                    "sys.stderr.flush()\n"
                    "sys.exit(2)\n"
                )

            with self.assertRaises(RuntimeError) as ctx_err:
                await HyperCallBridge.connect(
                    _noop,
                    cli_command=[sys.executable, crash_cli],
                    auth_path=os.path.join(tmp, "missing-auth.json"),
                    ready_timeout=5.0,
                )
            self.assertIn("token revoked on startup", str(ctx_err.exception))

            # 3) Empty non-cancelled on_prompt return sends task_failed instead of wedging tile.
            fake_cli = os.path.join(tmp, "empty_cli.py")
            cmd_log = os.path.join(tmp, "empty_cmds.jsonl")
            trigger = os.path.join(tmp, "empty_trigger.json")
            with open(fake_cli, "w", encoding="utf-8") as fh:
                fh.write(FAKE_HEADLESS_CLI_PY)
            os.environ["HERMES_TEST_CMD_LOG"] = cmd_log
            os.environ["HERMES_TEST_TRIGGER"] = trigger
            try:
                async def _empty_prompt(_turn: Any) -> Optional[str]:
                    return "   "

                empty_bridge = await HyperCallBridge.connect(
                    _empty_prompt,
                    cli_command=[sys.executable, fake_cli],
                    auth_path=os.path.join(tmp, "missing-auth.json"),
                    ready_timeout=5.0,
                )
                with open(trigger, "w", encoding="utf-8") as fh:
                    json.dump(
                        {
                            "type": "task_received",
                            "task_id": "task-py-empty",
                            "speaker_id": "p_1",
                            "speaker": "Robin",
                            "request": "Do nothing",
                            "recent_transcript": "",
                        },
                        fh,
                    )
                cmds: List[Dict[str, Any]] = []
                for _ in range(100):
                    if os.path.exists(cmd_log):
                        with open(cmd_log, "r", encoding="utf-8") as fh:
                            cmds = [json.loads(line) for line in fh if line.strip()]
                        if any(c.get("type") == "task_failed" for c in cmds):
                            break
                    await asyncio.sleep(0.03)
                failed = next((c for c in cmds if c.get("type") == "task_failed"), None)
                self.assertIsNotNone(failed)
                self.assertEqual(failed["task_id"], "task-py-empty")  # type: ignore[index]
                await empty_bridge.disconnect()
            finally:
                os.environ.pop("HERMES_TEST_CMD_LOG", None)
                os.environ.pop("HERMES_TEST_TRIGGER", None)

    async def test_oversized_stdout_and_stderr_lines_skipped_without_corrupting_next_event(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cli_path = os.path.join(tmp, "oversized_cli.py")
            cmd_log = os.path.join(tmp, "cmds.jsonl")
            with open(cli_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "import json, os, sys\n"
                    "log_path = os.environ['HERMES_OVERSIZED_LOG']\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'ready', 'session_id': 's-over', 'meeting_code': 'ov-code',\n"
                    "  'meeting_name': 'Oversized', 'participant_id': 'p1',\n"
                    "  'owner_user_public_id': 'u1', 'voice_enabled': False, 'wake_word_available': True\n"
                    "}) + '\\n')\n"
                    "sys.stdout.flush()\n"
                    "# Emit an oversized stderr line followed immediately by a valid stderr line.\n"
                    "sys.stderr.write(('E' * 25000) + '\\n')\n"
                    "sys.stderr.write('after-oversized-stderr\\n')\n"
                    "sys.stderr.flush()\n"
                    "# Emit an oversized stdout line (> 10x limit) followed immediately by a valid task_received.\n"
                    "sys.stdout.write(json.dumps({'type': 'noise', 'blob': 'A' * 25000}) + '\\n')\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'task_received', 'task_id': 'task-after-huge', 'speaker_id': 'p1',\n"
                    "  'speaker': 'Robin', 'request': 'Still intact?', 'recent_transcript': ''\n"
                    "}) + '\\n')\n"
                    "sys.stdout.flush()\n"
                    "for line in sys.stdin:\n"
                    "  line = line.strip()\n"
                    "  if not line:\n"
                    "    continue\n"
                    "  cmd = json.loads(line)\n"
                    "  with open(log_path, 'a', encoding='utf-8') as out:\n"
                    "    out.write(json.dumps(cmd) + '\\n')\n"
                    "  if cmd.get('type') == 'leave':\n"
                    "    break\n"
                )

            os.environ["HERMES_OVERSIZED_LOG"] = cmd_log
            received: List[str] = []

            async def _on_prompt(turn: Any) -> str:
                received.append(f"{turn.task_id}:{turn.prompt}")
                return "intact-reply"

            try:
                bridge = await HyperCallBridge.connect(
                    _on_prompt,
                    cli_command=[sys.executable, cli_path],
                    auth_path=os.path.join(tmp, "missing-auth.json"),
                    ready_timeout=5.0,
                    stream_limit=1024,
                )
                cmds: List[Dict[str, Any]] = []
                for _ in range(100):
                    if os.path.exists(cmd_log):
                        with open(cmd_log, "r", encoding="utf-8") as fh:
                            cmds = [json.loads(line) for line in fh if line.strip()]
                        if any(c.get("type") == "task_reply" for c in cmds):
                            break
                    await asyncio.sleep(0.03)

                self.assertEqual(received, ["task-after-huge:Still intact?"])
                reply = next((c for c in cmds if c.get("type") == "task_reply"), None)
                self.assertIsNotNone(reply)
                self.assertEqual(reply["spoken_summary"], "intact-reply")  # type: ignore[index]
                self.assertIn("after-oversized-stderr", bridge.last_stderr)
                await bridge.disconnect()
            finally:
                os.environ.pop("HERMES_OVERSIZED_LOG", None)

    async def test_cached_invalid_client_reregister_empty_fields_and_safe_dir_chmod(self) -> None:
        state: Dict[str, Any] = {
            "register_calls": 0,
            "seen_client_ids": [],
            "device_empty": False,
            "token_empty": False,
        }

        class _AuthHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def _send(self, code: int, body: Dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                base = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                if self.path == "/.well-known/oauth-protected-resource/mcp":
                    self._send(200, {"authorization_servers": [base], "resource": f"{base}/mcp"})
                else:
                    self._send(404, {})

            def do_POST(self) -> None:
                import urllib.parse

                length = int(self.headers.get("Content-Length") or "0")
                raw_body = self.rfile.read(length).decode("utf-8")
                base = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                if self.path == "/v1/auth/mcp/register":
                    state["register_calls"] += 1
                    self._send(201, {"client_id": f"py_fresh_{state['register_calls']}"})
                elif self.path == "/v1/auth/mcp/device/code":
                    form = urllib.parse.parse_qs(raw_body)
                    cid = (form.get("client_id") or [""])[0]
                    state["seen_client_ids"].append(cid)
                    if cid == "stale_py_client":
                        self._send(400, {"error": "invalid_client", "error_description": "Unknown client"})
                        return
                    if state["device_empty"]:
                        self._send(200, {"device_code": "", "user_code": "  ", "verification_uri": ""})
                        return
                    self._send(
                        200,
                        {
                            "device_code": "py_dev_retry",
                            "user_code": "PYRT-1234",
                            "verification_uri": f"{base}/oauth/mcp/device",
                            "interval": 1,
                            "expires_in": 60,
                        },
                    )
                elif self.path == "/v1/auth/mcp/token":
                    if state["token_empty"]:
                        self._send(200, {"access_token": "   ", "expires_in": 3600})
                    else:
                        self._send(200, {"access_token": "py_valid_tok", "expires_in": 3600})
                else:
                    self._send(404, {})

        srv = HTTPServer(("127.0.0.1", 0), _AuthHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"
        try:
            with tempfile.TemporaryDirectory() as shared_dir:
                os.chmod(shared_dir, 0o755)
                shared_auth = os.path.join(shared_dir, "auth.json")
                hyper_auth = os.path.join(shared_dir, ".hyper", "auth.json")

                save_stored_auth(
                    {
                        "apiUrl": base,
                        "authUrl": base,
                        "clientId": "stale_py_client",
                        "accessToken": "old_tok",
                        "expiresAtMs": int((time.time() - 10) * 1000),
                    },
                    auth_path=shared_auth,
                )
                # Shared existing temp dir must NOT be chmod'd to 0700!
                self.assertEqual(os.stat(shared_dir).st_mode & 0o777, 0o755)
                self.assertEqual(os.stat(shared_auth).st_mode & 0o777, 0o600)

                # Hyper-owned `.hyper` dir IS tightened to 0700 while shared_dir stays 0755.
                save_stored_auth(
                    {
                        "apiUrl": base,
                        "authUrl": base,
                        "clientId": "stale_py_client",
                        "accessToken": "old_tok",
                        "expiresAtMs": int((time.time() - 10) * 1000),
                    },
                    auth_path=hyper_auth,
                )
                self.assertEqual(os.stat(os.path.join(shared_dir, ".hyper")).st_mode & 0o777, 0o700)
                self.assertEqual(os.stat(shared_dir).st_mode & 0o777, 0o755)

                # Reused cached client fails with invalid_client -> re-registers once and succeeds.
                start = await start_device_login(api_url=base, auth_path=shared_auth)
                self.assertEqual(state["register_calls"], 1)
                self.assertEqual(state["seen_client_ids"], ["stale_py_client", "py_fresh_1"])
                self.assertEqual(start["clientId"], "py_fresh_1")

                # Empty access_token on 200 OK rejected.
                state["token_empty"] = True
                with self.assertRaises(RuntimeError):
                    await poll_device_login(start, auth_path=shared_auth)

                # Incomplete device_code response rejected.
                state["device_empty"] = True
                with self.assertRaises(RuntimeError):
                    await start_device_login(api_url=base, auth_path=shared_auth)
        finally:
            srv.shutdown()
            srv.server_close()

    async def test_stateless_mcp_concurrent_404_retry_and_close_during_initialize(self) -> None:
        state: Dict[str, Any] = {
            "init_calls": 0,
            "budget_404": 2,
            "hold_init": False,
        }
        init_started = threading.Event()
        release_init = threading.Event()

        class _StatelessHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                method = body.get("method")
                rpc_id = body.get("id")

                if method == "initialize":
                    state["init_calls"] += 1
                    if state["hold_init"]:
                        state["hold_init"] = False
                        init_started.set()
                        release_init.wait(timeout=5.0)
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}},
                        }
                    ).encode("utf-8")
                    # Stateless: NO Mcp-Session-Id header!
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if method == "notifications/initialized":
                    self.send_response(202)
                    self.end_headers()
                    return

                if method == "tools/list":
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"tools": [{"name": "hyper_list_documents"}]},
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if method == "tools/call":
                    if state["budget_404"] > 0:
                        state["budget_404"] -= 1
                        self.send_response(404)
                        self.end_headers()
                        return
                    name = (body.get("params") or {}).get("name") or ""
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"content": [{"type": "text", "text": f"ok:{name}"}]},
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

        from http.server import ThreadingHTTPServer

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _StatelessHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            client = HyperLiteMcpClient(f"http://127.0.0.1:{srv.server_port}/mcp", "tok_py")
            await client.list_tools(refresh=True)
            self.assertEqual(state["init_calls"], 1)

            r1, r2 = await asyncio.gather(
                client.call_tool("tool_a", {}),
                client.call_tool("tool_b", {}),
            )
            self.assertEqual(state["init_calls"], 2)
            self.assertEqual(r1["content"][0]["text"], "ok:tool_a")
            self.assertEqual(r2["content"][0]["text"], "ok:tool_b")

            # close() during in-flight initialize() must reject instead of resurrecting state.
            client.close()
            state["hold_init"] = True
            init_task = asyncio.create_task(client.list_tools(refresh=True))
            await asyncio.to_thread(init_started.wait, 2.0)
            client.close()
            release_init.set()
            with self.assertRaises(RuntimeError):
                await init_task

            tools = await client.list_tools(refresh=True)
            self.assertEqual(tools[0]["name"], "hyper_list_documents")
            self.assertEqual(state["init_calls"], 4)
        finally:
            release_init.set()
            srv.shutdown()
            srv.server_close()

    async def test_buffered_task_during_mcp_discovery_and_cancelled_error_cleanup(self) -> None:
        from http.server import ThreadingHTTPServer

        mcp_delay = {"seconds": 0.15}

        class _SlowMcpHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                method = body.get("method")
                rpc_id = body.get("id")
                if method == "notifications/initialized":
                    self.send_response(202)
                    self.end_headers()
                    return
                if method == "tools/list":
                    time.sleep(mcp_delay["seconds"])
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"tools": [{"name": "hyper_list_documents"}]},
                        }
                    ).encode("utf-8")
                else:
                    raw = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}},
                        }
                    ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowMcpHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{srv.server_port}"

        with tempfile.TemporaryDirectory() as tmp:
            early_cli = os.path.join(tmp, "early_task_cli.py")
            cmd_log = os.path.join(tmp, "cmds.jsonl")
            pid_file = os.path.join(tmp, "cli.pid")
            with open(early_cli, "w", encoding="utf-8") as fh:
                fh.write(
                    "import json, os, sys\n"
                    "with open(os.environ['HERMES_EARLY_PID'], 'w', encoding='utf-8') as pf:\n"
                    "  pf.write(str(os.getpid()))\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'ready', 'session_id': 's-buf', 'meeting_code': 'buf-code',\n"
                    "  'meeting_name': 'Buffered', 'participant_id': 'p1',\n"
                    "  'owner_user_public_id': 'u1', 'voice_enabled': False, 'wake_word_available': True\n"
                    "}) + '\\n')\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'task_received', 'task_id': 'task-early-1', 'speaker_id': 'p1',\n"
                    "  'speaker': 'Robin', 'request': 'Early task', 'recent_transcript': ''\n"
                    "}) + '\\n')\n"
                    "sys.stdout.flush()\n"
                    "for line in sys.stdin:\n"
                    "  line = line.strip()\n"
                    "  if not line:\n"
                    "    continue\n"
                    "  cmd = json.loads(line)\n"
                    "  with open(os.environ['HERMES_EARLY_LOG'], 'a', encoding='utf-8') as lf:\n"
                    "    lf.write(json.dumps(cmd) + '\\n')\n"
                    "  if cmd.get('type') == 'leave':\n"
                    "    break\n"
                )

            os.environ["HERMES_EARLY_LOG"] = cmd_log
            os.environ["HERMES_EARLY_PID"] = pid_file
            try:
                # 1) HyperPlatformAdapter buffers early task until MCP discovery completes AND self._bridge is set.
                saw_bridge_attached: List[bool] = []
                adapter = hermes_plugin.HyperPlatformAdapter(cli_command=[sys.executable, early_cli])

                async def _handle(ev: Dict[str, Any]) -> str:
                    saw_bridge_attached.append(adapter._bridge is not None)
                    return f"handled:{ev['task_id']}"

                adapter.set_message_handler(_handle)
                await adapter.connect(
                    api_url=base,
                    access_token="tok_buf",
                    auth_path=os.path.join(tmp, "missing-auth.json"),
                )
                cmds: List[Dict[str, Any]] = []
                for _ in range(100):
                    if os.path.exists(cmd_log):
                        with open(cmd_log, "r", encoding="utf-8") as fh:
                            cmds = [json.loads(line) for line in fh if line.strip()]
                        if any(c.get("type") == "task_reply" for c in cmds):
                            break
                    await asyncio.sleep(0.03)
                self.assertEqual(saw_bridge_attached, [True])
                self.assertTrue(any(c.get("type") == "task_reply" for c in cmds))
                await adapter.shutdown()

                # 2) Cancelling HyperCallBridge.connect() during mcp.list_tools() cleans up subprocess & never runs on_prompt.
                mcp_delay["seconds"] = 1.0
                prompt_calls = 0

                async def _should_not_run(_turn: Any) -> str:
                    nonlocal prompt_calls
                    prompt_calls += 1
                    return "nope"

                connect_task = asyncio.create_task(
                    HyperCallBridge.connect(
                        _should_not_run,
                        cli_command=[sys.executable, early_cli],
                        api_url=base,
                        access_token="tok_cancel",
                        auth_path=os.path.join(tmp, "missing-auth.json"),
                    )
                )
                await asyncio.sleep(0.1)
                connect_task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await connect_task
                self.assertEqual(prompt_calls, 0)

                # Verify the cancelled child subprocess was actually terminated and reaped.
                if os.path.exists(pid_file):
                    with open(pid_file, "r", encoding="utf-8") as pf:
                        cancelled_pid = int(pf.read().strip())
                    with self.assertRaises(ProcessLookupError):
                        os.kill(cancelled_pid, 0)

                # 3) Shutdown while adapter.login() is awaiting start_device_login must bail out
                #    without spawning an orphaned background poller task.
                login_gate_started = threading.Event()
                login_gate_release = threading.Event()
                token_polls = {"count": 0}

                class _SlowLoginHandler(BaseHTTPRequestHandler):
                    def log_message(self, _fmt: str, *_args: Any) -> None:
                        return

                    def _send(self, code: int, payload: Dict[str, Any]) -> None:
                        raw = json.dumps(payload).encode("utf-8")
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)

                    def do_POST(self) -> None:
                        length = int(self.headers.get("Content-Length") or "0")
                        _ = self.rfile.read(length)
                        base_url = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                        if self.path == "/v1/auth/mcp/register":
                            self._send(201, {"client_id": "py_guard_cid"})
                        elif self.path == "/v1/auth/mcp/device/code":
                            login_gate_started.set()
                            login_gate_release.wait(timeout=5.0)
                            self._send(
                                200,
                                {
                                    "device_code": "py_guard_dev",
                                    "user_code": "PYGD-1111",
                                    "verification_uri": f"{base_url}/oauth/mcp/device",
                                    "interval": 1,
                                    "expires_in": 60,
                                },
                            )
                        elif self.path == "/v1/auth/mcp/token":
                            token_polls["count"] += 1
                            self._send(400, {"error": "authorization_pending"})
                        else:
                            self._send(404, {})

                login_srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowLoginHandler)
                login_thread = threading.Thread(target=login_srv.serve_forever, daemon=True)
                login_thread.start()
                login_base = f"http://127.0.0.1:{login_srv.server_port}"
                try:
                    login_adapter = hermes_plugin.HyperPlatformAdapter()
                    login_task = asyncio.create_task(
                        login_adapter.login(
                            api_url=login_base,
                            auth_url=login_base,
                            auth_path=os.path.join(tmp, "login-guard-auth.json"),
                        )
                    )
                    await asyncio.to_thread(login_gate_started.wait, 2.0)
                    await login_adapter.shutdown()
                    login_gate_release.set()
                    with self.assertRaises(RuntimeError):
                        await login_task
                    self.assertIsNone(login_adapter._login_task)
                    self.assertEqual(token_polls["count"], 0)
                finally:
                    login_gate_release.set()
                    login_srv.shutdown()
                    login_srv.server_close()
            finally:
                srv.shutdown()
                srv.server_close()
                os.environ.pop("HERMES_EARLY_LOG", None)
                os.environ.pop("HERMES_EARLY_PID", None)

    async def test_disconnect_from_inside_active_voice_turn_without_self_cancellation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cli_path = os.path.join(tmp, "self_leave_cli.py")
            cmd_log = os.path.join(tmp, "cmds.jsonl")
            pid_file = os.path.join(tmp, "cli.pid")
            with open(cli_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "import json, os, sys\n"
                    "pid_path = os.environ['HERMES_SELF_LEAVE_PID']\n"
                    "tmp_pid = pid_path + '.tmp'\n"
                    "with open(tmp_pid, 'w', encoding='utf-8') as pf:\n"
                    "  pf.write(str(os.getpid()))\n"
                    "os.replace(tmp_pid, pid_path)\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'ready', 'session_id': 's-self', 'meeting_code': 'self-leave',\n"
                    "  'meeting_name': 'Self Leave', 'participant_id': 'p1',\n"
                    "  'owner_user_public_id': 'u1', 'voice_enabled': True, 'wake_word_available': False\n"
                    "}) + '\\n')\n"
                    "sys.stdout.write(json.dumps({\n"
                    "  'type': 'task_received', 'task_id': 'task-self-leave', 'speaker_id': 'p1',\n"
                    "  'speaker': 'Robin', 'request': 'Leave the call now', 'recent_transcript': ''\n"
                    "}) + '\\n')\n"
                    "sys.stdout.flush()\n"
                    "for line in sys.stdin:\n"
                    "  line = line.strip()\n"
                    "  if not line:\n"
                    "    continue\n"
                    "  cmd = json.loads(line)\n"
                    "  with open(os.environ['HERMES_SELF_LEAVE_LOG'], 'a', encoding='utf-8') as lf:\n"
                    "    lf.write(json.dumps(cmd) + '\\n')\n"
                    "  if cmd.get('type') == 'leave':\n"
                    "    sys.stdout.write(json.dumps({'type': 'ended', 'reason': 'leave'}) + '\\n')\n"
                    "    sys.stdout.flush()\n"
                    "    break\n"
                )

            os.environ["HERMES_SELF_LEAVE_LOG"] = cmd_log
            os.environ["HERMES_SELF_LEAVE_PID"] = pid_file
            try:
                ctx = _FakeHermesContext()
                adapter = hermes_plugin.register(ctx)
                adapter._cli_command = [sys.executable, cli_path]  # type: ignore[attr-defined]

                turn_done = asyncio.Event()
                outcome: Dict[str, Any] = {
                    "cancelled": False,
                    "finished_without_cancel": False,
                    "leave_result": None,
                    "cancel_event_set": False,
                }

                async def handle_message(ev: Dict[str, Any]) -> str:
                    try:
                        res = json.loads(await ctx.tools["hyper_call_leave"]["handler"]({}))
                        outcome["leave_result"] = res
                        outcome["cancel_event_set"] = ev["cancel_event"].is_set()
                        outcome["finished_without_cancel"] = True
                        return "Left the call."
                    except asyncio.CancelledError:
                        outcome["cancelled"] = True
                        raise
                    finally:
                        turn_done.set()

                adapter.set_message_handler(handle_message)
                await adapter.connect(
                    auth_path=os.path.join(tmp, "missing-auth.json"),
                    wait_ready_timeout=5.0,
                )
                await asyncio.wait_for(turn_done.wait(), timeout=5.0)
                await asyncio.sleep(0.05)

                self.assertFalse(outcome["cancelled"])
                self.assertTrue(outcome["finished_without_cancel"])
                self.assertEqual(outcome["leave_result"], {"disconnected": True})
                self.assertTrue(outcome["cancel_event_set"])
                self.assertFalse(adapter.is_connected)

                with open(pid_file, "r", encoding="utf-8") as pf:
                    cli_pid = int(pf.read().strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(cli_pid, 0)

                with open(cmd_log, "r", encoding="utf-8") as lf:
                    cmds = [json.loads(line) for line in lf if line.strip()]
                self.assertTrue(any(c.get("type") == "leave" for c in cmds))
                self.assertFalse(any(c.get("type") in ("task_reply", "task_failed") for c in cmds))
            finally:
                os.environ.pop("HERMES_SELF_LEAVE_LOG", None)
                os.environ.pop("HERMES_SELF_LEAVE_PID", None)

    async def test_connect_shutdown_guards_inflight_cancellation_and_login_wait_timeout(self) -> None:
        from http.server import ThreadingHTTPServer

        with tempfile.TemporaryDirectory() as tmp:
            # 1) connect() after shutdown() raises RuntimeError without spawning subprocess.
            spawned_marker = os.path.join(tmp, "spawned.txt")
            marker_cli = os.path.join(tmp, "marker_cli.py")
            with open(marker_cli, "w", encoding="utf-8") as fh:
                fh.write(
                    "import os\n"
                    f"with open({spawned_marker!r}, 'w', encoding='utf-8') as f:\n"
                    "  f.write('spawned')\n"
                )
            closed_adapter = hermes_plugin.HyperPlatformAdapter(cli_command=[sys.executable, marker_cli])
            await closed_adapter.shutdown()
            with self.assertRaisesRegex(RuntimeError, "shut down"):
                await closed_adapter.connect(auth_path=os.path.join(tmp, "missing-auth.json"))
            self.assertFalse(os.path.exists(spawned_marker))

            # 2) disconnect() and shutdown() cancel an in-flight connect() promptly and reap subprocess.
            hang_cli = os.path.join(tmp, "hang_cli.py")
            with open(hang_cli, "w", encoding="utf-8") as fh:
                fh.write(
                    "import os, sys\n"
                    "pid_path = os.environ['HERMES_HANG_PID']\n"
                    "tmp_pid = pid_path + '.tmp'\n"
                    "with open(tmp_pid, 'w', encoding='utf-8') as pf:\n"
                    "  pf.write(str(os.getpid()))\n"
                    "os.replace(tmp_pid, pid_path)\n"
                    "for _line in sys.stdin:\n"
                    "  pass\n"
                )

            pid_file_1 = os.path.join(tmp, "hang1.pid")
            os.environ["HERMES_HANG_PID"] = pid_file_1
            try:
                disc_adapter = hermes_plugin.HyperPlatformAdapter(cli_command=[sys.executable, hang_cli])
                connect_task_1 = asyncio.create_task(
                    disc_adapter.connect(
                        auth_path=os.path.join(tmp, "missing-auth.json"),
                        wait_ready_timeout=15.0,
                    )
                )
                for _ in range(250):
                    if os.path.exists(pid_file_1):
                        break
                    await asyncio.sleep(0.02)
                self.assertTrue(os.path.exists(pid_file_1))
                with open(pid_file_1, "r", encoding="utf-8") as pf:
                    pid1 = int(pf.read().strip())

                t0 = time.monotonic()
                disc_res = await disc_adapter.disconnect()
                self.assertLess(time.monotonic() - t0, 5.0)
                self.assertEqual(disc_res["disconnected"], False)
                with self.assertRaises(RuntimeError):
                    await connect_task_1
                self.assertIsNone(disc_adapter._connect_task)
                self.assertFalse(disc_adapter.is_connected)
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid1, 0)

                pid_file_2 = os.path.join(tmp, "hang2.pid")
                os.environ["HERMES_HANG_PID"] = pid_file_2
                shut_adapter = hermes_plugin.HyperPlatformAdapter(cli_command=[sys.executable, hang_cli])
                connect_task_2 = asyncio.create_task(
                    shut_adapter.connect(
                        auth_path=os.path.join(tmp, "missing-auth.json"),
                        wait_ready_timeout=15.0,
                    )
                )
                for _ in range(250):
                    if os.path.exists(pid_file_2):
                        break
                    await asyncio.sleep(0.02)
                self.assertTrue(os.path.exists(pid_file_2))
                with open(pid_file_2, "r", encoding="utf-8") as pf:
                    pid2 = int(pf.read().strip())

                t1 = time.monotonic()
                await shut_adapter.shutdown()
                self.assertLess(time.monotonic() - t1, 5.0)
                with self.assertRaises(RuntimeError):
                    await connect_task_2
                self.assertIsNone(shut_adapter._connect_task)
                self.assertFalse(shut_adapter.is_connected)
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid2, 0)
            finally:
                os.environ.pop("HERMES_HANG_PID", None)

            # 3) External asyncio.wait_for(adapter.login(wait=True), ...) raises TimeoutError (not RuntimeError),
            #    while internal shutdown() cancellation during login(wait=True) still raises RuntimeError.
            class _PendingLoginHandler(BaseHTTPRequestHandler):
                def log_message(self, _fmt: str, *_args: Any) -> None:
                    return

                def _send(self, code: int, payload: Dict[str, Any]) -> None:
                    raw = json.dumps(payload).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

                def do_POST(self) -> None:
                    length = int(self.headers.get("Content-Length") or "0")
                    _ = self.rfile.read(length)
                    base_url = f"http://127.0.0.1:{self.server.server_port}"  # type: ignore[attr-defined]
                    if self.path == "/v1/auth/mcp/register":
                        self._send(201, {"client_id": "py_wait_cid"})
                    elif self.path == "/v1/auth/mcp/device/code":
                        self._send(
                            200,
                            {
                                "device_code": "py_wait_dev",
                                "user_code": "WAIT-1234",
                                "verification_uri": f"{base_url}/oauth/mcp/device",
                                "interval": 5,
                                "expires_in": 60,
                            },
                        )
                    elif self.path == "/v1/auth/mcp/token":
                        self._send(400, {"error": "authorization_pending"})
                    else:
                        self._send(404, {})

            login_srv = ThreadingHTTPServer(("127.0.0.1", 0), _PendingLoginHandler)
            login_thread = threading.Thread(target=login_srv.serve_forever, daemon=True)
            login_thread.start()
            login_base = f"http://127.0.0.1:{login_srv.server_port}"
            try:
                wait_adapter = hermes_plugin.HyperPlatformAdapter()
                with self.assertRaises(TimeoutError):
                    await asyncio.wait_for(
                        wait_adapter.login(
                            api_url=login_base,
                            auth_url=login_base,
                            wait=True,
                            auth_path=os.path.join(tmp, "wait-timeout-auth.json"),
                        ),
                        timeout=0.15,
                    )
                self.assertIsNone(wait_adapter._login_task)

                shut_login_task = asyncio.create_task(
                    wait_adapter.login(
                        api_url=login_base,
                        auth_url=login_base,
                        wait=True,
                        auth_path=os.path.join(tmp, "wait-shutdown-auth.json"),
                    )
                )
                for _ in range(100):
                    if wait_adapter._login_task is not None:
                        break
                    await asyncio.sleep(0.01)
                self.assertIsNotNone(wait_adapter._login_task)
                await wait_adapter.shutdown()
                with self.assertRaises(RuntimeError):
                    await shut_login_task
                self.assertIsNone(wait_adapter._login_task)
            finally:
                login_srv.shutdown()
                login_srv.server_close()


if __name__ == "__main__":
    unittest.main()
