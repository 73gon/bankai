"""An asyncio lock for module level: one lock per event loop.

A module-level ``asyncio.Lock()`` belongs to whichever loop first waits on it. bankai-web has one loop and that was
fine; the tests start an app (and its loop) per test, and a lock still held when a loop was shut down -- a pass
cut off mid-way -- stayed held for every loop after it: the next test waiting on it hung for good (Dec 2026,
tests/test_anime_missing.py, now and then). ``LoopLock`` keeps a lock per running loop, so a loop's leftovers
are its own; with one loop it is one lock, as before.
"""

from __future__ import annotations

import asyncio
import weakref
from typing import Any


class LoopLock:
    """``async with`` and ``locked()`` as asyncio.Lock's, a lock per running event loop."""

    def __init__(self) -> None:
        self._locks: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = weakref.WeakKeyDictionary()

    def _lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        lock = self._locks.get(loop)
        if lock is None:
            lock = self._locks[loop] = asyncio.Lock()
        return lock

    async def acquire(self) -> bool:
        return await self._lock().acquire()

    def release(self) -> None:
        self._lock().release()

    def locked(self) -> bool:
        """Whether it is held -- in the running loop, or (asked from a thread with none) in any loop."""
        try:
            return self._lock().locked()
        except RuntimeError:
            return any(lock.locked() for lock in list(self._locks.values()))

    async def __aenter__(self) -> LoopLock:
        await self.acquire()
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        self.release()


__all__ = ["LoopLock"]
