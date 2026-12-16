"""The long-lived event loop thread that owns every Playwright object."""

import asyncio
import logging
import threading
from typing import Any, Coroutine, Optional, TypeVar

logger = logging.getLogger(__name__)

THREAD_NAME = "bedrock-agentcore-browser-loop"

T = TypeVar("T")


def _run_forever(loop: asyncio.AbstractEventLoop) -> None:
    try:
        loop.run_forever()
        tasks = asyncio.all_tasks(loop)
        for task in tasks:
            task.cancel()
        if tasks:
            loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
    finally:
        loop.close()


class LoopThread:
    """A daemon thread running one event loop, started on first use."""

    def __init__(self) -> None:
        """Create the thread holder; nothing is started yet."""
        self._lock = threading.Lock()
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.thread: Optional[threading.Thread] = None
        self._stopped = False

    def _ensure_started(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._stopped:
                raise RuntimeError("The browser tools have been closed")
            if self.loop is None:
                loop = asyncio.new_event_loop()
                thread = threading.Thread(target=_run_forever, args=(loop,), name=THREAD_NAME, daemon=True)
                thread.start()
                self.loop, self.thread = loop, thread
            return self.loop

    def in_loop_thread(self) -> bool:
        """Whether the caller is running on the loop thread."""
        return self.thread is not None and threading.current_thread() is self.thread

    async def run(self, coro: Coroutine[Any, Any, T]) -> T:
        """Run ``coro`` on the loop and await its result from any event loop."""
        try:
            loop = self._ensure_started()
        except BaseException:
            coro.close()
            raise
        if self.in_loop_thread():
            return await coro
        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(self._guard(coro), loop))

    async def _guard(self, coro: Coroutine[Any, Any, T]) -> T:
        try:
            return await coro
        except asyncio.CancelledError:
            if self._stopped:  # cancelled by shutdown, not by the caller
                raise RuntimeError("The browser tools have been closed") from None
            raise

    def stop(self, timeout: float) -> None:
        """Stop the loop and, unless called from the loop thread, join the thread."""
        with self._lock:
            self._stopped = True
            loop, thread = self.loop, self.thread
        if loop is None or thread is None:
            return
        try:
            loop.call_soon_threadsafe(loop.stop)
        except RuntimeError:
            return  # loop already closed
        if threading.current_thread() is not thread:
            thread.join(timeout)
            if thread.is_alive():
                logger.warning("Browser event loop thread did not stop within %.0f s", timeout)
