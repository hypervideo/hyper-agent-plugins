"""Loopback integration tests for the Hermes Agent Hyper plugin (pure Python stdlib)."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import __init__ as hermes_plugin  # type: ignore[import-not-found]
from bridge import (  # type: ignore[import-not-found]
    WS_MAGIC_GUID,
    encode_pairing_code,
    load_stored_auth,
    parse_pairing_input,
    poll_device_login,
    request_zero_arg_call_join,
    start_device_login,
)


class _MockGateway:
    def __init__(self, expected_token: str) -> None:
        self.expected_token = expected_token
        self.frames: List[Dict[str, Any]] = []
        self.chat_messages: List[str] = []
        self._server: Optional[asyncio.AbstractServer] = None
        self._writer: Optional[asyncio.StreamWriter] = None
        self._connected = asyncio.Event()
        self._frame_event = asyncio.Event()
        self.url = ""

    async def start(self) -> str:
        self._server = await asyncio.start_server(self._handle_client, "127.0.0.1", 0)
        port = self._server.sockets[0].getsockname()[1]
        self.url = f"ws://127.0.0.1:{port}/v1/plugins/agent/run-hermes/link"
        return self.url

    async def stop(self) -> None:
        if self._writer:
            self._writer.close()
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    async def send_frame(self, frame: Dict[str, Any]) -> None:
        assert self._writer is not None
        payload = json.dumps(frame, separators=(",", ":")).encode("utf-8")
        length = len(payload)
        header = bytearray([0x81])
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        self._writer.write(bytes(header) + payload)
        await self._writer.drain()

    async def wait_connected(self) -> None:
        await asyncio.wait_for(self._connected.wait(), timeout=5.0)

    async def wait_frame(self, pred: Callable[[Dict[str, Any]], bool]) -> Dict[str, Any]:
        for _ in range(100):
            for f in self.frames:
                if pred(f):
                    return f
            self._frame_event.clear()
            await asyncio.wait_for(self._frame_event.wait(), timeout=5.0)
        raise TimeoutError("Frame not received")

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        req_line = (await reader.readline()).decode("latin-1")
        if not req_line:
            writer.close()
            return
        headers: Dict[str, str] = {}
        while True:
            line = (await reader.readline()).decode("latin-1")
            if line in ("\r\n", "\n", ""):
                break
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        if headers.get("authorization") != f"Bearer {self.expected_token}":
            writer.write(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            writer.close()
            return

        accept = base64.b64encode(
            hashlib.sha1((headers["sec-websocket-key"] + WS_MAGIC_GUID).encode("ascii")).digest()
        ).decode("ascii")
        writer.write(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode("ascii")
        )
        await writer.drain()
        self._writer = writer
        self._connected.set()

        try:
            while True:
                head = await reader.readexactly(2)
                opcode = head[0] & 0x0F
                masked = (head[1] & 0x80) != 0
                length = head[1] & 0x7F
                if length == 126:
                    length = struct.unpack("!H", await reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", await reader.readexactly(8))[0]
                mask = await reader.readexactly(4) if masked else None
                payload = await reader.readexactly(length) if length else b""
                if mask:
                    payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
                if opcode == 0x8:
                    break
                if opcode == 0x1:
                    frame = json.loads(payload.decode("utf-8"))
                    self.frames.append(frame)
                    self._frame_event.set()
                    if frame.get("channel") == "mcp":
                        await self._handle_mcp(frame["conn"], frame["data"])
        except (asyncio.IncompleteReadError, ConnectionError):
            pass

    async def _handle_mcp(self, conn_id: int, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        rpc_id = msg.get("id")
        if method == "initialize":
            await self.send_frame(
                {
                    "channel": "mcp",
                    "conn": conn_id,
                    "data": {
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": {"tools": {}},
                            "serverInfo": {"name": "hyper-call", "version": "0.2.28"},
                        },
                    },
                }
            )
        elif method == "tools/list":
            await self.send_frame(
                {
                    "channel": "mcp",
                    "conn": conn_id,
                    "data": {
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {
                            "tools": [
                                {
                                    "name": "post_chat",
                                    "description": "Post chat",
                                    "inputSchema": {"type": "object"},
                                }
                            ]
                        },
                    },
                }
            )
        elif method == "tools/call":
            args = (msg.get("params") or {}).get("arguments") or {}
            self.chat_messages.append(str(args.get("text") or ""))
            await self.send_frame(
                {
                    "channel": "mcp",
                    "conn": conn_id,
                    "data": {
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": {"content": [{"type": "text", "text": "ok"}]},
                    },
                }
            )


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
    def test_pairing_roundtrip(self) -> None:
        url = "wss://worker.hyper.test/v1/plugins/agent/run-9/link"
        tok = "tok_hermes_999"
        code = encode_pairing_code(url, tok)
        self.assertTrue(code.startswith("hyper_link_v1."))
        parsed = parse_pairing_input(code)
        self.assertEqual(parsed.url, url)
        self.assertEqual(parsed.token, tok)
        cli = f"HYPER_AGENT_LINK_TOKEN='{tok}' hyper-agent connect '{url}' -- hermes"
        self.assertEqual(parse_pairing_input(cli), parsed)

    async def test_register_and_full_call_lifecycle(self) -> None:
        gw = _MockGateway("tok-hermes-live")
        url = await gw.start()
        code = encode_pairing_code(url, "tok-hermes-live")

        ctx = _FakeHermesContext()
        adapter = hermes_plugin.register(ctx)
        self.assertIn("hyper", ctx.platforms)
        self.assertIn("hyper_call_join", ctx.tools)
        self.assertIn("hyper_post_chat", ctx.tools)
        self.assertIn("on_tool_start", ctx.hooks)

        cancelled_seen = False

        async def handle_message(ev: Dict[str, Any]) -> str:
            nonlocal cancelled_seen
            if "cancel" in ev["text"]:
                await ev["cancel_event"].wait()
                cancelled_seen = True
                return ""
            await ctx.hooks["on_tool_start"]("c1", "terminal")
            await ctx.hooks["on_tool_end"]("c1", "terminal", failed=False)
            return f"Hermes handled: {ev['text']}"

        adapter.set_message_handler(handle_message)

        try:
            # Join via registered tool while driving gateway handshake
            join_task = asyncio.create_task(
                ctx.tools["hyper_call_join"]["handler"]({"link": code, "cwd": "/repo/hermes"})
            )
            await gw.wait_connected()

            hello = await gw.wait_frame(lambda f: f.get("channel") == "hello")
            self.assertEqual(hello["data"]["agent"], "hermes")
            self.assertEqual(hello["data"]["version"], 1)

            await gw.send_frame(
                {
                    "channel": "acp",
                    "data": {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}},
                }
            )
            init_res = await gw.wait_frame(lambda f: f.get("channel") == "acp" and f["data"].get("id") == 1)
            self.assertEqual(init_res["data"]["result"]["agentInfo"]["title"], "Hermes")

            await gw.send_frame(
                {
                    "channel": "acp",
                    "data": {
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "session/new",
                        "params": {"cwd": "/repo/hermes", "systemPrompt": "Be concise."},
                    },
                }
            )
            join_out = json.loads(await join_task)
            self.assertTrue(join_out["connected"])
            self.assertEqual(join_out["meeting_tools"], ["post_chat"])

            # Call hyper_post_chat tool
            await ctx.tools["hyper_post_chat"]["handler"]({"text": "Hello from Hermes"})
            self.assertEqual(gw.chat_messages, ["Hello from Hermes"])

            # Deliver spoken prompt & check tool card + answer
            await gw.send_frame(
                {
                    "channel": "acp",
                    "data": {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "session/prompt",
                        "params": {"sessionId": "s1", "prompt": [{"type": "text", "text": "Check status"}]},
                    },
                }
            )
            done = await gw.wait_frame(lambda f: f.get("channel") == "acp" and f["data"].get("id") == 3)
            self.assertEqual(done["data"]["result"]["stopReason"], "end_turn")
            updates = [
                f["data"]["params"]["update"]["sessionUpdate"]
                for f in gw.frames
                if f.get("channel") == "acp" and f["data"].get("method") == "session/update"
            ]
            self.assertEqual(updates, ["tool_call", "tool_call_update", "agent_message_chunk"])

            # Deliver slow prompt & cancel
            await gw.send_frame(
                {
                    "channel": "acp",
                    "data": {
                        "jsonrpc": "2.0",
                        "id": 4,
                        "method": "session/prompt",
                        "params": {"sessionId": "s1", "prompt": [{"type": "text", "text": "please cancel"}]},
                    },
                }
            )
            await asyncio.sleep(0.05)
            await gw.send_frame(
                {
                    "channel": "acp",
                    "data": {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "s1"}},
                }
            )
            cancel_res = await gw.wait_frame(lambda f: f.get("channel") == "acp" and f["data"].get("id") == 4)
            self.assertTrue(cancelled_seen)
            self.assertEqual(cancel_res["data"]["result"]["stopReason"], "cancelled")

            await ctx.hooks["on_shutdown"]()
        finally:
            await gw.stop()

    async def test_zero_arg_device_login_and_join_request(self) -> None:
        state = {"token_polls": 0, "join_polls": 0}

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
                elif self.path == "/v1/agent/join-requests/sess-py.req-1":
                    state["join_polls"] += 1
                    if state["join_polls"] == 1:
                        self._send(200, {"status": "pending"})
                    else:
                        self._send(
                            200,
                            {
                                "status": "approved",
                                "url": "wss://worker.example.com/v1/plugins/agent/py/link",
                                "token": "py-gw-tok",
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
                elif self.path == "/v1/agent/join-requests":
                    self._send(
                        201,
                        {
                            "requestId": "sess-py.req-1",
                            "meetingName": "Standup",
                            "meetingCode": "aaaa-bbbb-cccc",
                            "expiresAtMs": 9_999_999_999_999,
                        },
                    )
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

                approved = await request_zero_arg_call_join(
                    agent_name="Hermes",
                    cwd="/repo/py",
                    auth_path=auth_path,
                )
                self.assertEqual(approved["url"], "wss://worker.example.com/v1/plugins/agent/py/link")
                self.assertEqual(approved["token"], "py-gw-tok")
                self.assertEqual(approved["meetingName"], "Standup")
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
