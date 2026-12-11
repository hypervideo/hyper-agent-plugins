"""Zero-dependency pure-Python asyncio bridge for Hyper Video Call gateway links.

Implements:
  - Compact pairing-code & URI parser (`hyper_link_v1.<b64url>`, `hyper-agent://join?...`, CLI snippets)
  - RFC-6455 WebSocket client over `asyncio` streams (HTTP + TLS) with `Authorization: Bearer <token>`
  - Exact Hyper gateway JSON frame protocol (`hello`, `acp`, `mcp-open`, `mcp`, `mcp-close`, `exit`)
  - Virtual ACP Session host (`HyperCallBridge`) streaming tool cards, spoken answers, and cancellations
  - In-process `HyperCallMcpClient` for `post_chat`, transcript/participants, and open-canvas tools
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import ssl
import struct
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

LINK_PROTOCOL_VERSION = 1
PAIRING_PREFIX = "hyper_link_v1."
WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OPCODE_CONTINUATION = 0x0
OPCODE_TEXT = 0x1
OPCODE_BINARY = 0x2
OPCODE_CLOSE = 0x8
OPCODE_PING = 0x9
OPCODE_PONG = 0xA


@dataclass(frozen=True)
class LinkCredentials:
    url: str
    token: str


def _validate_ws_url(raw: str) -> str:
    parsed = urlparse(raw.strip())
    if parsed.scheme not in ("wss", "ws") or not parsed.netloc:
        raise ValueError(f"Hyper call link URL must use wss:// (got {raw!r})")
    if parsed.scheme == "ws":
        host = (parsed.hostname or "").lower()
        if host not in ("localhost", "127.0.0.1", "::1"):
            raise ValueError("Plaintext ws:// links are only permitted for loopback testing; use wss://")
    return raw.strip()


def encode_pairing_code(url: str, token: str) -> str:
    validated = _validate_ws_url(url)
    tok = token.strip()
    if not tok:
        raise ValueError("Hyper call link token must not be empty")
    payload = json.dumps({"t": tok, "u": validated}, separators=(",", ":")).encode("utf-8")
    b64 = base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")
    return f"{PAIRING_PREFIX}{b64}"


def parse_pairing_input(raw: str, env_token: Optional[str] = None) -> LinkCredentials:
    trimmed = raw.strip()
    if not trimmed:
        raise ValueError("Empty Hyper call pairing input")

    # 1. hyper_link_v1.<base64url>
    code_match = re.search(r"hyper_link_v1\.([A-Za-z0-9_-]+)", trimmed)
    if code_match:
        enc = code_match.group(1)
        pad = "=" * ((4 - len(enc) % 4) % 4)
        try:
            decoded = json.loads(base64.urlsafe_b64decode(enc + pad).decode("utf-8"))
        except Exception as exc:
            raise ValueError("Malformed hyper_link_v1 pairing code") from exc
        if not isinstance(decoded, dict) or not isinstance(decoded.get("u"), str) or not isinstance(decoded.get("t"), str):
            raise ValueError("Pairing code missing u/t fields")
        return LinkCredentials(url=_validate_ws_url(decoded["u"]), token=decoded["t"].strip())

    # 2. hyper-agent://join?url=...&token=...
    if trimmed.startswith("hyper-agent://"):
        parsed = urlparse(trimmed)
        qs = parse_qs(parsed.query)
        u = (qs.get("url") or [""])[0].strip()
        t = ((qs.get("token") or [""])[0] or (env_token or "")).strip()
        if not u or not t:
            raise ValueError("hyper-agent:// link must include url and token query parameters")
        return LinkCredentials(url=_validate_ws_url(u), token=t)

    # 3. CLI snippet (`HYPER_AGENT_LINK_TOKEN='...' ... [--url] 'wss://...'`)
    tok_match = re.search(r"HYPER_AGENT_LINK_TOKEN=['\"]?([^'\"\s]+)['\"]?", trimmed)
    url_flag = re.search(r"--url\s+['\"]?([^'\"\s]+)['\"]?", trimmed)
    inline_ws = re.search(r"['\"]?(wss?://[^'\"\s]+)['\"]?", trimmed)
    extracted_url = url_flag.group(1) if url_flag else (inline_ws.group(1) if tok_match and inline_ws else None)
    if extracted_url:
        tok = (tok_match.group(1) if tok_match else (env_token or "")).strip()
        if not tok:
            raise ValueError("Missing link token alongside Hyper call URL")
        return LinkCredentials(url=_validate_ws_url(extracted_url), token=tok)

    # 4. Whitespace-separated `<wss://...> [token]`
    parts = trimmed.split()
    if parts and (parts[0].startswith("wss://") or parts[0].startswith("ws://")):
        tok = (parts[1] if len(parts) > 1 else (env_token or "")).strip()
        if not tok:
            raise ValueError("Missing link token (pass `<url> <token>` or set HYPER_AGENT_LINK_TOKEN)")
        return LinkCredentials(url=_validate_ws_url(parts[0]), token=tok)

    raise ValueError("Unrecognized Hyper call link format")


class AsyncWsClient:
    """Minimal RFC-6455 WebSocket client over asyncio StreamReader/StreamWriter."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._reader = reader
        self._writer = writer
        self._closed = False
        self._write_lock = asyncio.Lock()

    @property
    def is_open(self) -> bool:
        return not self._closed and not self._writer.is_closing()

    @classmethod
    async def connect(
        cls,
        url: str,
        headers: Optional[Dict[str, str]] = None,
        timeout: float = 15.0,
    ) -> "AsyncWsClient":
        parsed = urlparse(url)
        is_tls = parsed.scheme == "wss"
        host = parsed.hostname
        if not host:
            raise ValueError(f"Invalid WebSocket URL: {url}")
        port = parsed.port or (443 if is_tls else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        ssl_ctx = ssl.create_default_context() if is_tls else None
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port, ssl=ssl_ctx, server_hostname=host if is_tls else None),
            timeout=timeout,
        )

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected_accept = base64.b64encode(
            hashlib.sha1((key + WS_MAGIC_GUID).encode("ascii")).digest()
        ).decode("ascii")

        host_header = f"{host}:{port}" if parsed.port else host
        req_lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host_header}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in (headers or {}).items():
            req_lines.append(f"{k}: {v}")
        req_lines.append("\r\n")

        writer.write("\r\n".join(req_lines).encode("utf-8"))
        await writer.drain()

        status_line = (await asyncio.wait_for(reader.readline(), timeout=timeout)).decode("latin-1").strip()
        if not status_line.startswith("HTTP/1.1 101"):
            writer.close()
            raise ConnectionError(f"WebSocket upgrade refused: {status_line or 'EOF'}")

        resp_headers: Dict[str, str] = {}
        while True:
            line = (await asyncio.wait_for(reader.readline(), timeout=timeout)).decode("latin-1")
            if line in ("\r\n", "\n", ""):
                break
            if ":" in line:
                k, v = line.split(":", 1)
                resp_headers[k.strip().lower()] = v.strip()

        if resp_headers.get("sec-websocket-accept") != expected_accept:
            writer.close()
            raise ConnectionError("Invalid Sec-WebSocket-Accept header from server")

        return cls(reader, writer)

    async def send_frame(self, opcode: int, payload: bytes) -> None:
        if not self.is_open:
            return
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        async with self._write_lock:
            if not self.is_open:
                return
            self._writer.write(bytes(header) + masked)
            await self._writer.drain()

    async def send_text(self, text: str) -> None:
        await self.send_frame(OPCODE_TEXT, text.encode("utf-8"))

    async def ping(self) -> None:
        await self.send_frame(OPCODE_PING, b"")

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self._closed:
            return
        self._closed = True
        try:
            payload = struct.pack("!H", code) + reason.encode("utf-8")
            await self.send_frame(OPCODE_CLOSE, payload)
        except Exception:
            pass
        try:
            self._writer.close()
            await self._writer.wait_closed()
        except Exception:
            pass

    async def recv_text(self) -> Optional[str]:
        """Reads the next complete text message, answering pings automatically. Returns None on close."""
        fragments: List[bytes] = []
        frag_opcode: Optional[int] = None

        while not self._closed:
            try:
                head = await self._reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                self._closed = True
                return None

            b0, b1 = head[0], head[1]
            fin = (b0 & 0x80) != 0
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            length = b1 & 0x7F

            if length == 126:
                length = struct.unpack("!H", await self._reader.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", await self._reader.readexactly(8))[0]

            mask_key = await self._reader.readexactly(4) if masked else None
            payload = await self._reader.readexactly(length) if length > 0 else b""
            if mask_key is not None:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            if opcode == OPCODE_PING:
                await self.send_frame(OPCODE_PONG, payload)
                continue
            if opcode == OPCODE_PONG:
                continue
            if opcode == OPCODE_CLOSE:
                self._closed = True
                return None

            if opcode == OPCODE_CONTINUATION:
                fragments.append(payload)
                if fin:
                    full = b"".join(fragments)
                    op = frag_opcode
                    fragments.clear()
                    frag_opcode = None
                    if op == OPCODE_TEXT:
                        return full.decode("utf-8", errors="replace")
                continue

            if not fin:
                frag_opcode = opcode
                fragments = [payload]
                continue

            if opcode == OPCODE_TEXT:
                return payload.decode("utf-8", errors="replace")

        return None


@dataclass
class TurnContext:
    session_id: str
    prompt: str
    system_instructions: Optional[str]
    cancel_event: asyncio.Event
    _send_frame: Callable[[Dict[str, Any]], Awaitable[None]]
    _call_tool: Callable[[str, Dict[str, Any]], Awaitable[Dict[str, Any]]]
    _list_tools: Callable[[], Awaitable[List[Dict[str, Any]]]]
    _emitted_answer: bool = field(default=False, init=False)

    async def emit_answer(self, text: str) -> None:
        if not text:
            return
        self._emitted_answer = True
        await self._send_frame(
            {
                "channel": "acp",
                "data": {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": self.session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": text},
                        },
                    },
                },
            }
        )

    async def emit_tool_start(
        self, title: str, kind: str = "other", tool_call_id: Optional[str] = None
    ) -> str:
        tid = tool_call_id or f"tool-{uuid.uuid4().hex[:8]}"
        await self._send_frame(
            {
                "channel": "acp",
                "data": {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": self.session_id,
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": tid,
                            "title": title,
                            "kind": kind,
                            "status": "in_progress",
                        },
                    },
                },
            }
        )
        return tid

    async def emit_tool_update(
        self, tool_call_id: str, status: str, title: Optional[str] = None
    ) -> None:
        update: Dict[str, Any] = {
            "sessionUpdate": "tool_call_update",
            "toolCallId": tool_call_id,
            "status": status,
        }
        if title:
            update["title"] = title
        await self._send_frame(
            {
                "channel": "acp",
                "data": {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {"sessionId": self.session_id, "update": update},
                },
            }
        )

    async def call_meeting_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return await self._call_tool(name, arguments or {})

    async def list_meeting_tools(self) -> List[Dict[str, Any]]:
        return await self._list_tools()


def _extract_prompt_text(params: Dict[str, Any]) -> str:
    blocks = params.get("prompt")
    if not isinstance(blocks, list):
        return ""
    return "\n".join(
        b["text"]
        for b in blocks
        if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)
    )


def _extract_system_prompt(params: Dict[str, Any]) -> Optional[str]:
    meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
    sp = params.get("systemPrompt") if "systemPrompt" in params else meta.get("systemPrompt")
    if isinstance(sp, str) and sp.strip():
        return sp
    if isinstance(sp, dict):
        if isinstance(sp.get("append"), str) and sp["append"].strip():
            return sp["append"]
        content = sp.get("content")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = [b["text"] for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)]
            return "\n".join(parts) if parts else None
    return None


class HyperCallBridge:
    """Async Virtual ACP Agent + tunneled MCP client for Hermes Agent."""

    def __init__(
        self,
        ws: AsyncWsClient,
        on_prompt: Callable[[TurnContext], Awaitable[Optional[str]]],
        *,
        name: str = "hermes",
        title: str = "Hermes",
        version: str = "0.1.0",
        on_cancel: Optional[Callable[[str], Awaitable[None]]] = None,
        on_ready: Optional[Callable[[str, Optional[str], List[Dict[str, Any]]], Awaitable[None]]] = None,
    ) -> None:
        self._ws = ws
        self._on_prompt = on_prompt
        self._on_cancel = on_cancel
        self._on_ready = on_ready
        self._name = name
        self._title = title
        self._version = version
        self.session_id: Optional[str] = None
        self.system_instructions: Optional[str] = None
        self.phase: str = "connecting"
        self.meeting_tools: List[Dict[str, Any]] = []
        self.ready_event = asyncio.Event()

        self._mcp_conn_id = 1
        self._mcp_next_id = 1
        self._mcp_initialized = False
        self._mcp_pending: Dict[int, asyncio.Future[Any]] = {}
        self._active_turn: Optional[Tuple[Any, TurnContext, asyncio.Task[Any]]] = None
        self._recv_task: Optional[asyncio.Task[Any]] = None
        self._ping_task: Optional[asyncio.Task[Any]] = None

    @classmethod
    async def connect(
        cls,
        link: str,
        on_prompt: Callable[[TurnContext], Awaitable[Optional[str]]],
        *,
        env_token: Optional[str] = None,
        cwd: Optional[str] = None,
        approve: str = "ask",
        name: str = "hermes",
        title: str = "Hermes",
        version: str = "0.1.0",
        on_cancel: Optional[Callable[[str], Awaitable[None]]] = None,
        on_ready: Optional[Callable[[str, Optional[str], List[Dict[str, Any]]], Awaitable[None]]] = None,
    ) -> "HyperCallBridge":
        creds = parse_pairing_input(link, env_token=env_token or os.environ.get("HYPER_AGENT_LINK_TOKEN"))
        ws = await AsyncWsClient.connect(
            creds.url,
            headers={"Authorization": f"Bearer {creds.token}"},
        )
        bridge = cls(
            ws,
            on_prompt,
            name=name,
            title=title,
            version=version,
            on_cancel=on_cancel,
            on_ready=on_ready,
        )
        await bridge.send_frame(
            {
                "channel": "hello",
                "data": {
                    "version": LINK_PROTOCOL_VERSION,
                    "agent": name,
                    "approve": approve,
                    "cwd": cwd or os.getcwd(),
                },
            }
        )
        bridge._recv_task = asyncio.create_task(bridge._recv_loop())
        bridge._ping_task = asyncio.create_task(bridge._ping_loop())
        return bridge

    async def send_frame(self, frame: Dict[str, Any]) -> None:
        await self._ws.send_text(json.dumps(frame, separators=(",", ":")))

    async def _ping_loop(self) -> None:
        try:
            while self._ws.is_open:
                await asyncio.sleep(30.0)
                if self._ws.is_open:
                    await self._ws.ping()
        except asyncio.CancelledError:
            pass

    async def _recv_loop(self) -> None:
        try:
            while True:
                raw = await self._ws.recv_text()
                if raw is None:
                    break
                try:
                    frame = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                channel = frame.get("channel")
                if channel == "acp" and isinstance(frame.get("data"), dict):
                    asyncio.create_task(self._handle_acp(frame["data"]))
                elif channel == "mcp" and frame.get("conn") == self._mcp_conn_id:
                    self._handle_mcp(frame.get("data") or {})
                elif channel == "mcp-close" and frame.get("conn") == self._mcp_conn_id:
                    self._fail_all_mcp("Participant closed MCP tunnel")
                elif channel == "exit":
                    break
        finally:
            self.phase = "closed"
            self._fail_all_mcp("Hyper call link closed")
            if self._active_turn:
                _, turn, _ = self._active_turn
                turn.cancel_event.set()
            if self._ping_task:
                self._ping_task.cancel()

    def _fail_all_mcp(self, reason: str) -> None:
        for fut in self._mcp_pending.values():
            if not fut.done():
                fut.set_exception(ConnectionError(reason))
        self._mcp_pending.clear()
        self._mcp_initialized = False

    def _handle_mcp(self, msg: Dict[str, Any]) -> None:
        rpc_id = msg.get("id")
        if isinstance(rpc_id, int) and rpc_id in self._mcp_pending:
            fut = self._mcp_pending.pop(rpc_id)
            if not fut.done():
                if "error" in msg and msg["error"]:
                    err = msg["error"]
                    fut.set_exception(RuntimeError(f"MCP error ({err.get('code')}): {err.get('message')}"))
                else:
                    fut.set_result(msg.get("result"))

    async def _mcp_request(self, method: str, params: Dict[str, Any], timeout: float = 30.0) -> Any:
        rpc_id = self._mcp_next_id
        self._mcp_next_id += 1
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._mcp_pending[rpc_id] = fut
        await self.send_frame(
            {
                "channel": "mcp",
                "conn": self._mcp_conn_id,
                "data": {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params},
            }
        )
        return await asyncio.wait_for(fut, timeout=timeout)

    async def _open_mcp(self) -> None:
        if self._mcp_initialized:
            return
        await self.send_frame({"channel": "mcp-open", "conn": self._mcp_conn_id})
        await self._mcp_request(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": self._name, "version": self._version},
            },
        )
        await self.send_frame(
            {
                "channel": "mcp",
                "conn": self._mcp_conn_id,
                "data": {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
            }
        )
        self._mcp_initialized = True

    async def list_meeting_tools(self, refresh: bool = False) -> List[Dict[str, Any]]:
        if not self._mcp_initialized:
            await self._open_mcp()
        if not refresh and self.meeting_tools:
            return list(self.meeting_tools)
        res = await self._mcp_request("tools/list", {})
        tools = res.get("tools", []) if isinstance(res, dict) else []
        self.meeting_tools = list(tools)
        return list(self.meeting_tools)

    async def call_meeting_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if not self._mcp_initialized:
            await self._open_mcp()
        res = await self._mcp_request("tools/call", {"name": name, "arguments": arguments or {}})
        return res if isinstance(res, dict) else {"content": [{"type": "text", "text": ""}]}

    async def _send_acp_result(self, rpc_id: Any, result: Any) -> None:
        await self.send_frame({"channel": "acp", "data": {"jsonrpc": "2.0", "id": rpc_id, "result": result}})

    async def _send_acp_error(self, rpc_id: Any, code: int, message: str) -> None:
        await self.send_frame(
            {"channel": "acp", "data": {"jsonrpc": "2.0", "id": rpc_id, "error": {"code": code, "message": message}}}
        )

    async def _handle_acp(self, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        rpc_id = msg.get("id")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        if method == "initialize" and rpc_id is not None:
            await self._send_acp_result(
                rpc_id,
                {
                    "protocolVersion": 1,
                    "agentCapabilities": {"sessionCapabilities": {"systemPrompt": {}}},
                    "agentInfo": {"name": self._name, "title": self._title, "version": self._version},
                },
            )
            return

        if method == "session/new" and rpc_id is not None:
            self.session_id = f"hyper-{uuid.uuid4()}"
            self.system_instructions = _extract_system_prompt(params)
            await self._send_acp_result(rpc_id, {"sessionId": self.session_id})
            try:
                await self.list_meeting_tools(refresh=True)
            except Exception:
                pass
            self.phase = "ready"
            self.ready_event.set()
            if self._on_ready:
                await self._on_ready(self.session_id, self.system_instructions, list(self.meeting_tools))
            return

        if method == "session/cancel":
            if self._active_turn:
                _, turn, _ = self._active_turn
                turn.cancel_event.set()
            if self._on_cancel and self.session_id:
                await self._on_cancel(self.session_id)
            return

        if method == "session/prompt" and rpc_id is not None:
            if self._active_turn is not None:
                await self._send_acp_error(rpc_id, -32001, "Agent is already handling an active prompt turn")
                return
            sid = self.session_id or str(params.get("sessionId") or "hyper")
            prompt = _extract_prompt_text(params)
            turn = TurnContext(
                session_id=sid,
                prompt=prompt,
                system_instructions=self.system_instructions,
                cancel_event=asyncio.Event(),
                _send_frame=self.send_frame,
                _call_tool=self.call_meeting_tool,
                _list_tools=self.list_meeting_tools,
            )

            async def _run_turn() -> None:
                self.phase = "working"
                try:
                    answer = await self._on_prompt(turn)
                    if turn.cancel_event.is_set():
                        await self._send_acp_result(rpc_id, {"stopReason": "cancelled"})
                    else:
                        if answer and not turn._emitted_answer:
                            await turn.emit_answer(answer)
                        await self._send_acp_result(rpc_id, {"stopReason": "end_turn"})
                except asyncio.CancelledError:
                    await self._send_acp_result(rpc_id, {"stopReason": "cancelled"})
                except Exception as exc:
                    if turn.cancel_event.is_set():
                        await self._send_acp_result(rpc_id, {"stopReason": "cancelled"})
                    else:
                        await self._send_acp_error(rpc_id, -32000, str(exc))
                finally:
                    if self._active_turn and self._active_turn[0] == rpc_id:
                        self._active_turn = None
                    if self.phase != "closed":
                        self.phase = "ready"

            task = asyncio.create_task(_run_turn())
            self._active_turn = (rpc_id, turn, task)
            return

        if rpc_id is not None and method:
            await self._send_acp_error(rpc_id, -32601, f"Method not found: {method}")

    @property
    def current_turn(self) -> Optional[TurnContext]:
        return self._active_turn[1] if self._active_turn else None

    async def disconnect(self, exit_code: int = 0) -> None:
        if self._active_turn:
            _, turn, task = self._active_turn
            turn.cancel_event.set()
            task.cancel()
        if self._ws.is_open:
            try:
                if self._mcp_initialized:
                    await self.send_frame({"channel": "mcp-close", "conn": self._mcp_conn_id})
                await self.send_frame({"channel": "exit", "data": {"code": exit_code}})
            except Exception:
                pass
        if self._ping_task:
            self._ping_task.cancel()
        if self._recv_task:
            self._recv_task.cancel()
        await self._ws.close(1000, "agent disconnected")
        self.phase = "closed"
