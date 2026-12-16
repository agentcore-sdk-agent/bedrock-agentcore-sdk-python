"""Playwright driver for AgentCore Browser sessions."""

import asyncio
import functools
import inspect
import json
import logging
import os
import re
import secrets
import threading
import time
import weakref
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Literal, Optional, TypeVar, Union

from bedrock_agentcore.tools.browser_client import BrowserClient

from ._loop import LoopThread

if TYPE_CHECKING:
    from playwright.async_api import Browser, BrowserContext, CDPSession, Page, Playwright, Request, Response

logger = logging.getLogger(__name__)

T = TypeVar("T")

INSTALL_HINT = "pip install 'bedrock-agentcore[strands-agents-browser]'"
DEFAULT_SESSION = "default"
CLEANUP_TIMEOUT_SECONDS = 10.0
_CDP_TIMEOUT_SECONDS = 5.0

_SESSION_NAME_RE = re.compile(r"^[a-z0-9-]{10,36}$")
_SCREENSHOT_EXTENSIONS = (".png", ".jpg", ".jpeg")
_HTML_SELECTOR_TIMEOUT_MS = 5000
_MAX_PATTERNS = 10
_MAX_BUFFERED_ENTRIES = 200
_MAX_FIELD_CHARS = 2000
_REMEMBERED_REQUESTS = 500
_TEXTUAL_TYPES = (
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-www-form-urlencoded",
)
_NAVIGATION_ERRORS = (
    (
        "ERR_NAME_NOT_RESOLVED",
        "Could not resolve domain '{url}'. The website might not exist or a network connectivity issue.",
    ),
    ("ERR_CONNECTION_REFUSED", "Connection refused for '{url}'. The server might be down or blocking requests."),
    ("ERR_CONNECTION_TIMED_OUT", "Connection timed out for '{url}'. The server might be slow or unreachable."),
    (
        "ERR_SSL_PROTOCOL_ERROR",
        "SSL/TLS error when connecting to '{url}'. The site might have an invalid or expired certificate.",
    ),
    ("ERR_CERT_", "Certificate error when connecting to '{url}'. The site's security certificate might be invalid."),
)


def _playwright_api() -> Any:
    try:
        import playwright.async_api as api
    except ImportError as e:
        raise RuntimeError(f"Playwright is not installed. Install it with: {INSTALL_HINT}") from e
    return api


def truncate(text: str, limit: Optional[int]) -> tuple[str, bool]:
    """Cut ``text`` to ``limit`` chars with a ``... [truncated <n> chars]`` suffix."""
    if limit is None or len(text) <= limit:
        return text, False
    return f"{text[:limit]}... [truncated {len(text) - limit} chars]", True


def _serialised_result(value: Any, limit: Optional[int]) -> dict[str, Any]:
    try:
        serialised = json.dumps(value, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        value = repr(value)
        serialised = json.dumps(value, ensure_ascii=False)
    cut, truncated = truncate(serialised, limit)
    return {"result": cut if truncated else value, "truncated": truncated}


def _check_positive(**values: Optional[int]) -> None:
    for name, value in values.items():
        if value is not None and value <= 0:
            raise ValueError(f"{name} must be a positive number of milliseconds")


def _navigation_error(url: str, error: Exception) -> Exception:
    text = str(error)
    for code, message in _NAVIGATION_ERRORS:
        if code in text:
            return RuntimeError(message.format(url=url))
    return error


async def _shielded(coro: Awaitable[T]) -> T:
    """Await ``coro`` in a task that keeps running if the caller is cancelled."""
    task = asyncio.ensure_future(coro)
    task.add_done_callback(lambda t: t.cancelled() or t.exception())
    return await asyncio.shield(task)


async def _best_effort(what: str, step: Callable[[], Awaitable[Any]]) -> None:
    try:
        await step()
    except Exception as e:
        logger.warning("Failed to %s: %s", what, type(e).__name__)


# ---------------------------------------------------------------------------- network


def _is_textual(content_type: Optional[str]) -> bool:
    if not content_type:
        return False
    mime = content_type.split(";", 1)[0].strip().lower()
    return mime.startswith("text/") or mime in _TEXTUAL_TYPES or mime.endswith(("+json", "+xml"))


@dataclass
class _Body:
    """A textual body kept to ``_MAX_FIELD_CHARS``, remembering its full length."""

    text: str
    total: int

    def render(self, limit: int) -> tuple[str, bool]:
        kept = self.text[:limit]
        if len(kept) < self.total:
            return f"{kept}... [truncated {self.total - len(kept)} chars]", True
        return kept, False


@dataclass
class _Record:
    request: "Request"
    patterns: list[str]
    started_at: datetime
    started: float
    tab_id: Optional[str]
    response: Optional["Response"] = None


@dataclass
class _Capture:
    pattern: str
    capture_bodies: bool
    handler: Callable[..., Awaitable[None]]
    entries: deque = field(default_factory=deque)
    dropped: int = 0

    def add(self, entry: dict[str, Any]) -> None:
        self.entries.append(entry)
        if len(self.entries) > _MAX_BUFFERED_ENTRIES:
            self.entries.popleft()
            self.dropped += 1


async def _read_body(content_type: Optional[str], read: Callable[[], Any], size: Callable[[], Awaitable[int]]) -> Any:
    try:
        if _is_textual(content_type):
            data = read()
            if inspect.isawaitable(data):
                data = await data
            if data is None:
                return None
            text = data.decode("utf-8", errors="replace")
            return _Body(text[:_MAX_FIELD_CHARS], len(text))
        n = await size()
        return f"<binary, {n} bytes>" if n else None
    except Exception:
        return None


def _render_entry(entry: dict[str, Any], body_limit: int = _MAX_FIELD_CHARS) -> dict[str, Any]:
    rendered = dict(entry)
    for key in ("request_body", "response_body"):
        body = rendered.get(key)
        if isinstance(body, _Body):
            rendered[key], cut = body.render(body_limit)
            rendered["truncated"] = rendered["truncated"] or cut
    return rendered


class _NetworkRecorder:
    """Records requests matching ``network_intercept`` patterns for one session.

    Buffers are only changed on the driver loop, and ``take`` has no ``await``, so an entry is
    returned exactly once.
    """

    def __init__(self, session: "_Session") -> None:
        self._session = session
        self._context: Optional["BrowserContext"] = None
        self.captures: dict[str, _Capture] = {}
        self.pending: dict["Request", _Record] = {}
        self._completed: OrderedDict["Request", list[str]] = OrderedDict()

    async def attach(self, context: "BrowserContext") -> None:
        self._context = context
        context.on("request", self._on_request)
        context.on("response", self._on_response)
        context.on("requestfinished", self._on_finished)
        context.on("requestfailed", self._on_failed)
        for capture in self.captures.values():
            await context.route(capture.pattern, capture.handler)

    def _handler(self, pattern: str) -> Callable[..., Awaitable[None]]:
        async def handle(route: Any, request: "Request") -> None:
            try:
                if pattern in self.captures:
                    self._record(request, pattern)
            except Exception as e:
                logger.debug("Failed to record a request: %s", type(e).__name__)
            finally:
                await route.fallback()

        return handle

    def _tab_id(self, request: "Request") -> Optional[str]:
        try:
            return self._session.tab_id_of(request.frame.page)
        except Exception:
            return None  # service-worker requests and early navigations have no frame

    def _record(self, request: "Request", pattern: str) -> None:
        record = self.pending.get(request)
        if record is None:
            record = _Record(request, [], datetime.now(timezone.utc), time.monotonic(), self._tab_id(request))
            self.pending[request] = record
        if pattern not in record.patterns:
            record.patterns.append(pattern)

    def _on_request(self, request: "Request") -> None:
        previous = request.redirected_from
        if previous is None:
            return
        source = self.pending.get(previous)
        patterns = source.patterns if source else self._completed.get(previous, [])
        for pattern in patterns:
            if pattern in self.captures:
                self._record(request, pattern)

    def _on_response(self, response: "Response") -> None:
        record = self.pending.get(response.request)
        if record is not None:
            record.response = response

    async def _on_finished(self, request: "Request") -> None:
        await self._complete(request, None)

    async def _on_failed(self, request: "Request") -> None:
        await self._complete(request, request.failure or "request failed")

    def _entry(self, record: _Record, failure: Optional[str], response: Optional["Response"]) -> dict[str, Any]:
        request = record.request
        url, truncated = truncate(request.url, _MAX_FIELD_CHARS)
        headers = response.headers if response is not None else {}
        return {
            "method": request.method,
            "url": url,
            "resource_type": request.resource_type,
            "status": response.status if response is not None else None,
            "status_text": response.status_text if response is not None else None,
            "content_type": headers.get("content-type"),
            "tab_id": record.tab_id,
            "started_at": record.started_at.isoformat(),
            "duration_ms": round((time.monotonic() - record.started) * 1000),
            "failure": failure,
            "truncated": truncated,
        }

    async def _complete(self, request: "Request", failure: Optional[str]) -> None:
        record = self.pending.get(request)
        if record is None:
            return
        response = record.response
        if response is None and failure is None:
            try:
                response = await request.response()
            except Exception:
                response = None
        entry = self._entry(record, failure, response)
        bodies: dict[str, Any] = {"request_body": None, "response_body": None}
        if any(self.captures[p].capture_bodies for p in record.patterns if p in self.captures):
            bodies = await self._read_bodies(request, response, failure)
        if self.pending.pop(request, None) is None:
            return  # already returned by stop or a reconnect while the bodies were read
        self._completed[request] = record.patterns
        if len(self._completed) > _REMEMBERED_REQUESTS:
            self._completed.popitem(last=False)
        for pattern in record.patterns:
            capture = self.captures.get(pattern)
            if capture is not None:
                capture.add({**entry, **bodies} if capture.capture_bodies else entry)

    async def _read_bodies(
        self, request: "Request", response: Optional["Response"], failure: Optional[str]
    ) -> dict[str, Any]:
        sizes: dict[str, Any] = {}

        async def size(key: str) -> int:
            if not sizes:
                sizes.update(await request.sizes())
            return int(sizes[key])

        request_body = await _read_body(
            request.headers.get("content-type"), lambda: request.post_data_buffer, lambda: size("requestBodySize")
        )
        response_body = None
        if response is not None and failure is None:
            response_body = await _read_body(
                response.headers.get("content-type"), response.body, lambda: size("responseBodySize")
            )
        return {"request_body": request_body, "response_body": response_body}

    def _close_pending(self, failure: str, patterns: Optional[list[str]] = None) -> None:
        for request, record in list(self.pending.items()):
            for pattern in [p for p in record.patterns if patterns is None or p in patterns]:
                capture = self.captures.get(pattern)
                if capture is not None:
                    entry = self._entry(record, failure, record.response)
                    if capture.capture_bodies:
                        entry.update(request_body=None, response_body=None)
                    capture.add(entry)
                record.patterns.remove(pattern)
            if not record.patterns:
                del self.pending[request]

    def connection_lost(self) -> None:
        self._close_pending("connection lost")

    def _pending_count(self, pattern: str) -> int:
        return sum(1 for record in self.pending.values() if pattern in record.patterns)

    def _check_patterns(self, pattern: Optional[str]) -> list[str]:
        if pattern is None:
            return list(self.captures)
        if pattern not in self.captures:
            active = ", ".join(self.captures) or "none"
            raise ValueError(f"Pattern '{pattern}' is not active. Active patterns: {active}")
        return [pattern]

    def take(self, patterns: list[str], budget: Optional[int], stopping: bool) -> dict[str, Any]:
        captures: dict[str, Any] = {}
        payload = {"captures": captures}
        for pattern in patterns:
            capture = self.captures[pattern]
            left = len(capture.entries)
            captures[pattern] = {
                "requests": [],
                "pending": 0 if stopping else self._pending_count(pattern),
                "remaining": 0 if stopping else left,
                "dropped": capture.dropped + left if stopping else capture.dropped,
                "active": not stopping,
            }
        taken, full = 0, False
        for pattern in patterns:
            capture, info = self.captures[pattern], captures[pattern]
            while capture.entries and not full:
                entry = _render_entry(capture.entries[0])
                info["requests"].append(entry)
                if budget is not None and len(json.dumps(payload)) > budget:
                    full = True
                    if taken:
                        info["requests"].pop()
                        break
                    info["requests"][-1] = self._fit(payload, capture.entries[0], budget)
                capture.entries.popleft()
                taken += 1
                if stopping:
                    info["dropped"] -= 1
                else:
                    info["remaining"] -= 1
            if stopping:
                capture.entries.clear()
            capture.dropped = 0
        return payload

    @staticmethod
    def _fit(payload: dict[str, Any], entry: dict[str, Any], budget: int) -> dict[str, Any]:
        """Cut the bodies of the only returned entry until the payload fits, as far as possible."""
        limit = _MAX_FIELD_CHARS
        requests = next(info["requests"] for info in payload["captures"].values() if info["requests"])
        while True:
            rendered = _render_entry(entry, limit)
            requests[-1] = rendered
            overshoot = len(json.dumps(payload)) - budget
            if overshoot <= 0 or limit == 0 or not any(isinstance(v, _Body) for v in entry.values()):
                return rendered
            limit = max(0, limit - overshoot)

    async def start(self, pattern: Optional[str], capture_bodies: bool) -> dict[str, Any]:
        if not pattern:
            raise ValueError("pattern is required for action 'start'")
        capture = self.captures.get(pattern)
        if capture is not None:
            capture.capture_bodies = capture_bodies
        else:
            if len(self.captures) >= _MAX_PATTERNS:
                raise ValueError(f"At most {_MAX_PATTERNS} patterns can be active per session; stop one first")
            capture = _Capture(pattern, capture_bodies, self._handler(pattern))
            self.captures[pattern] = capture
            try:
                assert self._context is not None
                await self._context.route(pattern, capture.handler)
            except BaseException:
                del self.captures[pattern]
                raise
        return {"pattern": pattern, "message": f"Recording requests matching {pattern}"}

    def read(self, pattern: Optional[str], budget: Optional[int]) -> dict[str, Any]:
        return self.take(self._check_patterns(pattern), budget, stopping=False)

    async def stop(self, pattern: Optional[str], budget: Optional[int]) -> dict[str, Any]:
        patterns = self._check_patterns(pattern)
        for p in patterns:
            await self._unroute(self.captures[p])
        self._close_pending("in flight at stop", patterns)
        payload = self.take(patterns, budget, stopping=True)
        for p in patterns:
            del self.captures[p]
        return payload

    async def _unroute(self, capture: _Capture) -> None:
        context = self._context
        if context is not None:
            await _best_effort("remove a network route", lambda: context.unroute(capture.pattern, capture.handler))

    async def discard(self) -> None:
        for capture in list(self.captures.values()):
            await self._unroute(capture)
        self.captures.clear()
        self.pending.clear()


# ---------------------------------------------------------------------------- sessions


class _Session:
    """One AgentCore browser session: its CDP connection, browser context and tabs."""

    def __init__(self, name: str, description: str, client: BrowserClient) -> None:
        self.name = name
        self.description = description
        self.client = client
        self.browser: Optional["Browser"] = None
        self.context: Optional["BrowserContext"] = None
        self.tabs: dict[str, "Page"] = {}
        self.active_tab_id: Optional[str] = None
        self.lock = asyncio.Lock()
        self.closed = False
        self.network = _NetworkRecorder(self)
        self.target_ids: dict["Page", str] = {}
        self.cdp_sessions: dict["Page", "CDPSession"] = {}
        self.recording: dict["Page", asyncio.Future[Optional[str]]] = {}
        self.saved_tabs: list[tuple[str, str]] = []  # (tab id, target id) after the last action
        self.saved_active: Optional[str] = None
        self.notice: Optional[str] = None
        self._tab_counter = 0

    def tab_id_of(self, page: "Page") -> Optional[str]:
        return next((tab_id for tab_id, tab in self.tabs.items() if tab is page), None)

    def new_tab_id(self) -> str:
        self._tab_counter += 1
        while f"tab_{self._tab_counter}" in self.tabs:  # skip ids the caller chose
            self._tab_counter += 1
        return f"tab_{self._tab_counter}"

    def track(self, page: "Page", tab_id: Optional[str] = None, activate: bool = False) -> str:
        """Register ``page`` as a tab (idempotent; a given ``tab_id`` renames an existing entry)."""
        existing = self.tab_id_of(page)
        if existing is None:
            tab_id = tab_id or self.new_tab_id()
            self.tabs[tab_id] = page
            page.on("close", lambda *_: self.untrack(page))
        elif tab_id and tab_id != existing:
            self.tabs[tab_id] = self.tabs.pop(existing)
            if self.active_tab_id == existing:
                self.active_tab_id = tab_id
        else:
            tab_id = existing
        if activate:
            self.active_tab_id = tab_id
        return tab_id

    def untrack(self, page: "Page") -> None:
        tab_id = self.tab_id_of(page)
        if tab_id is None:
            return
        del self.tabs[tab_id]
        self.target_ids.pop(page, None)
        self.cdp_sessions.pop(page, None)
        self.recording.pop(page, None)
        if self.active_tab_id == tab_id:
            self.active_tab_id = next(reversed(self.tabs), None)

    async def record_target(self, page: "Page") -> Optional[str]:
        """Read the tab's CDP target id once, however many callers wait for it."""
        task = self.recording.get(page)
        if task is None:
            task = self.recording[page] = asyncio.ensure_future(self._read_target(page))
        return await asyncio.shield(task)

    async def _read_target(self, page: "Page") -> Optional[str]:
        """Read the tab's CDP target id (R14), keeping the CDP session to interrupt the tab later (R21)."""
        assert self.context is not None
        try:
            cdp = await asyncio.wait_for(self.context.new_cdp_session(page), _CDP_TIMEOUT_SECONDS)
            info = await asyncio.wait_for(cdp.send("Target.getTargetInfo"), _CDP_TIMEOUT_SECONDS)
            target_id: str = info["targetInfo"]["targetId"]
        except Exception as e:
            logger.warning("Failed to read the CDP target id of a tab in session %s: %s", self.name, type(e).__name__)
            return None
        self.target_ids[page] = target_id
        self.cdp_sessions[page] = cdp
        tab_id = self.tab_id_of(page)
        if tab_id is not None and all(tid != tab_id for tid, _ in self.saved_tabs):
            # Recorded after its action saved the tabs; only add it, as other pages may be closing in a drop.
            self.saved_tabs.append((tab_id, target_id))
        return target_id

    def save_tabs(self) -> None:
        """Remember tab ids by target id; pages already report ``close`` while a dropped connection still looks up."""
        if self.browser is not None and self.browser.is_connected():
            self.saved_tabs = [(tid, self.target_ids[p]) for tid, p in self.tabs.items() if p in self.target_ids]
            self.saved_active = self.active_tab_id

    async def interrupt(self) -> None:
        """Best-effort ``Runtime.terminateExecution`` on the active tab, limited to 5 s (R21)."""
        page = self.tabs.get(self.active_tab_id or "")
        if page is None or self.context is None or self.closed:
            return
        context, kept = self.context, self.cdp_sessions.get(page)

        async def terminate() -> None:
            # A CDP session attached after the page hung can't reach it, so prefer the one kept from R14.
            cdp = kept or await context.new_cdp_session(page)
            try:
                await cdp.send("Runtime.terminateExecution")
            finally:
                if cdp is not kept:
                    await _best_effort("detach a CDP session", lambda: asyncio.wait_for(cdp.detach(), 5))

        await _best_effort(
            "stop the script of the active tab", lambda: asyncio.wait_for(terminate(), _CDP_TIMEOUT_SECONDS)
        )

    async def connect(self, playwright: "Playwright") -> None:
        url, headers = await asyncio.to_thread(self.client.generate_ws_headers)
        browser = await playwright.chromium.connect_over_cdp(url, headers=headers)
        try:
            await self._attach(browser)
        except BaseException:
            await _best_effort(f"close the browser of session {self.name}", browser.close)
            raise
        self.browser = browser

    async def _attach(self, browser: "Browser") -> None:
        if not browser.contexts:
            raise RuntimeError("The AgentCore browser session has no browser context")
        context = browser.contexts[0]
        self.context = context
        self.tabs, self.active_tab_id = {}, None
        self.target_ids, self.cdp_sessions, self.recording = {}, {}, {}
        pages = list(context.pages) or [await context.new_page()]
        saved = {target_id: tab_id for tab_id, target_id in self.saved_tabs}
        matched: dict[str, "Page"] = {}
        for page in pages:
            target_id = await self.record_target(page)
            if target_id in saved:
                matched[saved[target_id]] = page
        for tab_id, _ in self.saved_tabs:  # tabs keep their ids and order across a reconnect (R13)
            if tab_id in matched:
                self.track(matched[tab_id], tab_id)
        for page in pages:
            self.track(page, "main" if not self.saved_tabs and not self.tabs else None)
        previous = self.saved_active
        if previous is None:
            self.active_tab_id = "main" if "main" in self.tabs else next(reversed(self.tabs))
        elif previous in self.tabs:
            self.active_tab_id = previous
        else:
            self.active_tab_id = next(reversed(self.tabs))
            self.notice = f"Active tab {previous} closed during reconnect; now {self.active_tab_id}"

        def on_page(page: "Page") -> None:
            self.track(page)

        async def record(page: "Page") -> None:
            await self.record_target(page)

        context.on("page", on_page)  # synchronous, so the tab exists before new_page() returns
        context.on("page", record)
        await self.network.attach(context)

    async def ensure_connected(self, playwright: "Playwright") -> None:
        """Reconnect once to the same AgentCore session if the CDP connection dropped (R13)."""
        if self.browser is not None and self.browser.is_connected():
            return
        self.network.connection_lost()
        try:
            await self.connect(playwright)
        except Exception as e:
            raise RuntimeError(
                f"Browser session '{self.name}' lost its connection and could not reconnect "
                f"({type(e).__name__}). Close it with close_browser_session and create a new session."
            ) from e

    async def active_page(self) -> "Page":
        if not self.tabs:
            assert self.context is not None
            page = await self.context.new_page()
            self.track(page, "main", activate=True)
            await self.record_target(page)
        if self.active_tab_id not in self.tabs:
            self.active_tab_id = next(reversed(self.tabs))
        return self.tabs[self.active_tab_id]

    async def close(self) -> None:
        """Close the Playwright browser; the caller stops the AgentCore session afterwards."""
        self.closed = True
        await self.network.discard()
        browser = self.browser
        if browser is not None:
            await _best_effort(f"close the browser of session {self.name}", browser.close)


def _stop_client(session: _Session) -> None:
    try:
        session.client.stop()
    except Exception as e:
        logger.warning("Failed to stop AgentCore browser session %s: %s", session.name, type(e).__name__)


class _DriverState:
    """Everything cleanup needs; it holds no reference to the driver, so GC can collect it."""

    def __init__(self) -> None:
        self.loop = LoopThread()
        self.sessions: dict[str, _Session] = {}
        self.registry_lock = asyncio.Lock()
        self.creating: dict[str, asyncio.Future[_Session]] = {}
        self.playwright_lock = asyncio.Lock()
        self.playwright: Optional["Playwright"] = None
        self.closed_explicitly = False
        self.closing = False
        self._cleanup_task: Optional[asyncio.Task[None]] = None
        self._cleanup_lock = threading.Lock()
        self._cleaned = False

    async def get_playwright(self) -> "Playwright":
        async with self.playwright_lock:
            if self.playwright is None:
                self.playwright = await _playwright_api().async_playwright().start()
            return self.playwright

    async def _close_all(self) -> list[_Session]:
        async with self.registry_lock:
            sessions = list(self.sessions.values())
            self.sessions.clear()
            creating = list(self.creating.values())
        await asyncio.gather(*creating, return_exceptions=True)  # their owners stop them
        for session in sessions:
            await _best_effort(f"close session {session.name}", session.close)
        playwright, self.playwright = self.playwright, None
        if playwright is not None:
            await _best_effort("stop Playwright", playwright.stop)
        return sessions

    async def _cleanup_on_loop(self) -> None:
        for session in await self._close_all():
            await _best_effort("stop a browser session", functools.partial(asyncio.to_thread, _stop_client, session))

    def __call__(self) -> None:
        """Run cleanup at most once: from ``close()``, garbage collection or interpreter exit."""
        with self._cleanup_lock:
            if self._cleaned:
                return
            self._cleaned = True
        self.closing = True
        if not self.closed_explicitly:
            logger.warning("PlaywrightBrowser was not closed; closing its browser sessions now. Call close() instead.")
        loop = self.loop.loop
        if loop is None:
            self.loop.stop(0)
            return
        if self.loop.in_loop_thread():
            self._cleanup_task = loop.create_task(self._cleanup_on_loop())
            self._cleanup_task.add_done_callback(lambda _: self.loop.stop(0))
            return
        deadline = time.monotonic() + CLEANUP_TIMEOUT_SECONDS
        sessions = list(self.sessions.values())
        try:
            future = asyncio.run_coroutine_threadsafe(self._close_all(), loop)
            sessions = future.result(timeout=CLEANUP_TIMEOUT_SECONDS)
        except Exception as e:
            logger.warning("Failed to close browser sessions: %s", type(e).__name__)
        # Stopped on this thread: at interpreter exit the loop's executor no longer accepts work.
        for session in sessions:
            _stop_client(session)
        self.loop.stop(max(0.0, deadline - time.monotonic()))


# ---------------------------------------------------------------------------- driver


class PlaywrightBrowser:
    """Drives AgentCore Browser sessions with Playwright, one async method per browser action.

    All Playwright objects live on a private event loop thread, so the methods can be awaited
    from any event loop. Methods return a JSON-serialisable payload and raise on failure.
    """

    def __init__(
        self,
        region: str,
        *,
        identifier: str = "aws.browser.v1",
        session_timeout_seconds: int = 3600,
        start_options: Optional[dict[str, Any]] = None,
        max_content_chars: Optional[int] = 20_000,
        screenshot_dir: Union[str, "os.PathLike[str]"] = "screenshots",
        action_timeout_seconds: Optional[float] = 120,
    ) -> None:
        """Create the driver. Nothing starts until the first action.

        Args:
            region: AWS region of the AgentCore Browser.
            identifier: Browser identifier passed to ``BrowserClient.start``.
            session_timeout_seconds: AgentCore session timeout.
            start_options: Extra keyword arguments for ``BrowserClient.start`` (viewport, proxy, ...).
            max_content_chars: Limit for text returned by content tools; ``None`` disables it.
            screenshot_dir: Directory screenshots are saved to, relative to the working directory.
            action_timeout_seconds: Time limit for each browser action; ``None`` disables it.
        """
        self.region = region
        self.identifier = identifier
        self.session_timeout_seconds = session_timeout_seconds
        self.start_options = dict(start_options or {})
        self.max_content_chars = max_content_chars
        self.screenshot_dir = Path(os.path.abspath(screenshot_dir))
        self.action_timeout_seconds = action_timeout_seconds
        self._state = _DriverState()
        self._finalizer = weakref.finalize(self, self._state)

    # -- lifecycle

    def close(self) -> None:
        """Close every session, stop Playwright and the loop thread. Idempotent."""
        state = self._state
        if self._finalizer.alive and state.loop.loop is not None and not state.loop.in_loop_thread():
            try:
                asyncio.get_running_loop()
                logger.warning("close() blocks the running event loop while it waits; use aclose() or 'async with'.")
            except RuntimeError:
                pass  # no event loop on this thread
        state.closed_explicitly = True
        self._finalizer()

    async def aclose(self) -> None:
        """Async version of :meth:`close`."""
        if self._state.loop.in_loop_thread():
            self.close()
        else:
            await asyncio.to_thread(self.close)

    def __enter__(self) -> "PlaywrightBrowser":
        """Return the driver."""
        return self

    def __exit__(self, *exc: Any) -> None:
        """Close the driver."""
        self.close()

    async def __aenter__(self) -> "PlaywrightBrowser":
        """Return the driver."""
        return self

    async def __aexit__(self, *exc: Any) -> None:
        """Close the driver."""
        await self.aclose()

    # -- internals

    async def _create_session(self, name: str, description: str) -> _Session:
        state = self._state
        playwright = await state.get_playwright()
        client = await asyncio.to_thread(BrowserClient, self.region, integration_source="strands")
        session = _Session(name, description, client)

        def start() -> None:
            client.start(
                identifier=self.identifier,
                name=name,
                session_timeout_seconds=self.session_timeout_seconds,
                **self.start_options,
            )
            if state.closing:  # close() began during this start; stop it instead of connecting
                _stop_client(session)
                raise RuntimeError("The browser tools have been closed")

        try:
            await asyncio.to_thread(start)
            await session.connect(playwright)
        except BaseException:
            await session.close()
            await asyncio.to_thread(_stop_client, session)
            raise
        return session

    async def _register(self, name: str, description: str, must_be_new: bool) -> _Session:
        """Create and register a session. Shielded, so a cancelled caller can't leak an AgentCore session."""
        state = self._state

        async def create() -> _Session:
            async with state.registry_lock:
                if state.closing:
                    raise RuntimeError("The browser tools have been closed")
                session = state.sessions.get(name)
                pending = state.creating.get(name)
                if must_be_new and (session is not None or pending is not None):
                    raise ValueError(f"Session '{name}' already exists")
                if session is not None:
                    return session
                if pending is None:
                    task = state.creating[name] = asyncio.ensure_future(self._create_session(name, description))
            if pending is not None:  # another call is creating it; don't hold the lock meanwhile
                return await pending
            try:
                session = await task
            finally:
                del state.creating[name]
            if self._state.closing:  # close() began during the creation; it may not wait for this session
                await session.close()
                await asyncio.to_thread(_stop_client, session)
                raise RuntimeError("The browser tools have been closed")
            state.sessions[name] = session
            return session

        return await _shielded(create())

    async def _session(self, session_name: Optional[str]) -> _Session:
        name = session_name or DEFAULT_SESSION
        if self._state.closing:
            raise RuntimeError("The browser tools have been closed")
        session = self._state.sessions.get(name)
        if session is not None:
            return session
        if name != DEFAULT_SESSION:
            raise ValueError(f"Session '{name}' not found. Create it with init_browser_session.")
        return await self._register(name, "Default session", must_be_new=False)

    async def _on_loop(self, coro: Any) -> Any:
        return await self._state.loop.run(coro)

    async def _act(
        self,
        session_name: Optional[str],
        action: Callable[[_Session], Awaitable[dict[str, Any]]],
        *,
        tool: Optional[str],
    ) -> dict[str, Any]:
        """Run ``action`` under the session lock; ``tool`` names it for the R21 time limit (``None``: no limit)."""
        session: Optional[_Session] = None

        async def run() -> dict[str, Any]:
            nonlocal session
            session = await self._session(session_name)
            async with session.lock:
                if session.closed:
                    raise RuntimeError(f"Session '{session.name}' was closed")
                try:
                    await session.ensure_connected(await self._state.get_playwright())
                    if not session.tabs:  # R14: after every tab closed, the next action opens a new main page
                        await session.active_page()
                    payload = await action(session)
                finally:
                    session.save_tabs()
                if session.notice:
                    payload["notice"], session.notice = session.notice, None
                return payload

        async def limited() -> dict[str, Any]:
            timeout = self.action_timeout_seconds if tool else None
            try:
                return await asyncio.wait_for(run(), timeout)
            except asyncio.TimeoutError:
                if session is not None:
                    await session.interrupt()
                raise RuntimeError(
                    f"{tool} timed out after {timeout:g} s; the page may be unresponsive. "
                    "Try close_tab or close_browser_session."
                ) from None

        return await self._state.loop.run(limited())

    async def _act_on_page(
        self, session_name: Optional[str], action: Callable[["Page"], Awaitable[dict[str, Any]]], *, tool: str
    ) -> dict[str, Any]:
        async def run(session: _Session) -> dict[str, Any]:
            return await action(await session.active_page())

        return await self._act(session_name, run, tool=tool)

    # -- sessions

    async def start_session(self, session_name: Optional[str] = None, description: str = "Default session") -> None:
        """Start a session; ``None`` starts the default session. An existing name is an error."""
        name = session_name or DEFAULT_SESSION
        if name != DEFAULT_SESSION and not _SESSION_NAME_RE.fullmatch(name):
            raise ValueError("session_name must be 10-36 characters of lowercase letters, digits and hyphens")

        await self._on_loop(self._register(name, description, must_be_new=True))

    async def init_browser_session(self, session_name: str, description: str) -> dict[str, Any]:
        """Create a named session."""
        if not _SESSION_NAME_RE.fullmatch(session_name or ""):
            raise ValueError("session_name must be 10-36 characters of lowercase letters, digits and hyphens")
        await self.start_session(session_name, description)
        return {"session_name": session_name, "description": description}

    async def list_browser_sessions(self) -> dict[str, Any]:
        """List open sessions without creating any."""

        async def run() -> list[dict[str, Any]]:
            return [
                {
                    "session_name": s.name,
                    "description": s.description,
                    "tab_count": len(s.tabs),
                    "active_tab_id": s.active_tab_id,
                }
                for s in self._state.sessions.values()
            ]

        sessions = await self._on_loop(run())
        return {"sessions": sessions, "total_sessions": len(sessions)}

    async def close_browser_session(self, session_name: Optional[str] = None) -> dict[str, Any]:
        """Close one session and stop its AgentCore session; a missing session is not an error."""
        name = session_name or DEFAULT_SESSION

        state = self._state

        async def run() -> None:
            creating = state.creating.get(name)
            if creating is not None:  # close it once it exists
                await asyncio.gather(creating, return_exceptions=True)
            session = state.sessions.get(name)
            if session is None:
                return
            async with session.lock:  # still registered while waiting, so close() can find it
                async with state.registry_lock:
                    if state.sessions.get(name) is not session:
                        return
                    del state.sessions[name]
                try:
                    await session.close()
                finally:
                    await asyncio.to_thread(_stop_client, session)

        await self._on_loop(_shielded(run()))
        return {"message": f"Closed session {name}"}

    async def stop_session(self, session_name: Optional[str] = None) -> None:
        """Close one session; ``None`` closes the default session."""
        await self.close_browser_session(session_name)

    # -- navigation

    async def _goto(self, page: "Page", url: str) -> dict[str, Any]:
        try:
            await page.goto(url)
            await page.wait_for_load_state("networkidle")
        except Exception as e:
            error = _navigation_error(url, e)
            if error is e:
                raise
            raise error from e
        return {"message": f"Navigated to {url}", "url": page.url, "title": await page.title()}

    async def navigate(self, url: str, session_name: Optional[str] = None) -> dict[str, Any]:
        """Open ``url`` in the active tab and wait for the network to go idle."""
        if not url:
            raise ValueError("url must not be empty")
        return await self._act_on_page(session_name, lambda page: self._goto(page, url), tool="navigate")

    async def _history(
        self, session_name: Optional[str], direction: Literal["back", "forward", "refresh"]
    ) -> dict[str, Any]:
        async def run(page: "Page") -> dict[str, Any]:
            if direction == "back":
                await page.go_back()
                message = "Navigated back"
            elif direction == "forward":
                await page.go_forward()
                message = "Navigated forward"
            else:
                await page.reload()
                message = "Page refreshed"
            await page.wait_for_load_state("networkidle")
            return {"message": message, "url": page.url}

        return await self._act_on_page(session_name, run, tool=direction)

    async def back(self, session_name: Optional[str] = None) -> dict[str, Any]:
        """Go back in history; without history this does nothing."""
        return await self._history(session_name, "back")

    async def forward(self, session_name: Optional[str] = None) -> dict[str, Any]:
        """Go forward in history; without history this does nothing."""
        return await self._history(session_name, "forward")

    async def refresh(self, session_name: Optional[str] = None) -> dict[str, Any]:
        """Reload the active tab."""
        return await self._history(session_name, "refresh")

    # -- interaction

    async def click(self, selector: str, timeout: Optional[int] = None, session_name: Optional[str] = None) -> Any:
        """Click the element matching ``selector``."""
        _check_positive(timeout=timeout)
        kwargs: dict[str, Any] = {"timeout": timeout} if timeout is not None else {}

        async def run(page: "Page") -> dict[str, Any]:
            await page.click(selector, **kwargs)
            return {"message": f"Clicked element: {selector}"}

        return await self._act_on_page(session_name, run, tool="click")

    async def type(
        self,
        selector: str,
        text: str,
        clear: bool = True,
        delay: Optional[int] = None,
        timeout: Optional[int] = None,
        session_name: Optional[str] = None,
    ) -> dict[str, Any]:
        """Type ``text`` into the element matching ``selector``."""
        _check_positive(delay=delay, timeout=timeout)
        timeout_kwargs: dict[str, Any] = {"timeout": timeout} if timeout is not None else {}

        async def run(page: "Page") -> dict[str, Any]:
            if clear and delay is None:
                await page.fill(selector, text, **timeout_kwargs)
            else:
                if clear:
                    await page.fill(selector, "", **timeout_kwargs)
                kwargs = dict(timeout_kwargs, **({"delay": delay} if delay is not None else {}))
                await page.locator(selector).press_sequentially(text, **kwargs)
            return {"message": f"Typed text into {selector}"}

        return await self._act_on_page(session_name, run, tool="type")

    async def press_key(self, key: str, session_name: Optional[str] = None) -> dict[str, Any]:
        """Press a keyboard key, e.g. ``Enter``."""

        async def run(page: "Page") -> dict[str, Any]:
            await page.keyboard.press(key)
            return {"message": f"Pressed key: {key}"}

        return await self._act_on_page(session_name, run, tool="press_key")

    # -- content

    async def get_text(self, selector: Optional[str] = None, session_name: Optional[str] = None) -> dict[str, Any]:
        """Return the text content of ``selector``, or of the page body."""

        async def run(page: "Page") -> dict[str, Any]:
            text, truncated = truncate(await page.text_content(selector or "body") or "", self.max_content_chars)
            return {"text": text, "truncated": truncated}

        return await self._act_on_page(session_name, run, tool="get_text")

    async def get_html(self, selector: Optional[str] = None, session_name: Optional[str] = None) -> dict[str, Any]:
        """Return the page HTML, or the inner HTML of ``selector``."""

        async def run(page: "Page") -> dict[str, Any]:
            if selector is None:
                html = await page.content()
            else:
                try:
                    await page.wait_for_selector(selector, timeout=_HTML_SELECTOR_TIMEOUT_MS)
                except _playwright_api().TimeoutError as e:
                    raise RuntimeError(
                        f"Element with selector '{selector}' not found on the page. "
                        "Please verify the selector is correct."
                    ) from e
                html = await page.inner_html(selector)
            html, truncated = truncate(html, self.max_content_chars)
            return {"html": html, "truncated": truncated}

        return await self._act_on_page(session_name, run, tool="get_html")

    def _screenshot_path(self, path: Optional[str]) -> Path:
        if path is None:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
            relative = Path(f"screenshot_{stamp}_{secrets.token_hex(4)}.png")
        else:
            relative = Path(path)
            if not path or relative.is_absolute() or relative.anchor or ".." in relative.parts:
                raise ValueError("path must be a relative path inside the screenshot directory, without '..'")
            if relative.suffix.lower() not in _SCREENSHOT_EXTENSIONS:
                raise ValueError("path must end in .png, .jpg or .jpeg")
        base = self.screenshot_dir.resolve()
        target = (base / relative).resolve()
        if not target.is_relative_to(base) or target == base:
            raise ValueError("path must resolve inside the screenshot directory")
        return target

    async def screenshot(
        self, path: Optional[str] = None, full_page: bool = False, session_name: Optional[str] = None
    ) -> dict[str, Any]:
        """Save a screenshot of the active tab under ``screenshot_dir``; the image is never returned."""
        target = self._screenshot_path(path)

        async def run(page: "Page") -> dict[str, Any]:
            target.parent.mkdir(parents=True, exist_ok=True)
            await page.screenshot(path=str(target), full_page=full_page)
            return {"message": f"Screenshot saved as {target}", "path": str(target)}

        return await self._act_on_page(session_name, run, tool="screenshot")

    async def evaluate(self, script: str, arg: Any = None, session_name: Optional[str] = None) -> dict[str, Any]:
        """Evaluate JavaScript in the active tab and return its result."""

        async def run(page: "Page") -> dict[str, Any]:
            wrapped = False
            try:
                result = await (page.evaluate(script) if arg is None else page.evaluate(script, arg))
            except Exception as e:
                if "Illegal return statement" not in str(e):
                    raise
                result = await page.evaluate(f"(function() {{\n{script}\n}})()")
                wrapped = True
            payload = _serialised_result(result, self.max_content_chars)
            if wrapped:
                payload["wrapped"] = True
            return payload

        return await self._act_on_page(session_name, run, tool="evaluate")

    # -- tabs

    async def new_tab(
        self, tab_id: Optional[str] = None, url: Optional[str] = None, session_name: Optional[str] = None
    ) -> dict[str, Any]:
        """Open a tab, make it active and optionally navigate it."""

        async def run(session: _Session) -> dict[str, Any]:
            if tab_id is not None and tab_id in session.tabs:
                raise ValueError(f"Tab '{tab_id}' already exists")
            assert session.context is not None
            previous = session.active_tab_id
            page = await session.context.new_page()
            new_id = session.track(page, tab_id, activate=True)
            await session.record_target(page)  # so a drop right after this call keeps the id
            if url:
                try:
                    await self._goto(page, url)
                except BaseException:
                    await _best_effort("close a tab", page.close)
                    session.untrack(page)
                    if previous in session.tabs:
                        session.active_tab_id = previous
                    raise
            return {"tab_id": new_id, "message": f"Created tab {new_id} and made it active"}

        return await self._act(session_name, run, tool="new_tab")

    async def switch_tab(self, tab_id: str, session_name: Optional[str] = None) -> dict[str, Any]:
        """Make ``tab_id`` the active tab."""

        async def run(session: _Session) -> dict[str, Any]:
            page = session.tabs.get(tab_id)
            if page is None:
                raise ValueError(f"Tab '{tab_id}' not found. Available tabs: {', '.join(session.tabs)}")
            session.active_tab_id = tab_id
            try:
                await page.bring_to_front()
            except Exception as e:
                logger.warning("bring_to_front failed for tab %s: %s", tab_id, type(e).__name__)
            return {"tab_id": tab_id, "url": page.url}

        return await self._act(session_name, run, tool="switch_tab")

    async def close_tab(self, tab_id: Optional[str] = None, session_name: Optional[str] = None) -> dict[str, Any]:
        """Close ``tab_id`` (default: the active tab)."""

        async def run(session: _Session) -> dict[str, Any]:
            await session.active_page()
            closing = tab_id or session.active_tab_id
            page = session.tabs.get(closing) if closing else None
            if page is None:
                raise ValueError(f"Tab '{closing}' not found. Available tabs: {', '.join(session.tabs)}")
            if len(session.tabs) == 1:
                raise ValueError("Cannot close the last tab; close the session instead")
            await page.close()
            session.untrack(page)
            return {"closed_tab_id": closing, "active_tab_id": session.active_tab_id}

        return await self._act(session_name, run, tool=None)

    async def list_tabs(self, session_name: Optional[str] = None) -> dict[str, Any]:
        """List the session's tabs."""

        async def run(session: _Session) -> dict[str, Any]:
            await session.active_page()
            tabs: dict[str, Any] = {}
            for tid, page in list(session.tabs.items()):
                try:
                    tabs[tid] = {"url": page.url, "title": await page.title(), "active": tid == session.active_tab_id}
                except Exception as e:
                    tabs[tid] = {"error": str(e)}
            return {"tabs": tabs}

        return await self._act(session_name, run, tool="list_tabs")

    # -- cookies

    async def get_cookies(self, urls: Optional[list[str]] = None, session_name: Optional[str] = None) -> Any:
        """Return the session's cookies, optionally only those for ``urls``."""

        async def run(session: _Session) -> dict[str, Any]:
            assert session.context is not None
            cookies = await (session.context.cookies(urls) if urls else session.context.cookies())
            return {"cookies": cookies}

        return await self._act(session_name, run, tool="get_cookies")

    async def set_cookies(self, cookies: list[dict[str, Any]], session_name: Optional[str] = None) -> dict[str, Any]:
        """Add cookies to the session."""
        if not cookies:
            raise ValueError("cookies must not be empty")

        async def run(session: _Session) -> dict[str, Any]:
            assert session.context is not None
            await session.context.add_cookies(cookies)  # type: ignore[arg-type]
            return {"message": f"Set {len(cookies)} cookies"}

        return await self._act(session_name, run, tool="set_cookies")

    # -- network and CDP

    async def network_intercept(
        self,
        action: Literal["start", "read", "stop"] = "start",
        pattern: Optional[str] = None,
        capture_bodies: bool = False,
        session_name: Optional[str] = None,
    ) -> dict[str, Any]:
        """Record requests matching a URL glob (``start``), return them (``read``) or stop (``stop``)."""
        if action not in ("start", "read", "stop"):
            raise ValueError("action must be 'start', 'read' or 'stop'")

        async def run(session: _Session) -> dict[str, Any]:
            network = session.network
            if action == "start":
                return await network.start(pattern, capture_bodies)
            if action == "read":
                return network.read(pattern, self.max_content_chars)
            return await network.stop(pattern, self.max_content_chars)

        return await self._act(session_name, run, tool="network_intercept")

    async def execute_cdp(
        self, method: str, params: Optional[dict[str, Any]] = None, session_name: Optional[str] = None
    ) -> dict[str, Any]:
        """Send a Chrome DevTools Protocol command for the active tab."""

        async def run(session: _Session) -> dict[str, Any]:
            assert session.context is not None
            cdp = await session.context.new_cdp_session(await session.active_page())
            try:
                result = await cdp.send(method, params or {})
            finally:
                await _best_effort("detach a CDP session", lambda: asyncio.wait_for(cdp.detach(), 5))
            return _serialised_result(result, self.max_content_chars)

        return await self._act(session_name, run, tool="execute_cdp")
