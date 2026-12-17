"""Hermes Agent native plugin for live Hyper Video Calls.

Install into `~/.hermes/plugins/hyper/`.

Drives local `hyper-headless-cli join --stdio-bridge` + `hyper-lite`'s canonical
`/mcp` server using pure Python stdlib.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable, Dict, Optional, Sequence

try:
    from .bridge import (
        HyperCallBridge,
        TurnContext,
        list_active_sessions,
        poll_device_login,
        resolve_access_token,
        start_device_login,
    )
except ImportError:  # pragma: no cover - direct script loading
    from bridge import (
        HyperCallBridge,
        TurnContext,
        list_active_sessions,
        poll_device_login,
        resolve_access_token,
        start_device_login,
    )


class HyperPlatformAdapter:
    """Hermes Messaging Gateway platform adapter backed by `hyper-headless-cli`."""

    platform_name = "hyper"

    def __init__(
        self,
        message_handler: Optional[Callable[[Dict[str, Any]], Awaitable[Optional[str]]]] = None,
        *,
        cli_bin: Optional[str] = None,
        cli_command: Optional[Sequence[str]] = None,
    ) -> None:
        self._message_handler = message_handler
        self._cli_bin = cli_bin
        self._cli_command = cli_command
        self._bridge: Optional[HyperCallBridge] = None
        self._connect_lock = asyncio.Lock()
        self._connect_gen = 0
        self._connect_task: Optional[asyncio.Task[Any]] = None
        self._login_gen = 0
        self._shutdown = False
        self._login_task: Optional[asyncio.Task[Any]] = None

    def _cancel_inflight_connect(self) -> None:
        task = self._connect_task
        self._connect_task = None
        if task is not None and not task.done():
            task.cancel()

    def set_message_handler(
        self, handler: Callable[[Dict[str, Any]], Awaitable[Optional[str]]]
    ) -> None:
        self._message_handler = handler

    @property
    def is_connected(self) -> bool:
        return self._bridge is not None and self._bridge.phase != "closed"

    async def cancel_background_login(self) -> None:
        self._login_gen += 1
        task = self._login_task
        self._login_task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass

    def start_background_login(
        self,
        start: Dict[str, Any],
        *,
        auth_path: Optional[str] = None,
        expected_gen: Optional[int] = None,
    ) -> asyncio.Task[Any]:
        if self._shutdown or (expected_gen is not None and expected_gen != self._login_gen):
            raise RuntimeError("Hyper login was cancelled or superseded.")
        if expected_gen is None:
            self._login_gen += 1
        prev = self._login_task
        if prev is not None and not prev.done():
            prev.cancel()

        task = asyncio.create_task(poll_device_login(start, auth_path=auth_path))
        self._login_task = task

        def _on_done(done_task: asyncio.Task[Any]) -> None:
            if self._login_task is done_task:
                self._login_task = None
            if not done_task.cancelled():
                # Consume exception to prevent "Task exception was never retrieved" warnings.
                _ = done_task.exception()

        task.add_done_callback(_on_done)
        return task

    async def login(
        self,
        *,
        api_url: Optional[str] = None,
        auth_url: Optional[str] = None,
        wait: bool = False,
        auth_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        if self._shutdown:
            raise RuntimeError("Hermes Hyper plugin is shut down.")
        await self.cancel_background_login()
        if self._shutdown:
            raise RuntimeError("Hermes Hyper plugin is shut down.")
        self._login_gen += 1
        gen = self._login_gen
        start = await start_device_login(
            api_url=api_url,
            auth_url=auth_url,
            auth_path=auth_path,
        )
        if self._shutdown or gen != self._login_gen:
            raise RuntimeError("Hyper login was cancelled or superseded.")
        if wait:
            task = self.start_background_login(start, auth_path=auth_path, expected_gen=gen)
            try:
                stored = await task
            except asyncio.CancelledError:
                if self._shutdown or gen != self._login_gen:
                    raise RuntimeError("Hyper login was cancelled or superseded.") from None
                if not task.done():
                    task.cancel()
                    try:
                        await task
                    except BaseException:
                        pass
                if self._login_task is task:
                    self._login_task = None
                raise
            if self._shutdown or gen != self._login_gen:
                raise RuntimeError("Hyper login was cancelled or superseded.")
            return {
                "signed_in": True,
                "api_url": stored["apiUrl"],
                "message": "Signed in to Hyper. You can now call `hyper_call_join` with no arguments.",
            }
        self.start_background_login(start, auth_path=auth_path, expected_gen=gen)
        return {
            "signed_in": False,
            "user_code": start["userCode"],
            "verification_url": start["verificationUriComplete"],
            "message": f"Open {start['verificationUriComplete']} and approve code {start['userCode']}. Once approved, call `hyper_call_join` with no arguments.",
        }

    async def connect(
        self,
        *,
        meeting_code: Optional[str] = None,
        session_id: Optional[str] = None,
        api_url: Optional[str] = None,
        config_path: Optional[str] = None,
        auth_path: Optional[str] = None,
        mcp_url: Optional[str] = None,
        access_token: Optional[str] = None,
        cwd: Optional[str] = None,
        wait_ready_timeout: float = 15.0,
    ) -> Dict[str, Any]:
        if self._shutdown:
            raise RuntimeError("Hyper adapter is shut down.")
        self._connect_gen += 1
        gen = self._connect_gen
        self._cancel_inflight_connect()
        async with self._connect_lock:
            if self._shutdown:
                raise RuntimeError("Hyper adapter is shut down.")
            if gen != self._connect_gen:
                raise RuntimeError("Hyper call join was superseded before connecting.")
            if self._bridge is not None:
                prev = self._bridge
                self._bridge = None
                await prev.disconnect()
            if self._shutdown:
                raise RuntimeError("Hyper adapter is shut down.")
            if gen != self._connect_gen:
                raise RuntimeError("Hyper call join was superseded before connecting.")

            async def _on_prompt(turn: TurnContext) -> Optional[str]:
                if self._message_handler is None:
                    return "Hermes is connected, but no message handler is attached yet."
                event = {
                    "platform": "hyper",
                    "task_id": turn.task_id,
                    "session_id": turn.session_id,
                    "speaker": turn.speaker,
                    "text": turn.prompt,
                    "recent_transcript": turn.recent_transcript,
                    "cancel_event": turn.cancel_event,
                    "turn": turn,
                }
                return await self._message_handler(event)

            connect_task = asyncio.create_task(
                HyperCallBridge.connect(
                    _on_prompt,
                    name="Hermes",
                    api_url=api_url,
                    meeting_code=meeting_code,
                    session_id=session_id,
                    config_path=config_path,
                    auth_path=auth_path,
                    cli_bin=self._cli_bin,
                    cli_command=self._cli_command,
                    mcp_url=mcp_url,
                    access_token=access_token,
                    cwd=cwd,
                    ready_timeout=wait_ready_timeout,
                    defer_task_delivery=True,
                )
            )
            self._connect_task = connect_task
            try:
                bridge = await connect_task
            except asyncio.CancelledError:
                internally_cancelled = self._shutdown or gen != self._connect_gen
                if self._connect_task is connect_task:
                    self._connect_task = None
                if not connect_task.done():
                    connect_task.cancel()
                    try:
                        await connect_task
                    except BaseException:
                        pass
                elif not connect_task.cancelled() and connect_task.exception() is None:
                    await connect_task.result().disconnect()
                if internally_cancelled:
                    raise RuntimeError(
                        "Hyper call join was cancelled or superseded while connecting."
                    ) from None
                raise
            finally:
                if self._connect_task is connect_task:
                    self._connect_task = None

            if self._shutdown or gen != self._connect_gen or bridge.phase == "closed":
                await bridge.disconnect()
                if self._shutdown or gen != self._connect_gen:
                    raise RuntimeError("Hyper call join was cancelled or superseded while connecting.")
                raise RuntimeError("hyper-headless-cli exited before adapter attached.")
            self._bridge = bridge
            bridge.start_delivering_tasks()

            return {
                "connected": True,
                "phase": bridge.phase,
                "session_id": bridge.session_id,
                "meeting_code": bridge.meeting_code,
                "meeting_name": bridge.meeting_name,
                "voice_enabled": bridge.voice_enabled,
                "wake_word_available": bridge.wake_word_available,
                "meeting_tools": [t.get("name") for t in bridge.meeting_tools],
            }

    async def disconnect(self) -> Dict[str, Any]:
        self._connect_gen += 1
        self._cancel_inflight_connect()
        async with self._connect_lock:
            if self._bridge is None:
                return {"disconnected": False, "message": "Not connected to a Hyper call."}
            prev = self._bridge
            self._bridge = None
            await prev.disconnect()
            return {"disconnected": True}

    async def shutdown(self) -> Dict[str, Any]:
        self._shutdown = True
        self._connect_gen += 1
        self._cancel_inflight_connect()
        await self.cancel_background_login()
        return await self.disconnect()

    def status(self) -> Dict[str, Any]:
        signed_in = False
        auth_error: Optional[str] = None
        try:
            signed_in = resolve_access_token() is not None
        except Exception as exc:
            signed_in = False
            auth_error = str(exc)
        res: Dict[str, Any] = {
            "connected": self.is_connected,
            "signed_in": signed_in,
            "phase": self._bridge.phase if self._bridge else "closed",
            "session_id": self._bridge.session_id if self._bridge else None,
            "meeting_code": self._bridge.meeting_code if self._bridge else None,
            "wake_word_available": self._bridge.wake_word_available if self._bridge else False,
            "voice_enabled": self._bridge.voice_enabled if self._bridge else False,
            "meeting_tools": [
                t.get("name") for t in (self._bridge.meeting_tools if self._bridge else [])
            ],
        }
        if auth_error:
            res["auth_error"] = auth_error
        return res

    async def say(self, text: str) -> Dict[str, Any]:
        if not self._bridge or self._bridge.phase == "closed":
            raise RuntimeError("Not connected to a Hyper call. Call `hyper_call_join` first.")
        await self._bridge.say(text)
        return {"ok": True}

    async def call_meeting_tool(
        self, name: str, arguments: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if not self._bridge or self._bridge.phase == "closed":
            raise RuntimeError("Not connected to a Hyper call. Call `hyper_call_join` first.")
        return await self._bridge.call_meeting_tool(name, arguments or {})

    async def notify_tool_start(self, _call_id: str, tool_name: str) -> None:
        turn = self._bridge.current_turn if self._bridge else None
        if turn is None:
            return
        await turn.emit_progress(f"Running {tool_name}")

    async def notify_tool_end(
        self, _call_id: str, tool_name: str, *, failed: bool = False
    ) -> None:
        turn = self._bridge.current_turn if self._bridge else None
        if turn is None:
            return
        await turn.emit_progress(f"Failed {tool_name}" if failed else f"Finished {tool_name}")


def register(ctx: Any) -> HyperPlatformAdapter:
    """Hermes Agent plugin entrypoint called during plugin discovery."""
    adapter = HyperPlatformAdapter()

    if hasattr(ctx, "register_platform"):
        ctx.register_platform("hyper", adapter)

    if hasattr(ctx, "register_tool"):
        async def _login(args: Dict[str, Any], **_kwargs: Any) -> str:
            res = await adapter.login(
                api_url=args.get("api_url"),
                auth_url=args.get("auth_url"),
                wait=args.get("wait") is True,
            )
            return json.dumps(res)

        async def _sessions(args: Dict[str, Any], **_kwargs: Any) -> str:
            sessions = await list_active_sessions(
                api_url=args.get("api_url"),
                meeting_code=args.get("meeting_code"),
            )
            return json.dumps({"sessions": sessions})

        async def _join(args: Dict[str, Any], **_kwargs: Any) -> str:
            res = await adapter.connect(
                meeting_code=args.get("meeting_code"),
                session_id=args.get("session_id"),
                api_url=args.get("api_url"),
                config_path=args.get("config"),
                cwd=args.get("cwd"),
            )
            return json.dumps(res)

        async def _leave(_args: Dict[str, Any], **_kwargs: Any) -> str:
            return json.dumps(await adapter.disconnect())

        async def _status(_args: Dict[str, Any], **_kwargs: Any) -> str:
            return json.dumps(adapter.status())

        async def _say(args: Dict[str, Any], **_kwargs: Any) -> str:
            return json.dumps(await adapter.say(str(args.get("text") or "")))

        async def _call_tool(args: Dict[str, Any], **_kwargs: Any) -> str:
            name = str(args.get("name") or "").strip()
            tool_args = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
            res = await adapter.call_meeting_tool(name, tool_args)
            return json.dumps(res)

        ctx.register_tool(
            name="hyper_call_login",
            toolset="hyper",
            schema={
                "name": "hyper_call_login",
                "description": "Sign in to your Hyper account once (RFC 8628 device flow, saved to ~/.hyper/auth.json).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "api_url": {"type": "string"},
                        "auth_url": {"type": "string"},
                        "wait": {"type": "boolean"},
                    },
                },
            },
            handler=_login,
        )
        ctx.register_tool(
            name="hyper_call_sessions",
            toolset="hyper",
            schema={
                "name": "hyper_call_sessions",
                "description": "List the signed-in user's active Hyper calls.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "api_url": {"type": "string"},
                        "meeting_code": {"type": "string"},
                    },
                },
            },
            handler=_sessions,
        )
        ctx.register_tool(
            name="hyper_call_join",
            toolset="hyper",
            schema={
                "name": "hyper_call_join",
                "description": "Join your live Hyper video call via `hyper-headless-cli`. Call with NO arguments to auto-join your active call.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "meeting_code": {"type": "string"},
                        "session_id": {"type": "string"},
                        "api_url": {"type": "string"},
                        "config": {"type": "string"},
                        "cwd": {"type": "string"},
                    },
                },
            },
            handler=_join,
        )
        ctx.register_tool(
            name="hyper_call_leave",
            toolset="hyper",
            schema={
                "name": "hyper_call_leave",
                "description": "Disconnect Hermes cleanly from the active Hyper video call.",
                "parameters": {"type": "object", "properties": {}},
            },
            handler=_leave,
        )
        ctx.register_tool(
            name="hyper_call_status",
            toolset="hyper",
            schema={
                "name": "hyper_call_status",
                "description": "Return current Hyper video call connection status and available canonical MCP tools.",
                "parameters": {"type": "object", "properties": {}},
            },
            handler=_status,
        )
        ctx.register_tool(
            name="hyper_call_say",
            toolset="hyper",
            schema={
                "name": "hyper_call_say",
                "description": "Speak or queue a short announcement into the active Hyper call.",
                "parameters": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
            },
            handler=_say,
        )
        ctx.register_tool(
            name="hyper_call_tool",
            toolset="hyper",
            schema={
                "name": "hyper_call_tool",
                "description": "Invoke any canonical Hyper MCP tool by name (documents, canvases, meetings, transcripts, summaries, links, files, calendars, workspaces).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "arguments": {"type": "object"},
                    },
                    "required": ["name"],
                },
            },
            handler=_call_tool,
        )

    if hasattr(ctx, "register_hook"):
        ctx.register_hook(
            "on_tool_start",
            lambda call_id, tool_name, **_kw: adapter.notify_tool_start(str(call_id), str(tool_name)),
        )
        ctx.register_hook(
            "on_tool_end",
            lambda call_id, tool_name, failed=False, **_kw: adapter.notify_tool_end(
                str(call_id), str(tool_name), failed=bool(failed)
            ),
        )
        ctx.register_hook("on_shutdown", lambda **_kw: adapter.shutdown())

    return adapter
