"""The heartbeat waits, whatever a test made of ``asyncio.sleep``."""

from __future__ import annotations

import asyncio
import time

from bankai.web import loop_watch


def test_the_heartbeat_lets_the_loop_run_with_sleep_replaced(monkeypatch) -> None:
    async def no_sleep(_seconds: float) -> None:
        return None

    async def go() -> float:
        monkeypatch.setattr(asyncio, "sleep", no_sleep)
        beat = asyncio.get_running_loop().create_task(loop_watch._tick())
        began = time.monotonic()
        # The heartbeat starts first; without a real wait of its own it would never give the loop back.
        await asyncio.get_running_loop().run_in_executor(None, lambda: None)
        beat.cancel()
        return time.monotonic() - began

    assert asyncio.run(go()) < 5


def test_the_watcher_ends_with_its_loop() -> None:
    import threading

    before = set(threading.enumerate())

    async def go() -> None:
        loop_watch.start()
        await asyncio.sleep(0)

    asyncio.run(go())  # cancels the heartbeat, as the app's end does
    started = [thread for thread in threading.enumerate() if thread.name == "loop-watch" and thread not in before]
    for thread in started:
        thread.join(timeout=5)
    assert not any(thread.is_alive() for thread in started)
