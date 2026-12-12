"""Hermes Agent native plugin for live Hyper Video Calls.

Install into `~/.hermes/plugins/hyper/` (or via `hermes plugins install`).

Implements Hermes's standard `register(ctx)` entrypoint:
  - Registers the `"hyper"` Messaging Gateway platform adapter (`ctx.register_platform`)
    so Hermes treats a live Hyper call identically to Telegram/Discord/Slack
  - Registers native tools (`hyper_call_join`, `hyper_call_leave`, `hyper_call_status`,
    `hyper_post_chat`, `hyper_call_tool`) via `ctx.register_tool`
  - Hooks `on_tool_start`, `on_tool_end`, and `on_shutdown` to stream real-time
    tool execution cards onto the Hyper meeting tile and clean up on exit
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable, Dict, Optional

try:
    from .bridge import (
        HyperCallBridge,
        TurnContext,
        is_direct_link_input,
        poll_device_login,
        request_zero_arg_call_join,
        start_device_login,
    )
except ImportError:  # pragma: no cover - direct script loading
    from bridge import (
        HyperCallBridge,
        TurnContext,
        is_direct_link_input,
        poll_device_login,
        request_zero_arg_call_join,
        start_device_login,
    )


def _classify_tool_kind(tool_name: str) -> str:
    lower = tool_name.lower()
    if any(k in lower for k in ("read", "view", "cat")):
        return "read"
    if any(k in lower for k in ("edit", "write", "patch")):
        return "edit"
    if any(k in lower for k in ("grep", "search", "find")):
        return "search"
    if any(k in lower for k in ("bash", "shell", "terminal", "exec", "run")):
        return "execute"
    if any(k in lower for k in ("fetch", "web", "http", "browser")):
        return "fetch"
    return "other"


class HyperPlatformAdapter:
    """Hermes Messaging Gateway platform adapter backed by `HyperCallBridge`."""

    platform_name = "hyper"

    def __init__(
        self,
        message_handler: Optional[Callable[[Dict[str, Any]], Awaitable[Optional[str]]]] = None,
        *,
        approve: str = "ask",
    ) -> None:
        self._message_handler = message_handler
        self._approve = approve
        self._bridge: Optional[HyperCallBridge] = None
        self._inflight_tools: Dict[str, str] = {}

    def set_message_handler(
        self, handler: Callable[[Dict[str, Any]], Awaitable[Optional[str]]]
    ) -> None:
        self._message_handler = handler

    @property
    def is_connected(self) -> bool:
        return self._bridge is not None and self._bridge.phase != "closed"

    async def connect(
        self,
        link: str = "",
        *,
        cwd: Optional[str] = None,
        approve: Optional[str] = None,
        api_url: Optional[str] = None,
        meeting_code: Optional[str] = None,
        wait_ready_timeout: float = 5.0,
    ) -> Dict[str, Any]:
        if self._bridge is not None:
            await self._bridge.disconnect(0)
            self._bridge = None

        trimmed = link.strip()
        resolved_link = trimmed
        env_token: Optional[str] = None
        meeting_name: Optional[str] = None

        if not trimmed or not is_direct_link_input(trimmed):
            approved = await request_zero_arg_call_join(
                agent_name="Hermes",
                vendor="unknown",
                cwd=cwd,
                meeting_code=meeting_code or (trimmed or None),
                api_url=api_url,
            )
            resolved_link = approved["url"]
            env_token = approved["token"]
            meeting_name = approved.get("meetingName")

        async def _on_prompt(turn: TurnContext) -> Optional[str]:
            if self._message_handler is None:
                return "Hermes is connected, but no message handler is attached yet."
            event = {
                "platform": "hyper",
                "session_id": turn.session_id,
                "text": turn.prompt,
                "system_instructions": turn.system_instructions,
                "cancel_event": turn.cancel_event,
                "turn": turn,
            }
            return await self._message_handler(event)

        bridge = await HyperCallBridge.connect(
            resolved_link,
            _on_prompt,
            env_token=env_token,
            cwd=cwd,
            approve=approve or self._approve,
            name="hermes",
            title="Hermes",
        )
        self._bridge = bridge

        try:
            await asyncio.wait_for(bridge.ready_event.wait(), timeout=wait_ready_timeout)
        except asyncio.TimeoutError:
            pass

        result: Dict[str, Any] = {
            "connected": True,
            "phase": bridge.phase,
            "session_id": bridge.session_id,
            "meeting_tools": [t.get("name") for t in bridge.meeting_tools],
        }
        if meeting_name:
            result["meeting_name"] = meeting_name
        return result

    async def disconnect(self) -> Dict[str, Any]:
        if self._bridge is None:
            return {"disconnected": False, "message": "Not connected to a Hyper call."}
        await self._bridge.disconnect(0)
        self._bridge = None
        self._inflight_tools.clear()
        return {"disconnected": True}

    def status(self) -> Dict[str, Any]:
        return {
            "connected": self.is_connected,
            "phase": self._bridge.phase if self._bridge else "closed",
            "session_id": self._bridge.session_id if self._bridge else None,
            "meeting_tools": [t.get("name") for t in (self._bridge.meeting_tools if self._bridge else [])],
        }

    async def call_meeting_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        if not self._bridge or self._bridge.phase == "closed":
            raise RuntimeError("Not connected to a Hyper call. Call `hyper_call_join` first.")
        return await self._bridge.call_meeting_tool(name, arguments or {})

    async def notify_tool_start(self, call_id: str, tool_name: str) -> None:
        turn = self._bridge.current_turn if self._bridge else None
        if turn is None:
            return
        acp_id = await turn.emit_tool_start(
            f"Running {tool_name}", _classify_tool_kind(tool_name), call_id
        )
        self._inflight_tools[call_id] = acp_id

    async def notify_tool_end(
        self, call_id: str, tool_name: str, *, failed: bool = False
    ) -> None:
        turn = self._bridge.current_turn if self._bridge else None
        acp_id = self._inflight_tools.pop(call_id, None)
        if turn is None or acp_id is None:
            return
        await turn.emit_tool_update(
            acp_id,
            "failed" if failed else "completed",
            f"Finished {tool_name}",
        )


def register(ctx: Any) -> HyperPlatformAdapter:
    """Hermes Agent plugin entrypoint called during plugin discovery."""
    adapter = HyperPlatformAdapter()

    # 1. Register as a first-class Messaging Gateway platform if supported by this Hermes build.
    if hasattr(ctx, "register_platform"):
        ctx.register_platform("hyper", adapter)

    # 2. Register native Hermes tools so the agent (or `/hyper` prompts) can join/interact directly.
    if hasattr(ctx, "register_tool"):
        async def _login(args: Dict[str, Any], **_kwargs: Any) -> str:
            start = await start_device_login(
                api_url=args.get("api_url"),
                auth_url=args.get("auth_url"),
            )
            if args.get("wait") is True:
                stored = await poll_device_login(start)
                return json.dumps(
                    {
                        "signed_in": True,
                        "api_url": stored["apiUrl"],
                        "message": "Signed in to Hyper. You can now call `hyper_call_join` with no arguments.",
                    }
                )
            asyncio.create_task(poll_device_login(start))
            return json.dumps(
                {
                    "signed_in": False,
                    "user_code": start["userCode"],
                    "verification_url": start["verificationUriComplete"],
                    "message": f"Open {start['verificationUriComplete']} and approve code {start['userCode']}. Once approved, call `hyper_call_join` with no arguments.",
                }
            )

        async def _join(args: Dict[str, Any], **_kwargs: Any) -> str:
            link = str(args.get("link") or "").strip()
            res = await adapter.connect(
                link,
                cwd=args.get("cwd"),
                approve=args.get("approve"),
                api_url=args.get("api_url"),
                meeting_code=args.get("meeting_code"),
            )
            return json.dumps(res)

        async def _leave(_args: Dict[str, Any], **_kwargs: Any) -> str:
            return json.dumps(await adapter.disconnect())

        async def _status(_args: Dict[str, Any], **_kwargs: Any) -> str:
            return json.dumps(adapter.status())

        async def _post_chat(args: Dict[str, Any], **_kwargs: Any) -> str:
            res = await adapter.call_meeting_tool("post_chat", {"text": str(args.get("text") or "")})
            return json.dumps(res)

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
                "description": "Sign in to your Hyper account once (RFC 8628 device flow) so `hyper_call_join` works with zero arguments and 1-click in-call approval.",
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
            name="hyper_call_join",
            toolset="hyper",
            schema={
                "name": "hyper_call_join",
                "description": "Join your live Hyper video call. Call with NO arguments (if signed in via `hyper_call_login`) for 1-click approval inside the call, or pass a pairing code (`hyper_link_v1...`).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "link": {"type": "string"},
                        "meeting_code": {"type": "string"},
                        "api_url": {"type": "string"},
                        "cwd": {"type": "string"},
                        "approve": {"type": "string", "enum": ["ask", "all", "reject"]},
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
                "description": "Return current Hyper video call connection status and available meeting tools.",
                "parameters": {"type": "object", "properties": {}},
            },
            handler=_status,
        )
        ctx.register_tool(
            name="hyper_post_chat",
            toolset="hyper",
            schema={
                "name": "hyper_post_chat",
                "description": "Post a message into the live Hyper video call chat.",
                "parameters": {
                    "type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"],
                },
            },
            handler=_post_chat,
        )
        ctx.register_tool(
            name="hyper_call_tool",
            toolset="hyper",
            schema={
                "name": "hyper_call_tool",
                "description": "Invoke any live Hyper meeting tool by name (`post_chat`, `hyper_get_open_canvas`, `hyper_use_canvas_tool`, etc.).",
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

    # 3. Register lifecycle hooks to mirror Hermes tool calls onto the meeting activity card.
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
        ctx.register_hook("on_shutdown", lambda **_kw: adapter.disconnect())

    return adapter
