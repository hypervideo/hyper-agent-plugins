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


if __name__ == "__main__":
    unittest.main()
