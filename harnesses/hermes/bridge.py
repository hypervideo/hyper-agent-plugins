"""Zero-dependency pure-Python asyncio bridge for Hyper Video Calls via
`hyper-headless-cli` + `hyper-lite`'s canonical `/mcp` server.

Implements:
  - RFC 8628 OAuth Device Flow (`~/.hyper/auth.json`, shared with `hyper-headless-cli`)
  - Active call listing (`GET /v1/agent/sessions/active`)
  - `HyperLiteMcpClient`: pure-stdlib Streamable HTTP MCP client for `${api_url}/mcp`
  - `HyperCallBridge`: spawns `hyper-headless-cli join --stdio-bridge`, streams
    `task_received` prompts to Hermes, and sends `task_progress` / `task_reply` /
    `task_failed` / `say` / `leave` commands back over stdin.
"""

from __future__ import annotations

import asyncio
from collections import deque
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Deque, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlparse

DEFAULT_HYPER_API_URL = "https://api.prod.hyper.video"
DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"
AGENT_OAUTH_SCOPES = (
    "calendars:read content:read content:write meetings:read meetings:write "
    "workspace-members:read workspaces:read"
)
REQUESTED_MCP_PROTOCOL_VERSION = "2025-06-18"
SUBPROCESS_STREAM_LIMIT = 4 * 1024 * 1024


def _non_empty(value: Optional[str]) -> Optional[str]:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed or None


def default_auth_file_path() -> str:
    env_path = os.environ.get("HYPER_AUTH_FILE", "").strip()
    return env_path or os.path.join(os.path.expanduser("~"), ".hyper", "auth.json")


def resolve_headless_cli_binary(explicit: Optional[str] = None) -> str:
    if explicit and explicit.strip():
        return explicit.strip()
    env_bin = os.environ.get("HYPER_HEADLESS_CLI_BIN", "").strip()
    if env_bin:
        return env_bin
    home_bin = os.path.join(os.path.expanduser("~"), ".hyper", "bin", "hyper-headless-cli")
    if os.path.exists(home_bin):
        return home_bin
    return "hyper-headless-cli"


def _is_loopback_host(hostname: str) -> bool:
    bare = hostname.lower().strip("[]")
    return bare in ("localhost", "127.0.0.1", "::1")


def _normalize_origin(raw: str) -> str:
    trimmed = raw.strip().rstrip("/")
    parsed = urlparse(trimmed)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("https", "http") or not parsed.netloc or not parsed.hostname:
        raise ValueError(f"Invalid Hyper URL: {raw!r}")
    if parsed.username or parsed.password:
        raise ValueError(f"Hyper URL must not embed credentials: {raw!r}")
    hostname = parsed.hostname.lower()
    if scheme == "http" and not _is_loopback_host(hostname):
        raise ValueError(
            f"Refusing insecure non-HTTPS Hyper URL '{scheme}://{parsed.netloc}'. "
            "Use https:// (plain http:// is only allowed for loopback hosts)."
        )
    port = parsed.port
    default_port = 443 if scheme == "https" else 80
    host_display = f"[{hostname}]" if ":" in hostname else hostname
    port_suffix = f":{port}" if (port is not None and port != default_port) else ""
    return f"{scheme}://{host_display}{port_suffix}"


def load_stored_auth(auth_path: Optional[str] = None) -> Optional[Dict[str, Any]]:
    path = auth_path or default_auth_file_path()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if (
            isinstance(data, dict)
            and isinstance(data.get("apiUrl"), str)
            and isinstance(data.get("authUrl"), str)
            and isinstance(data.get("clientId"), str)
            and isinstance(data.get("accessToken"), str)
            and isinstance(data.get("expiresAtMs"), (int, float))
        ):
            return data
    except Exception:
        return None
    return None


def save_stored_auth(auth: Dict[str, Any], auth_path: Optional[str] = None) -> None:
    path = os.path.abspath(auth_path or default_auth_file_path())
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    tmp_path = os.path.join(parent, f".auth.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        try:
            os.fchmod(fd, 0o600)
        except AttributeError:
            os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fd = -1
            fh.write(json.dumps(auth, indent=2) + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        os.replace(tmp_path, path)
    except Exception:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def resolve_access_token(
    *, api_url: Optional[str] = None, auth_path: Optional[str] = None
) -> Optional[Tuple[str, str]]:
    explicit_api = _non_empty(api_url) or _non_empty(os.environ.get("HYPER_API_URL"))
    validated_explicit = _normalize_origin(explicit_api) if explicit_api else None
    stored = load_stored_auth(auth_path)
    env_token = _non_empty(os.environ.get("HYPER_ACCESS_TOKEN"))

    if env_token:
        origin = validated_explicit or (
            _normalize_origin(stored["apiUrl"])
            if stored and _non_empty(stored.get("apiUrl"))
            else DEFAULT_HYPER_API_URL
        )
        return origin, env_token

    if not stored or not _non_empty(stored.get("accessToken")) or stored["expiresAtMs"] <= time.time() * 1000:
        return None

    stored_origin = _normalize_origin(stored["apiUrl"])
    target_origin = validated_explicit or stored_origin
    if target_origin != stored_origin:
        raise ValueError(
            f"Refusing to send stored Hyper credentials for {stored_origin} to different origin "
            f"{target_origin}. Run `hyper_call_login(api_url={target_origin!r})` "
            f"(or `hyper-headless-cli login --api-url {target_origin}`) to authenticate for {target_origin}."
        )
    return target_origin, stored["accessToken"]


def _http_raw_sync(
    url: str,
    *,
    method: str = "GET",
    headers: Optional[Dict[str, str]] = None,
    body: Optional[bytes] = None,
    timeout: float = 15.0,
) -> Tuple[int, Dict[str, str], str]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, resp_headers, raw
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        resp_headers = {k.lower(): v for k, v in err.headers.items()} if err.headers else {}
        return err.code, resp_headers, raw


def _http_json_sync(
    url: str,
    *,
    method: str = "GET",
    headers: Optional[Dict[str, str]] = None,
    body: Optional[bytes] = None,
    timeout: float = 15.0,
) -> Tuple[int, Dict[str, Any]]:
    status, _headers, raw = _http_raw_sync(
        url, method=method, headers=headers, body=body, timeout=timeout
    )
    try:
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        data = {"error_description": raw}
    return status, data if isinstance(data, dict) else {"result": data}


async def discover_auth_origin(api_url: str) -> str:
    origin = _normalize_origin(api_url)
    try:
        status, data = await asyncio.to_thread(
            _http_json_sync,
            f"{origin}/.well-known/oauth-protected-resource/mcp",
            headers={"Accept": "application/json"},
        )
        if status == 200 and isinstance(data.get("authorization_servers"), list):
            first = data["authorization_servers"][0]
            if isinstance(first, str) and first:
                return _normalize_origin(first)
    except Exception:
        pass

    parsed = urlparse(origin)
    host = parsed.hostname or ""
    port_suffix = f":{parsed.port}" if parsed.port else ""
    if host.startswith("api-"):
        return f"{parsed.scheme}://auth-{host[4:]}{port_suffix}"
    if host.startswith("api."):
        return f"{parsed.scheme}://auth.{host[4:]}{port_suffix}"
    return origin


async def start_device_login(
    *,
    api_url: Optional[str] = None,
    auth_url: Optional[str] = None,
    auth_path: Optional[str] = None,
) -> Dict[str, Any]:
    resolved_api = _normalize_origin(
        _non_empty(api_url) or _non_empty(os.environ.get("HYPER_API_URL")) or DEFAULT_HYPER_API_URL
    )
    raw_auth_url = _non_empty(auth_url) or _non_empty(os.environ.get("HYPER_AUTH_URL"))
    resolved_auth = (
        _normalize_origin(raw_auth_url)
        if raw_auth_url
        else await discover_auth_origin(resolved_api)
    )

    existing = load_stored_auth(auth_path)
    if existing and existing.get("authUrl") == resolved_auth and existing.get("clientId"):
        client_id = existing["clientId"]
    else:
        status, reg = await asyncio.to_thread(
            _http_json_sync,
            f"{resolved_auth}/v1/auth/mcp/register",
            method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            body=json.dumps(
                {
                    "client_name": "Hyper Agent Plugin (Hermes)",
                    "redirect_uris": ["http://127.0.0.1/callback"],
                }
            ).encode("utf-8"),
        )
        if status >= 400 or not isinstance(reg.get("client_id"), str):
            raise RuntimeError(f"OAuth client registration failed ({status}): {reg}")
        client_id = reg["client_id"]

    form = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "resource": f"{resolved_api}/mcp",
            "scope": AGENT_OAUTH_SCOPES,
        }
    ).encode("utf-8")
    status, data = await asyncio.to_thread(
        _http_json_sync,
        f"{resolved_auth}/v1/auth/mcp/device/code",
        method="POST",
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        body=form,
    )
    if status >= 400:
        raise RuntimeError(
            f"Device login start failed ({status}): {data.get('error_description') or data.get('error')}"
        )

    return {
        "apiUrl": resolved_api,
        "authUrl": resolved_auth,
        "clientId": client_id,
        "deviceCode": str(data.get("device_code") or ""),
        "userCode": str(data.get("user_code") or ""),
        "verificationUri": str(data.get("verification_uri") or ""),
        "verificationUriComplete": str(
            data.get("verification_uri_complete") or data.get("verification_uri") or ""
        ),
        "intervalSeconds": int(data.get("interval") or 5),
        "expiresInSeconds": int(data.get("expires_in") or 600),
    }


async def poll_device_login(
    start: Dict[str, Any], *, auth_path: Optional[str] = None
) -> Dict[str, Any]:
    interval = max(1.0, float(start.get("intervalSeconds") or 5))
    deadline = time.time() + float(start.get("expiresInSeconds") or 600)

    while time.time() < deadline:
        await asyncio.sleep(interval)
        form = urllib.parse.urlencode(
            {
                "grant_type": DEVICE_GRANT_TYPE,
                "client_id": start["clientId"],
                "device_code": start["deviceCode"],
            }
        ).encode("utf-8")
        status, data = await asyncio.to_thread(
            _http_json_sync,
            f"{start['authUrl']}/v1/auth/mcp/token",
            method="POST",
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
            },
            body=form,
        )
        if status < 400 and isinstance(data.get("access_token"), str):
            expires_in = float(data.get("expires_in") or 3600)
            stored = {
                "apiUrl": start["apiUrl"],
                "authUrl": start["authUrl"],
                "clientId": start["clientId"],
                "accessToken": data["access_token"],
                "expiresAtMs": int((time.time() + expires_in) * 1000),
            }
            save_stored_auth(stored, auth_path)
            return stored

        err = str(data.get("error") or "")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval += 5.0
            continue
        if err == "access_denied":
            raise RuntimeError("Sign-in was denied in the browser.")
        if err == "expired_token":
            raise RuntimeError("Device sign-in code expired. Run login again.")
        raise RuntimeError(
            f"Device token exchange failed ({status}): {data.get('error_description') or err}"
        )

    raise TimeoutError("Device sign-in timed out before browser approval.")


async def list_active_sessions(
    *,
    api_url: Optional[str] = None,
    meeting_code: Optional[str] = None,
    auth_path: Optional[str] = None,
) -> List[Dict[str, Any]]:
    creds = resolve_access_token(api_url=api_url, auth_path=auth_path)
    if not creds:
        raise RuntimeError(
            "Not signed in to Hyper yet. Call `hyper_call_login` (or run `hyper-headless-cli login`) first."
        )
    origin, token = creds
    url = f"{origin}/v1/agent/sessions/active"
    if meeting_code and meeting_code.strip():
        url = f"{url}?meetingCode={urllib.parse.quote(meeting_code.strip())}"
    status, data = await asyncio.to_thread(
        _http_json_sync,
        url,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
    )
    if status >= 400:
        detail = data.get("error_description") or data.get("message") or data.get("error") or data
        raise RuntimeError(f"Failed to list active sessions ({status}): {detail}")
    sessions = data.get("sessions")
    return list(sessions) if isinstance(sessions, list) else []


class _McpHttpError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _parse_sse_json_messages(raw: str) -> List[Dict[str, Any]]:
    messages: List[Dict[str, Any]] = []
    for block in re.split(r"\r?\n\r?\n", raw):
        lines = [ln[5:].lstrip() for ln in block.splitlines() if ln.startswith("data:")]
        if not lines:
            continue
        joined = "\n".join(lines).strip()
        if not joined:
            continue
        try:
            parsed = json.loads(joined)
        except Exception:
            continue
        if isinstance(parsed, list):
            for item in parsed:
                if isinstance(item, dict):
                    messages.append(item)
        elif isinstance(parsed, dict):
            messages.append(parsed)
    return messages


class HyperLiteMcpClient:
    """Pure-stdlib Streamable HTTP MCP client talking to `hyper-lite`'s `/mcp`."""

    def __init__(self, url: str, access_token: str, client_name: str = "hermes") -> None:
        _normalize_origin(url)
        self.url = url
        self._token = access_token
        self._client_name = client_name
        self._session_id: Optional[str] = None
        self._protocol_version: Optional[str] = None
        self._next_id = 1
        self._initialized = False
        self._init_lock = asyncio.Lock()
        self._cached_tools: Optional[List[Dict[str, Any]]] = None

    def _reset_session(self) -> None:
        self._initialized = False
        self._session_id = None
        self._protocol_version = None
        self._cached_tools = None

    async def _post_rpc(self, payload: Dict[str, Any], expect_response: bool) -> Optional[Dict[str, Any]]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        if self._protocol_version:
            headers["MCP-Protocol-Version"] = self._protocol_version
        status, resp_headers, raw = await asyncio.to_thread(
            _http_raw_sync,
            self.url,
            method="POST",
            headers=headers,
            body=json.dumps(payload).encode("utf-8"),
        )
        if resp_headers.get("mcp-session-id"):
            self._session_id = resp_headers["mcp-session-id"]
        if status >= 400:
            raise _McpHttpError(status, f"Hyper MCP HTTP {status}: {raw}")
        if not expect_response or status in (202, 204) or not raw.strip():
            return None

        ct = resp_headers.get("content-type", "").lower()
        target_id = payload.get("id")
        msg: Optional[Dict[str, Any]] = None
        if "text/event-stream" in ct:
            candidates = _parse_sse_json_messages(raw)
            msg = next((c for c in candidates if target_id is not None and c.get("id") == target_id), None)
            if msg is None:
                msg = next((c for c in candidates if "result" in c or "error" in c), None)
        else:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                dicts = [m for m in parsed if isinstance(m, dict)]
                msg = next((m for m in dicts if target_id is not None and m.get("id") == target_id), None)
                if msg is None:
                    msg = next((m for m in dicts if "result" in m or "error" in m), None)
            elif isinstance(parsed, dict):
                msg = parsed

        if not msg:
            raise RuntimeError("Hyper MCP returned no JSON-RPC payload")
        if msg.get("error"):
            err = msg["error"]
            raise RuntimeError(f"Hyper MCP error ({err.get('code')}): {err.get('message')}")
        return msg

    async def initialize(self) -> None:
        if self._initialized:
            return
        async with self._init_lock:
            if self._initialized:
                return
            try:
                rpc_id = self._next_id
                self._next_id += 1
                init_msg = await self._post_rpc(
                    {
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": REQUESTED_MCP_PROTOCOL_VERSION,
                            "capabilities": {},
                            "clientInfo": {"name": self._client_name, "version": "0.2.0"},
                        },
                    },
                    True,
                )
                init_res = (init_msg or {}).get("result") or {}
                negotiated = init_res.get("protocolVersion") if isinstance(init_res, dict) else None
                self._protocol_version = (
                    negotiated.strip()
                    if isinstance(negotiated, str) and negotiated.strip()
                    else REQUESTED_MCP_PROTOCOL_VERSION
                )
                await self._post_rpc(
                    {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
                    False,
                )
                self._initialized = True
            except Exception:
                self._reset_session()
                raise

    async def _with_session_retry(self, op: Callable[[], Awaitable[Any]]) -> Any:
        if not self._initialized:
            await self.initialize()
        active_sid = self._session_id
        try:
            return await op()
        except _McpHttpError as exc:
            if exc.status == 404:
                async with self._init_lock:
                    if self._session_id == active_sid:
                        self._reset_session()
                await self.initialize()
                return await op()
            raise

    async def list_tools(self, refresh: bool = False) -> List[Dict[str, Any]]:
        if not refresh and self._initialized and self._cached_tools is not None:
            return list(self._cached_tools)

        async def _op() -> List[Dict[str, Any]]:
            if not refresh and self._cached_tools is not None:
                return list(self._cached_tools)
            rpc_id = self._next_id
            self._next_id += 1
            msg = await self._post_rpc(
                {"jsonrpc": "2.0", "id": rpc_id, "method": "tools/list", "params": {}},
                True,
            )
            tools = ((msg or {}).get("result") or {}).get("tools") or []
            self._cached_tools = list(tools)
            return list(self._cached_tools)

        return await self._with_session_retry(_op)

    async def call_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        async def _op() -> Dict[str, Any]:
            rpc_id = self._next_id
            self._next_id += 1
            msg = await self._post_rpc(
                {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "tools/call",
                    "params": {"name": name, "arguments": arguments or {}},
                },
                True,
            )
            res = (msg or {}).get("result")
            return res if isinstance(res, dict) else {"content": [{"type": "text", "text": ""}]}

        return await self._with_session_retry(_op)


@dataclass
class TurnContext:
    task_id: str
    session_id: str
    speaker: str
    prompt: str
    recent_transcript: str
    cancel_event: asyncio.Event
    _send_cmd: Callable[[Dict[str, Any]], Awaitable[None]]
    _emitted_answer: bool = field(default=False, init=False)

    async def emit_progress(self, step: str) -> None:
        if not step.strip():
            return
        await self._send_cmd({"type": "task_progress", "task_id": self.task_id, "step": step.strip()})

    async def emit_answer(self, text: str, tile_summary: Optional[str] = None) -> None:
        if not text.strip():
            return
        self._emitted_answer = True
        cmd: Dict[str, Any] = {
            "type": "task_reply",
            "task_id": self.task_id,
            "spoken_summary": text.strip(),
        }
        if tile_summary:
            cmd["tile_summary"] = tile_summary
        await self._send_cmd(cmd)


class HyperCallBridge:
    """Async bridge spawning `hyper-headless-cli join --stdio-bridge` + canonical Hyper `/mcp`."""

    def __init__(
        self,
        proc: asyncio.subprocess.Process,
        mcp: Optional[HyperLiteMcpClient],
        on_prompt: Callable[[TurnContext], Awaitable[Optional[str]]],
    ) -> None:
        self._proc = proc
        self._mcp = mcp
        self._on_prompt = on_prompt
        self.session_id: Optional[str] = None
        self.meeting_code: Optional[str] = None
        self.meeting_name: Optional[str] = None
        self.voice_enabled: bool = False
        self.wake_word_available: bool = False
        self.phase: str = "connecting"
        self.meeting_tools: List[Dict[str, Any]] = []
        self.ready_event = asyncio.Event()
        self._active_turns: Dict[str, Tuple[TurnContext, asyncio.Task[Any]]] = {}
        self._reader_task: Optional[asyncio.Task[Any]] = None
        self._stderr_task: Optional[asyncio.Task[Any]] = None
        self._stderr_tail: Deque[str] = deque(maxlen=25)
        self._write_lock = asyncio.Lock()

    @property
    def last_stderr(self) -> str:
        return "\n".join(self._stderr_tail)

    @classmethod
    async def connect(
        cls,
        on_prompt: Callable[[TurnContext], Awaitable[Optional[str]]],
        *,
        name: str = "Hermes",
        api_url: Optional[str] = None,
        meeting_code: Optional[str] = None,
        session_id: Optional[str] = None,
        config_path: Optional[str] = None,
        auth_path: Optional[str] = None,
        cli_bin: Optional[str] = None,
        cli_command: Optional[Sequence[str]] = None,
        mcp_url: Optional[str] = None,
        access_token: Optional[str] = None,
        cwd: Optional[str] = None,
        ready_timeout: float = 15.0,
    ) -> "HyperCallBridge":
        raw_api_url = _non_empty(api_url)
        validated_api_url = _normalize_origin(raw_api_url) if raw_api_url else None
        raw_mcp_url = _non_empty(mcp_url)
        validated_mcp_origin = _normalize_origin(raw_mcp_url) if raw_mcp_url else None
        explicit_token = _non_empty(access_token)

        mcp: Optional[HyperLiteMcpClient] = None
        if explicit_token:
            env_api = _non_empty(os.environ.get("HYPER_API_URL"))
            target_origin = (
                validated_api_url
                or (_normalize_origin(env_api) if env_api else None)
                or DEFAULT_HYPER_API_URL
            )
            resolved_mcp_url = raw_mcp_url or f"{target_origin}/mcp"
            mcp = HyperLiteMcpClient(resolved_mcp_url, explicit_token, client_name=name.lower())
        else:
            creds = resolve_access_token(api_url=validated_api_url, auth_path=auth_path)
            if creds:
                origin, tok = creds
                if validated_mcp_origin and validated_mcp_origin != origin:
                    raise ValueError(
                        f"Refusing to send stored Hyper credentials for {origin} to different MCP origin {validated_mcp_origin}."
                    )
                resolved_mcp_url = raw_mcp_url or f"{origin}/mcp"
                mcp = HyperLiteMcpClient(resolved_mcp_url, tok, client_name=name.lower())

        args: List[str] = []
        if config_path:
            args.extend(["--config", config_path])
        if auth_path:
            args.extend(["--auth-file", auth_path])
        args.extend(["join", "--stdio-bridge", "--shutdown-on-stdin-close", "--name", name])
        if validated_api_url:
            args.extend(["--api-url", validated_api_url])
        if session_id:
            args.extend(["--session-id", session_id])
        if meeting_code:
            args.extend(["--meeting-code", meeting_code])

        if cli_command:
            prog = cli_command[0]
            full_args = [*cli_command[1:], *args]
        else:
            prog = resolve_headless_cli_binary(cli_bin)
            full_args = args

        valid_cwd = cwd if (cwd and os.path.isdir(cwd)) else None
        proc = await asyncio.create_subprocess_exec(
            prog,
            *full_args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=valid_cwd,
            limit=SUBPROCESS_STREAM_LIMIT,
        )

        bridge = cls(proc, mcp, on_prompt)
        bridge._stderr_task = asyncio.create_task(bridge._stderr_loop())
        bridge._reader_task = asyncio.create_task(bridge._read_loop())

        try:
            await asyncio.wait_for(bridge.ready_event.wait(), timeout=ready_timeout)
        except BaseException:
            await bridge.disconnect()
            raise

        if bridge.phase == "closed" or not bridge.session_id:
            if bridge._stderr_task is not None:
                try:
                    await asyncio.wait_for(bridge._stderr_task, timeout=1.0)
                except Exception:
                    pass
            stderr_tail = bridge.last_stderr
            returncode = bridge._proc.returncode
            await bridge.disconnect()
            detail = stderr_tail or f"exit_code={returncode}"
            raise RuntimeError(f"hyper-headless-cli exited before joining call ({detail})")

        if mcp is not None:
            try:
                bridge.meeting_tools = await mcp.list_tools(refresh=True)
            except Exception:
                bridge.meeting_tools = []

        if bridge.phase == "closed":
            stderr_tail = bridge.last_stderr
            await bridge.disconnect()
            raise RuntimeError(
                f"hyper-headless-cli exited while initializing MCP tools ({stderr_tail or 'closed'})"
            )

        return bridge

    async def send_command(self, cmd: Dict[str, Any]) -> None:
        if (
            self._proc.stdin is None
            or self._proc.stdin.is_closing()
            or self._proc.returncode is not None
        ):
            return
        async with self._write_lock:
            if (
                self._proc.stdin is None
                or self._proc.stdin.is_closing()
                or self._proc.returncode is not None
            ):
                return
            try:
                self._proc.stdin.write(
                    (json.dumps(cmd, separators=(",", ":")) + "\n").encode("utf-8")
                )
                await self._proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return

    async def say(self, text: str) -> None:
        if text.strip():
            await self.send_command({"type": "say", "text": text.strip()})

    async def call_meeting_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if self._mcp is None:
            raise RuntimeError("Canonical Hyper MCP client is not configured (run `hyper_call_login` first).")
        return await self._mcp.call_tool(name, arguments or {})

    @property
    def current_turn(self) -> Optional[TurnContext]:
        for turn, _task in self._active_turns.values():
            return turn
        return None

    async def _stderr_loop(self) -> None:
        if self._proc.stderr is None:
            return
        try:
            while True:
                try:
                    raw = await self._proc.stderr.readline()
                except ValueError:
                    # Single line exceeded stream limit; drain chunk so the pipe never stalls.
                    raw = await self._proc.stderr.read(65536)
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                if line.strip():
                    self._stderr_tail.append(line)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def _read_loop(self) -> None:
        assert self._proc.stdout is not None
        cancelled = False
        try:
            while True:
                try:
                    raw = await self._proc.stdout.readline()
                except ValueError:
                    # Drop an oversized unparseable stdout line without killing the bridge.
                    _ = await self._proc.stdout.read(65536)
                    continue
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(ev, dict):
                    continue
                ev_type = ev.get("type")
                if ev_type == "ready":
                    self.session_id = str(ev.get("session_id") or "")
                    self.meeting_code = str(ev.get("meeting_code") or "")
                    self.meeting_name = str(ev.get("meeting_name") or "")
                    self.voice_enabled = bool(ev.get("voice_enabled"))
                    self.wake_word_available = bool(ev.get("wake_word_available"))
                    self.phase = "ready"
                    self.ready_event.set()
                elif ev_type == "state":
                    self.wake_word_available = bool(ev.get("wake_word_available", self.wake_word_available))
                elif ev_type == "task_received":
                    self._start_task(ev)
                elif ev_type == "ended":
                    break
        except asyncio.CancelledError:
            cancelled = True
            raise
        finally:
            self.phase = "closed"
            for turn, task in list(self._active_turns.values()):
                turn.cancel_event.set()
                task.cancel()
            self._active_turns.clear()
            if not cancelled and self._proc.returncode is None:
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                except Exception:
                    pass
            self.ready_event.set()

    def _start_task(self, ev: Dict[str, Any]) -> None:
        task_id = str(ev.get("task_id") or f"task-{uuid.uuid4().hex[:8]}")
        turn = TurnContext(
            task_id=task_id,
            session_id=self.session_id or "hyper",
            speaker=str(ev.get("speaker") or "Participant"),
            prompt=str(ev.get("request") or ""),
            recent_transcript=str(ev.get("recent_transcript") or ""),
            cancel_event=asyncio.Event(),
            _send_cmd=self.send_command,
        )

        async def _run() -> None:
            self.phase = "working"
            try:
                answer = await self._on_prompt(turn)
                if not turn.cancel_event.is_set() and not turn._emitted_answer:
                    if isinstance(answer, str) and answer.strip():
                        await turn.emit_answer(answer)
                    else:
                        await self.send_command(
                            {
                                "type": "task_failed",
                                "task_id": task_id,
                                "error": "Agent returned an empty response.",
                            }
                        )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if not turn.cancel_event.is_set() and not turn._emitted_answer:
                    await self.send_command({"type": "task_failed", "task_id": task_id, "error": str(exc)})
            finally:
                self._active_turns.pop(task_id, None)
                if self.phase != "closed" and not self._active_turns:
                    self.phase = "ready"

        task = asyncio.create_task(_run())
        self._active_turns[task_id] = (turn, task)

    async def disconnect(self) -> None:
        self.phase = "closed"
        turn_tasks = []
        for turn, task in list(self._active_turns.values()):
            turn.cancel_event.set()
            task.cancel()
            turn_tasks.append(task)
        self._active_turns.clear()
        if turn_tasks:
            await asyncio.gather(*turn_tasks, return_exceptions=True)

        try:
            await self.send_command({"type": "leave"})
            if self._proc.stdin and not self._proc.stdin.is_closing():
                self._proc.stdin.close()
        except Exception:
            pass

        if self._proc.returncode is None:
            try:
                await asyncio.wait_for(self._proc.wait(), timeout=2.5)
            except asyncio.TimeoutError:
                try:
                    self._proc.terminate()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    try:
                        self._proc.kill()
                    except ProcessLookupError:
                        pass
                    try:
                        await self._proc.wait()
                    except Exception:
                        pass
            except Exception:
                pass

        for bg_task in (self._reader_task, self._stderr_task):
            if bg_task is not None and not bg_task.done():
                bg_task.cancel()
                try:
                    await bg_task
                except asyncio.CancelledError:
                    pass
                except Exception:
                    pass
        self._reader_task = None
        self._stderr_task = None
        self.ready_event.set()
