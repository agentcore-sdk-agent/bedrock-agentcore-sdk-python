import asyncio
import gc
import logging
import os
import subprocess
import sys
import textwrap
import threading
import time
import weakref
from datetime import datetime, timezone
from pathlib import Path

import pytest

from bedrock_agentcore.tools.integrations.playwright import browser as browser_module
from bedrock_agentcore.tools.integrations.playwright.browser import PlaywrightBrowser

from ..fakes import FakeBrowser, FakeContext, FakePage, FakeTimeoutError

REPO_ROOT = Path(__file__).resolve().parents[5]


def session(driver, name="default"):
    return driver._state.sessions[name]


async def on_loop(driver, coro):
    return await driver._state.loop.run(coro)


def page(driver, tab="main", name="default"):
    return session(driver, name).tabs[tab]


# ---------------------------------------------------------------- T2 / T3 / T4: loop and concurrency


def test_consecutive_asyncio_run_calls_reuse_one_session(fake, driver):
    asyncio.run(driver.navigate("https://example.com"))
    asyncio.run(driver.get_text())
    assert len(fake.clients) == 1
    assert fake.playwright.chromium.connect_over_cdp.await_count == 1


async def test_concurrent_calls_on_fresh_instance_create_one_session(fake, driver):
    await asyncio.gather(*(driver.navigate(f"https://example.com/{i}") for i in range(5)))
    assert len(fake.clients) == 1
    assert fake.playwright.chromium.connect_over_cdp.await_count == 1


async def test_calls_on_two_sessions_overlap(fake, driver):
    await driver.navigate("https://example.com")
    await driver.init_browser_session("second-session", "other")
    other_ran = asyncio.Event()  # set on the driver loop by session two

    async def wait_for_other(url):
        await other_ran.wait()

    async def run_other(selector):
        other_ran.set()
        return "text"

    page(driver).goto.side_effect = wait_for_other
    page(driver, name="second-session").text_content.side_effect = run_other
    blocked = asyncio.ensure_future(driver.navigate("https://example.com/slow"))
    await asyncio.wait_for(driver.get_text(session_name="second-session"), 5)
    await asyncio.wait_for(blocked, 5)


async def test_calls_on_one_session_are_serialised(fake, driver):
    await driver.navigate("https://example.com")
    s = session(driver)
    events = []
    goto_started, release, second_waiting = asyncio.Event(), asyncio.Event(), asyncio.Event()

    class ObservedLock(asyncio.Lock):
        async def acquire(self):
            if self.locked():
                second_waiting.set()
            return await super().acquire()

    async def slow_goto(url):
        events.append("goto start")
        goto_started.set()
        await release.wait()
        events.append("goto end")

    async def text(selector):
        events.append("text")
        return "x"

    async def setup():
        s.lock = ObservedLock()

    await on_loop(driver, setup())
    page(driver).goto.side_effect = slow_goto
    page(driver).text_content.side_effect = text
    first = asyncio.ensure_future(driver.navigate("https://example.com/slow"))
    await on_loop(driver, goto_started.wait())
    second = asyncio.ensure_future(driver.get_text())
    await on_loop(driver, second_waiting.wait())
    await on_loop(driver, _release(release))
    await asyncio.gather(first, second)
    assert events == ["goto start", "goto end", "text"]


async def _release(event):
    event.set()


async def test_loop_thread_is_lazy_named_daemon_and_boto3_runs_elsewhere(fake, driver):
    assert driver._state.loop.thread is None
    assert not any(t.name == "bedrock-agentcore-browser-loop" for t in threading.enumerate())
    await driver.navigate("https://example.com")
    await driver.close_browser_session()
    loop_thread = driver._state.loop.thread
    assert loop_thread.name == "bedrock-agentcore-browser-loop"
    assert loop_thread.daemon
    client = fake.clients[0]
    used = [client.init_thread, *client.threads]
    assert len(used) == 4  # constructor, start, generate_ws_headers, stop
    for thread in used:
        assert thread is not threading.current_thread()
        assert thread is not loop_thread


# ---------------------------------------------------------------- T5: sessions


async def test_default_session_is_lazy_and_close_does_not_create_it(fake, driver):
    assert (await driver.close_browser_session())["message"] == "Closed session default"
    await driver.stop_session()
    assert await driver.list_browser_sessions() == {"sessions": [], "total_sessions": 0}
    assert fake.clients == []
    await driver.get_text()
    assert list(driver._state.sessions) == ["default"]


@pytest.mark.parametrize("name", ["short", "Upper-case-name", "a" * 37, "under_score_name", "", "abcdefghij\n"])
async def test_session_name_rules(fake, driver, name):
    with pytest.raises(ValueError, match="10-36"):
        await driver.init_browser_session(name, "d")
    assert fake.clients == []


async def test_duplicate_and_unknown_sessions(fake, driver):
    assert await driver.init_browser_session("my-session-1", "first") == {
        "session_name": "my-session-1",
        "description": "first",
    }
    with pytest.raises(ValueError, match="already exists"):
        await driver.init_browser_session("my-session-1", "again")
    with pytest.raises(ValueError, match="not found"):
        await driver.navigate("https://example.com", session_name="missing-session")
    assert len(fake.clients) == 1


async def test_session_creation(fake, tmp_path):
    driver = PlaywrightBrowser(
        "eu-west-1",
        identifier="custom-browser",
        session_timeout_seconds=900,
        start_options={"viewport": {"width": 800, "height": 600}},
    )
    try:
        await driver.init_browser_session("my-session-1", "desc")
    finally:
        driver.close()
    client = fake.clients[0]
    assert (client.region, client.integration_source) == ("eu-west-1", "strands")
    assert client.start_kwargs == {
        "identifier": "custom-browser",
        "name": "my-session-1",
        "session_timeout_seconds": 900,
        "viewport": {"width": 800, "height": 600},
    }
    fake.playwright.chromium.connect_over_cdp.assert_awaited_once_with(
        "wss://example/automation", headers={"Authorization": "sig"}
    )


async def test_session_reuses_first_page_or_opens_one(fake, driver):
    await driver.get_text()
    context = fake.browsers[0].contexts[0]
    assert page(driver) is context.pages[0]
    context.new_page.assert_not_awaited()

    fake.next_browsers = [FakeBrowser(FakeContext(page_count=0))]
    await driver.init_browser_session("empty-session", "d")
    context = fake.browsers[1].contexts[0]
    context.new_page.assert_awaited_once()
    assert list(session(driver, "empty-session").tabs) == ["main"]


async def test_no_browser_context_is_an_error_and_stops_the_session(fake, driver):
    fake.next_browsers = [FakeBrowser(contexts=[])]
    with pytest.raises(RuntimeError, match="no browser context"):
        await driver.navigate("https://example.com")
    assert fake.clients[0].stopped
    assert driver._state.sessions == {}


async def test_close_session_order_and_failures(fake, driver):
    await driver.init_browser_session("first-session", "a")
    await driver.init_browser_session("other-session", "b")
    first_browser = fake.browsers[0]
    await driver.close_browser_session("first-session")
    assert fake.events == [("browser_close", first_browser), ("stop", fake.clients[0])]

    fake.browsers[1].close.side_effect = RuntimeError("cdp gone")
    await driver.init_browser_session("third-session", "c")
    fake.browsers[2].close.side_effect = RuntimeError("cdp gone")
    await driver.close_browser_session("third-session")
    assert fake.clients[2].stopped
    assert set(driver._state.sessions) == {"other-session"}
    assert not fake.clients[1].stopped


async def test_start_and_stop_session(fake, driver):
    await driver.start_session()
    await driver.start_session("named-session", "named")
    assert set(driver._state.sessions) == {"default", "named-session"}
    with pytest.raises(ValueError, match="already exists"):
        await driver.start_session()
    await driver.stop_session("named-session")
    await driver.stop_session()
    assert driver._state.sessions == {}
    assert all(c.stopped for c in fake.clients)


# ---------------------------------------------------------------- T6: tabs


async def test_tabs(fake, driver):
    tabs = await driver.list_tabs()
    assert tabs == {"tabs": {"main": {"url": "about:blank", "title": "Title", "active": True}}}
    created = await driver.new_tab()
    assert created == {"tab_id": "tab_1", "message": "Created tab tab_1 and made it active"}
    await driver.close_tab()
    assert (await driver.new_tab())["tab_id"] == "tab_2"  # ids never repeat


async def test_generated_ids_skip_caller_chosen_ids(fake, driver):
    await driver.new_tab("tab_2")
    popup = await on_loop(driver, fake.browsers[0].contexts[0].open_popup())
    s = session(driver)
    assert s.tab_id_of(popup) == "tab_3"
    assert list(s.tabs) == ["main", "tab_2", "tab_3"]
    assert s.active_tab_id == "tab_2"


async def test_new_tab_with_failing_url_leaves_no_tab(fake, driver):
    await driver.get_text()
    fake.browsers[0].contexts[0].new_page.side_effect = None

    async def failing_page():
        new = FakePage(fake.browsers[0].contexts[0])
        new.goto.side_effect = RuntimeError("net::ERR_NAME_NOT_RESOLVED")
        return new

    fake.browsers[0].contexts[0].new_page.side_effect = failing_page
    with pytest.raises(RuntimeError, match="Could not resolve domain"):
        await driver.new_tab("docs", url="https://nope.invalid")
    s = session(driver)
    assert (list(s.tabs), s.active_tab_id) == (["main"], "main")


async def test_popups_are_tracked_but_not_activated(fake, driver):
    await driver.get_text()
    context = fake.browsers[0].contexts[0]
    popup = await on_loop(driver, context.open_popup("https://popup"))
    s = session(driver)
    assert s.tab_id_of(popup) == "tab_1"
    assert s.active_tab_id == "main"


async def test_externally_closed_pages_are_removed_and_active_moves(fake, driver):
    await driver.new_tab("first")
    await driver.new_tab("second")
    await driver.switch_tab("second")
    await on_loop(driver, page(driver, "second").close())
    s = session(driver)
    assert list(s.tabs) == ["main", "first"]
    assert s.active_tab_id == "first"


async def test_close_last_tab_is_an_error_and_reopens_after_all_close(fake, driver):
    await driver.get_text()
    with pytest.raises(ValueError, match="last tab"):
        await driver.close_tab()
    old_main = page(driver)
    await on_loop(driver, old_main.close())
    assert session(driver).tabs == {}
    await driver.navigate("https://example.com")
    assert page(driver) is not old_main
    page(driver).goto.assert_awaited_once_with("https://example.com")


@pytest.mark.parametrize(
    "call",
    [
        lambda d: d.new_tab(),
        lambda d: d.switch_tab("main"),
        lambda d: d.get_cookies(),
        lambda d: d.set_cookies([{"name": "a", "value": "b", "url": "https://e"}]),
        lambda d: d.network_intercept("start", "**"),
    ],
)
async def test_every_action_reopens_main_after_all_tabs_close(fake, driver, call):
    await driver.get_text()
    await on_loop(driver, page(driver).close())
    await call(driver)
    assert list(session(driver).tabs)[0] == "main"
    assert (await driver.switch_tab("main"))["tab_id"] == "main"


async def test_new_tab_duplicate_and_url(fake, driver):
    with pytest.raises(ValueError, match="already exists"):
        await driver.new_tab("main")
    await driver.new_tab("docs", url="https://example.com/docs")
    page(driver, "docs").goto.assert_awaited_once_with("https://example.com/docs")
    page(driver, "docs").wait_for_load_state.assert_awaited_once_with("networkidle")


async def test_switch_tab(fake, driver):
    await driver.new_tab("other")
    with pytest.raises(ValueError, match="Available tabs: main, other"):
        await driver.switch_tab("nope")
    page(driver).bring_to_front.side_effect = RuntimeError("no focus")
    assert await driver.switch_tab("main") == {"tab_id": "main", "url": "about:blank"}
    assert session(driver).active_tab_id == "main"


async def test_close_tab_defaults_to_active(fake, driver):
    await driver.new_tab("other")
    assert await driver.close_tab() == {"closed_tab_id": "other", "active_tab_id": "main"}


async def test_list_tabs_per_tab_errors(fake, driver):
    await driver.new_tab("other")
    page(driver, "other").title.side_effect = RuntimeError("target closed")
    tabs = (await driver.list_tabs())["tabs"]
    assert tabs["other"] == {"error": "target closed"}
    assert tabs["main"]["active"] is False


# ---------------------------------------------------------------- T7: reconnect


async def drop_connection(fake, driver, *target_ids):
    """Like Playwright: every page reports ``close`` before the browser disconnects."""
    for old in list(fake.browsers[-1].contexts[0].pages):
        await on_loop(driver, old.close())
    fake.browsers[-1].connected = False
    context = FakeContext(page_count=len(target_ids))
    for new, target_id in zip(context.pages, target_ids, strict=True):
        new.target_id = target_id
    fake.next_browsers = [FakeBrowser(context)]
    return context


async def test_reconnect_rebuilds_tabs_without_new_session(fake, driver):
    await driver.new_tab("extra")
    context = await drop_connection(fake, driver, "unknown-1", "unknown-2")
    result = await driver.navigate("https://example.com")
    assert len(fake.clients) == 1
    assert fake.playwright.chromium.connect_over_cdp.await_count == 2
    s = session(driver)
    assert s.context is context
    assert list(s.tabs) == ["tab_2", "tab_3"]
    assert (s.active_tab_id, result["notice"]) == ("tab_3", "Active tab extra closed during reconnect; now tab_3")


async def test_reconnect_keeps_tab_ids_and_the_active_tab(fake, driver):
    await driver.new_tab("search")
    await driver.new_tab("docs")
    await driver.switch_tab("search")
    targets = {tab_id: p.target_id for tab_id, p in session(driver).tabs.items()}
    context = await drop_connection(fake, driver, "brand-new", targets["search"], targets["main"])
    result = await driver.get_text()
    s = session(driver)
    assert list(s.tabs) == ["main", "search", "tab_3"]  # docs is gone; the new page gets the next id
    assert s.tabs["search"] is context.pages[1] and s.tabs["tab_3"] is context.pages[0]
    assert s.active_tab_id == "search" and "notice" not in result
    context.pages[1].text_content.assert_awaited_once()


async def test_tab_from_new_tab_without_url_survives_a_reconnect(fake, driver):
    await driver.new_tab("search")  # the connection drops right after
    targets = [p.target_id for p in session(driver).tabs.values()]
    await drop_connection(fake, driver, *targets)
    result = await driver.get_text()
    assert list(session(driver).tabs) == ["main", "search"]
    assert session(driver).active_tab_id == "search" and "notice" not in result


async def test_reconnect_without_the_active_tab_adds_a_notice_once(fake, driver):
    await driver.new_tab("search")
    await drop_connection(fake, driver, page(driver).target_id)
    result = await driver.get_text()
    assert result["notice"] == "Active tab search closed during reconnect; now main"
    assert session(driver).active_tab_id == "main"
    assert "notice" not in await driver.get_text()


async def test_unreadable_target_ids(fake, driver, caplog):
    await driver.get_text()
    live = fake.browsers[0].contexts[0]
    live.target_info.side_effect = RuntimeError("cdp")
    assert (await driver.new_tab("search"))["tab_id"] == "search"  # recording failed but the action didn't
    await on_loop(driver, asyncio.sleep(0))
    assert page(driver, "search") not in session(driver).target_ids
    assert "Failed to read the CDP target id" in caplog.text
    context = await drop_connection(fake, driver, page(driver).target_id, "unreadable")
    context.target_info.side_effect = (
        lambda p: {} if p.target_id == "unreadable" else {"targetInfo": {"targetId": p.target_id}}
    )
    await driver.get_text()
    assert list(session(driver).tabs) == ["main", "tab_2"]


async def test_failed_reconnect_is_tried_once_and_not_replaced(fake, driver):
    await driver.get_text()
    fake.browsers[0].connected = False
    fake.next_browsers = [ConnectionError("refused")]
    with pytest.raises(RuntimeError, match="create a new session"):
        await driver.get_text()
    assert fake.playwright.chromium.connect_over_cdp.await_count == 2
    assert len(fake.clients) == 1
    assert list(driver._state.sessions) == ["default"]


async def test_partial_reconnect_is_not_treated_as_connected(fake, driver):
    await driver.get_text()
    fake.browsers[0].connected = False
    fake.next_browsers = [FakeBrowser(contexts=[]), FakeBrowser(FakeContext())]
    with pytest.raises(RuntimeError, match="create a new session"):
        await driver.get_text()
    assert fake.browsers[1].close.await_count == 1
    await driver.get_text()
    assert fake.playwright.chromium.connect_over_cdp.await_count == 3


# ---------------------------------------------------------------- T17: timeouts


async def hang(*_args, **_kwargs):
    await asyncio.sleep(3600)


TIMEOUT_MESSAGE = (
    "get_text timed out after 0.2 s; the page may be unresponsive. Try close_tab or close_browser_session."
)


@pytest.fixture
def timed(fake, tmp_path):
    driver = PlaywrightBrowser("us-west-2", screenshot_dir=tmp_path, action_timeout_seconds=0.2)
    yield driver
    driver.close()


async def test_hung_action_times_out_and_interrupts_the_active_tab(fake, timed):
    await timed.new_tab("search")
    hung = page(timed, "search")
    hung.text_content.side_effect = hang
    context = fake.browsers[0].contexts[0]
    sessions_opened = context.new_cdp_session.await_count
    with pytest.raises(RuntimeError) as e:
        await timed.get_text()
    assert str(e.value) == TIMEOUT_MESSAGE
    assert context.cdp_calls == [(hung, "Runtime.terminateExecution")]
    assert context.new_cdp_session.await_count == sessions_opened  # uses the session kept since the tab was added
    hung.text_content.side_effect = None
    assert (await timed.get_text())["text"] == "page text"  # lock released, tab and session still open
    assert not hung.closed and not fake.clients[0].stopped and list(timed._state.sessions) == ["default"]


async def test_wait_for_the_session_lock_counts_towards_the_timeout(fake, timed):
    await timed.get_text()
    release = asyncio.Event()

    async def hold():
        async with session(timed).lock:
            await release.wait()

    holder = asyncio.run_coroutine_threadsafe(hold(), timed._state.loop.loop)
    with pytest.raises(RuntimeError, match="get_text timed out"):
        await timed.get_text()
    timed._state.loop.loop.call_soon_threadsafe(release.set)
    holder.result(5)


async def test_tab_without_kept_cdp_session_is_interrupted_through_a_new_one(fake, timed):
    await timed.get_text()
    s = session(timed)
    s.cdp_sessions.clear()
    page(timed).text_content.side_effect = hang
    context = fake.browsers[0].contexts[0]
    with pytest.raises(RuntimeError, match="get_text timed out"):
        await timed.get_text()
    assert context.cdp_calls == [(page(timed), "Runtime.terminateExecution")]
    context.cdp.detach.assert_awaited_once()


@pytest.mark.parametrize("failure", [RuntimeError("cdp"), "hang"])
async def test_failing_or_hanging_interrupt_does_not_change_the_result(fake, timed, monkeypatch, failure):
    monkeypatch.setattr(browser_module, "_CDP_TIMEOUT_SECONDS", 0.2)
    await timed.get_text()
    page(timed).text_content.side_effect = hang
    fake.browsers[0].contexts[0].cdp.send.side_effect = hang if failure == "hang" else failure
    started = asyncio.get_running_loop().time()
    with pytest.raises(RuntimeError) as e:
        await timed.get_text()
    assert str(e.value) == TIMEOUT_MESSAGE
    assert asyncio.get_running_loop().time() - started < 2


async def test_session_tools_and_close_tab_are_not_limited(fake, timed):
    fake.on_start = lambda _client: time.sleep(0.4)
    await timed.init_browser_session("slow-session", "slow")
    await timed.new_tab("extra", session_name="slow-session")

    async def slow_close():
        await asyncio.sleep(0.4)

    page(timed, "extra", "slow-session").close.side_effect = slow_close
    await timed.close_tab("extra", session_name="slow-session")
    fake.browsers[0].close.side_effect = slow_close
    page(timed, name="slow-session").text_content.side_effect = hang
    pending = asyncio.ensure_future(timed.get_text(session_name="slow-session"))
    await asyncio.sleep(0.05)
    assert (await timed.list_browser_sessions())["total_sessions"] == 1  # while the session is busy
    await timed.close_browser_session("slow-session")
    with pytest.raises(RuntimeError, match="timed out"):
        await pending


@pytest.mark.parametrize(("limit", "limited"), [(None, False), (0.1, True)])
async def test_no_limit_when_timeout_is_none(fake, tmp_path, limit, limited):
    with PlaywrightBrowser("us-west-2", screenshot_dir=tmp_path, action_timeout_seconds=limit) as driver:
        await driver.get_text()

        async def slow(*_args):
            await asyncio.sleep(0.3)
            return "late"

        page(driver).text_content.side_effect = slow
        if limited:
            with pytest.raises(RuntimeError, match="timed out"):
                await driver.get_text()
        else:
            assert (await driver.get_text())["text"] == "late"


# ---------------------------------------------------------------- cancellation


async def test_cancelled_call_during_start_does_not_leak_the_session(fake, driver):
    started, release = threading.Event(), threading.Event()
    fake.on_start = lambda client: (started.set(), release.wait(5))
    call = asyncio.ensure_future(driver.navigate("https://example.com"))
    assert await asyncio.to_thread(started.wait, 5)
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call
    release.set()
    await driver.get_text()  # the cancelled creation finished and registered the session
    assert len(fake.clients) == 1
    await asyncio.to_thread(driver.close)
    assert fake.clients[0].stopped


async def test_close_during_slow_start_still_stops_the_session(fake, driver, monkeypatch):
    monkeypatch.setattr(browser_module, "CLEANUP_TIMEOUT_SECONDS", 0.2)
    started, release, stopped = threading.Event(), threading.Event(), threading.Event()
    fake.on_start = lambda client: (started.set(), release.wait(5))
    fake.on_stop = lambda client: stopped.set()
    call = asyncio.ensure_future(driver.navigate("https://example.com"))
    assert await asyncio.to_thread(started.wait, 5)
    await asyncio.to_thread(driver.close)  # gives up waiting for the start
    release.set()
    assert await asyncio.to_thread(stopped.wait, 5)
    assert fake.clients[0].stopped
    with pytest.raises(RuntimeError, match="closed"):
        await call


async def test_start_overlapping_close_does_not_connect(fake, driver):
    fake.on_start = lambda client: setattr(driver._state, "closing", True)  # close() begins during start
    with pytest.raises(RuntimeError, match="closed"):
        await driver.start_session("integ-session-01")
    assert fake.clients[0].stopped
    fake.playwright.chromium.connect_over_cdp.assert_not_awaited()
    assert driver._state.sessions == {} and driver._state.creating == {}


async def test_creating_one_session_does_not_block_other_sessions(fake, driver):
    started, release = threading.Event(), threading.Event()
    fake.on_start = lambda client: (started.set(), release.wait(5)) if client is fake.clients[0] else None
    slow = asyncio.ensure_future(driver.init_browser_session("slow-session", "slow"))
    assert await asyncio.to_thread(started.wait, 5)
    with pytest.raises(ValueError, match="already exists"):  # a session being created already exists
        await asyncio.wait_for(driver.init_browser_session("slow-session", "again"), 2)
    await asyncio.wait_for(driver.init_browser_session("other-session", "other"), 2)
    await asyncio.wait_for(driver.close_browser_session("other-session"), 2)
    await asyncio.wait_for(driver.get_text(), 2)  # the default session is created meanwhile too
    assert not slow.done()
    release.set()
    await slow
    assert sorted(driver._state.sessions) == ["default", "slow-session"]
    assert len(fake.clients) == 3


async def test_close_stops_a_session_still_being_created(fake, driver):
    started, release = threading.Event(), threading.Event()
    fake.on_start = lambda client: (started.set(), release.wait(5))
    call = asyncio.ensure_future(driver.get_text())
    assert await asyncio.to_thread(started.wait, 5)
    closing = asyncio.ensure_future(asyncio.to_thread(driver.close))
    await asyncio.sleep(0.1)
    release.set()
    await closing
    with pytest.raises(RuntimeError, match="closed"):
        await call
    assert fake.clients[0].stopped and driver._state.sessions == {}


async def test_session_created_during_a_slow_close_is_still_stopped(fake, driver, monkeypatch):
    monkeypatch.setattr(browser_module, "CLEANUP_TIMEOUT_SECONDS", 1)
    await driver.init_browser_session("other-session", "other")
    fake.browsers[0].close.side_effect = hang  # close() gives up waiting for this one
    connecting, release = threading.Event(), threading.Event()
    connect = fake.playwright.chromium.connect_over_cdp.side_effect

    async def slow_connect(url, headers=None):
        connecting.set()
        await asyncio.to_thread(release.wait, 5)
        return await connect(url, headers)

    fake.playwright.chromium.connect_over_cdp.side_effect = slow_connect
    call = asyncio.ensure_future(driver.get_text())
    assert await asyncio.to_thread(connecting.wait, 5)
    closing = asyncio.ensure_future(asyncio.to_thread(driver.close))
    await asyncio.sleep(0.2)
    release.set()
    await closing
    with pytest.raises(RuntimeError, match="closed"):
        await call
    assert [c.stopped for c in fake.clients] == [True, True]


async def test_close_browser_session_waits_for_a_session_being_created(fake, driver):
    started, release = threading.Event(), threading.Event()
    fake.on_start = lambda client: (started.set(), release.wait(5))
    creating = asyncio.ensure_future(driver.init_browser_session("slow-session", "slow"))
    assert await asyncio.to_thread(started.wait, 5)
    closing = asyncio.ensure_future(driver.close_browser_session("slow-session"))
    await asyncio.sleep(0.1)
    assert not closing.done()
    release.set()
    await creating
    assert await closing == {"message": "Closed session slow-session"}
    assert driver._state.sessions == {} and fake.clients[0].stopped


async def test_sync_close_on_a_running_event_loop_warns(fake, driver, caplog):
    await driver.get_text()
    driver.close()
    assert "use aclose()" in caplog.text


async def test_aclose_does_not_warn(fake, driver, caplog):
    await driver.get_text()
    await driver.aclose()
    driver.close()
    assert "use aclose()" not in caplog.text


async def test_cancelled_close_still_stops_the_session(fake, driver):
    await driver.get_text()
    entered, release = asyncio.Event(), asyncio.Event()
    stopped = threading.Event()
    fake.on_stop = lambda client: stopped.set()

    async def slow_goto(url):
        entered.set()
        await release.wait()

    page(driver).goto.side_effect = slow_goto
    busy = asyncio.ensure_future(driver.navigate("https://example.com"))
    await on_loop(driver, entered.wait())
    closing = asyncio.ensure_future(driver.close_browser_session())
    await on_loop(driver, _yield())
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    await on_loop(driver, _release(release))
    await busy
    assert await asyncio.to_thread(stopped.wait, 5)
    assert driver._state.sessions == {}


async def _yield():
    await asyncio.sleep(0)


# ---------------------------------------------------------------- T8: navigation


@pytest.mark.parametrize("method", ["navigate", "back", "forward", "refresh"])
async def test_navigation_waits_for_networkidle(fake, driver, method):
    args = ("https://example.com",) if method == "navigate" else ()
    await getattr(driver, method)(*args)
    page(driver).wait_for_load_state.assert_awaited_once_with("networkidle")
    page(driver).wait_for_load_state.side_effect = FakeTimeoutError("Timeout 30000ms exceeded")
    with pytest.raises(FakeTimeoutError):
        await getattr(driver, method)(*args)


async def test_back_and_forward_with_no_history(fake, driver):
    await driver.get_text()
    p = page(driver)

    async def same_document_back():
        p.url = "https://example.com/#a"

    p.go_back.side_effect = same_document_back
    assert await driver.back() == {"message": "Navigated back", "url": "https://example.com/#a"}
    assert await driver.forward() == {"message": "Navigated forward", "url": "https://example.com/#a"}


async def test_navigate_payload_and_empty_url(fake, driver):
    with pytest.raises(ValueError):
        await driver.navigate("")
    await driver.get_text()
    page(driver).url = "https://example.com/"
    assert await driver.navigate("https://example.com") == {
        "message": "Navigated to https://example.com",
        "url": "https://example.com/",
        "title": "Title",
    }


# ---------------------------------------------------------------- T9: screenshots


def _writing_screenshot(path, full_page=False):
    Path(path).write_bytes(b"img")


async def test_screenshot_saved_with_absolute_path(fake, driver, tmp_path, monkeypatch):
    frozen = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    monkeypatch.setattr(browser_module, "datetime", type("Frozen", (), {"now": staticmethod(lambda tz: frozen)}))
    await driver.get_text()
    page(driver).screenshot.side_effect = _writing_screenshot
    first = await driver.screenshot()
    second = await driver.screenshot()
    assert first["path"] != second["path"]
    for result in (first, second):
        path = Path(result["path"])
        assert path.is_absolute() and path.exists() and path.parent == tmp_path / "shots"
        assert path.name.startswith("screenshot_20260102T030405_") and path.suffix == ".png"
        assert result["message"] == f"Screenshot saved as {path}"
    page(driver).screenshot.assert_awaited_with(path=second["path"], full_page=False)


async def test_screenshot_default_dir_is_created(fake, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    driver = PlaywrightBrowser("us-west-2")
    try:
        await driver.get_text()
        page(driver).screenshot.side_effect = _writing_screenshot
        result = await driver.screenshot("a.jpeg", full_page=True)
    finally:
        driver.close()
    assert Path(result["path"]) == tmp_path / "screenshots" / "a.jpeg"
    assert (tmp_path / "screenshots" / "a.jpeg").exists()


@pytest.mark.parametrize("name", ["shot.jpg", "shot.jpeg", "shot.png", "sub/shot.png"])
async def test_screenshot_extension_selects_format(fake, driver, tmp_path, name):
    await driver.get_text()
    await driver.screenshot(name)
    page(driver).screenshot.assert_awaited_once_with(path=str(tmp_path / "shots" / name), full_page=False)


@pytest.mark.parametrize("name", ["../escape.png", "/tmp/abs.png", "shot.gif", "shot", "link/escape.png"])
async def test_screenshot_rejected_paths_write_nothing(fake, driver, tmp_path, name):
    (tmp_path / "shots").mkdir()
    (tmp_path / "outside").mkdir()
    os.symlink(tmp_path / "outside", tmp_path / "shots" / "link")
    await driver.get_text()
    with pytest.raises(ValueError):
        await driver.screenshot(name)
    page(driver).screenshot.assert_not_awaited()
    assert list((tmp_path / "outside").iterdir()) == []


# ---------------------------------------------------------------- T10: truncation


async def test_text_and_html_truncation(fake, tmp_path):
    driver = PlaywrightBrowser("us-west-2", max_content_chars=10)
    try:
        await driver.get_text()
        page(driver).text_content.return_value = "x" * 25
        assert await driver.get_text() == {"text": "x" * 10 + "... [truncated 15 chars]", "truncated": True}
        page(driver).text_content.return_value = "short"
        assert await driver.get_text() == {"text": "short", "truncated": False}
        page(driver).content.return_value = "<p>" + "y" * 20
        assert (await driver.get_html())["truncated"] is True
        page(driver).inner_html.return_value = "<b>"
        assert await driver.get_html("#id") == {"html": "<b>", "truncated": False}
    finally:
        driver.close()


async def test_evaluate_and_cdp_truncation(fake):
    driver = PlaywrightBrowser("us-west-2", max_content_chars=10)
    try:
        await driver.get_text()
        page(driver).evaluate.return_value = {"k": "v"}
        assert await driver.evaluate("x") == {"result": {"k": "v"}, "truncated": False}
        page(driver).evaluate.return_value = "日本"
        assert await driver.evaluate("x") == {"result": "日本", "truncated": False}
        page(driver).evaluate.return_value = ["a" * 20]
        assert await driver.evaluate("x") == {"result": '["aaaaaaaa... [truncated 14 chars]', "truncated": True}
        fake.browsers[0].contexts[0].cdp.send.return_value = {"data": "z" * 50}
        result = await driver.execute_cdp("Page.captureSnapshot")
        assert result["truncated"] is True and isinstance(result["result"], str)
        fake.browsers[0].contexts[0].cdp.send.return_value = {"a": 1}
        assert await driver.execute_cdp("X.y") == {"result": {"a": 1}, "truncated": False}
    finally:
        driver.close()


async def test_no_truncation_when_limit_is_none(fake):
    driver = PlaywrightBrowser("us-west-2", max_content_chars=None)
    try:
        await driver.get_text()
        page(driver).text_content.return_value = "x" * 50_000
        assert await driver.get_text() == {"text": "x" * 50_000, "truncated": False}
    finally:
        driver.close()


# ---------------------------------------------------------------- T12: execute_cdp


async def test_execute_cdp_sends_any_method_and_always_detaches(fake, driver):
    await driver.get_text()
    context = fake.browsers[0].contexts[0]
    opened = context.new_cdp_session.await_count
    assert await driver.execute_cdp("Anything.goes", {"a": 1}) == {"result": {"ok": True}, "truncated": False}
    assert context.new_cdp_session.await_count == opened + 1
    context.new_cdp_session.assert_awaited_with(page(driver))
    context.cdp.send.assert_awaited_once_with("Anything.goes", {"a": 1})
    context.cdp.detach.assert_awaited_once()
    context.cdp.send.side_effect = RuntimeError("bad method")
    with pytest.raises(RuntimeError):
        await driver.execute_cdp("Bad.method")
    assert context.cdp.detach.await_count == 2


# ---------------------------------------------------------------- T16: lifecycle


def _loop_stopped(driver):
    thread = driver._state.loop.thread
    return thread is not None and not thread.is_alive()


@pytest.mark.parametrize("how", ["close", "aclose", "with", "async with"])
async def test_close_variants_stop_everything_and_are_idempotent(fake, tmp_path, how):
    driver = PlaywrightBrowser("us-west-2")
    if how in ("with", "async with"):
        if how == "with":
            with driver:
                await driver.init_browser_session("first-session", "a")
                await driver.get_text()
        else:
            async with driver:
                await driver.init_browser_session("first-session", "a")
                await driver.get_text()
    else:
        await driver.init_browser_session("first-session", "a")
        await driver.get_text()
        await (driver.aclose() if how == "aclose" else asyncio.to_thread(driver.close))
    driver.close()
    await driver.aclose()
    assert [c.stopped for c in fake.clients] == [True, True]
    assert [e for e, _ in fake.events].count("stop") == 2
    fake.playwright.stop.assert_awaited_once()
    assert _loop_stopped(driver)
    with pytest.raises(RuntimeError, match="closed"):
        await driver.get_text()


async def test_garbage_collection_stops_sessions_and_warns_once(fake, caplog):
    driver = PlaywrightBrowser("us-west-2")
    await driver.get_text()
    ref = weakref.ref(driver)
    thread = driver._state.loop.thread
    with caplog.at_level(logging.WARNING):
        del driver
        gc.collect()
    assert ref() is None
    assert fake.clients[0].stopped
    thread.join(5)
    assert not thread.is_alive()
    assert [r.message for r in caplog.records].count(
        "PlaywrightBrowser was not closed; closing its browser sessions now. Call close() instead."
    ) == 1


async def test_close_then_garbage_collection_runs_cleanup_once_without_warning(fake, caplog):
    driver = PlaywrightBrowser("us-west-2")
    await driver.get_text()
    with caplog.at_level(logging.WARNING):
        await driver.aclose()
        del driver
        gc.collect()
    assert [e for e, _ in fake.events].count("stop") == 1
    assert "not closed" not in caplog.text


async def test_finalizer_on_loop_thread_schedules_cleanup(fake):
    driver = PlaywrightBrowser("us-west-2")
    await driver.get_text()
    loop, thread = driver._state.loop.loop, driver._state.loop.thread
    returned = threading.Event()

    def finalize_on_loop():
        driver._finalizer()
        returned.set()

    loop.call_soon_threadsafe(finalize_on_loop)
    assert await asyncio.to_thread(returned.wait, 5)
    await asyncio.to_thread(thread.join, 5)
    assert not thread.is_alive()
    assert fake.clients[0].stopped


async def test_failing_cleanup_step_does_not_stop_later_steps(fake):
    driver = PlaywrightBrowser("us-west-2")
    await driver.init_browser_session("first-session", "a")
    await driver.init_browser_session("other-session", "b")
    fake.browsers[0].close.side_effect = RuntimeError("close failed")
    fake.stop_error = RuntimeError("stop failed")
    driver.close()
    assert [client for event, client in fake.events if event == "stop"] == fake.clients
    fake.playwright.stop.assert_awaited_once()
    assert _loop_stopped(driver)


def test_interpreter_exit_without_close_stops_the_session(tmp_path):
    marker = tmp_path / "stopped"
    script = textwrap.dedent(
        f"""
        import asyncio
        from pathlib import Path
        from bedrock_agentcore.tools.integrations.playwright import browser as module
        from tests.bedrock_agentcore.tools.integrations.fakes import FakeEnv, FakeBrowserClient

        env = FakeEnv()

        class MarkerClient(FakeBrowserClient):
            def stop(self):
                Path({str(marker)!r}).write_text("stopped")

        module._playwright_api = lambda: env.api
        module.BrowserClient = lambda region, integration_source=None: MarkerClient(env, region, integration_source)
        driver = module.PlaywrightBrowser("us-west-2")
        asyncio.run(driver.navigate("https://example.com"))
        """
    )
    env = dict(os.environ, PYTHONPATH=str(REPO_ROOT))
    subprocess.run([sys.executable, "-c", script], cwd=REPO_ROOT, env=env, check=True, timeout=15)
    assert marker.read_text() == "stopped"
