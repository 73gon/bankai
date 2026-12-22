"""Gives memory Python has freed back to the system.

bankai-web parses megabytes of JSON in dozens of threads. glibc gives each thread a heap of its own (an arena, up
to 8 a core) and keeps what is freed there: the process stood at 3.6 GB after four hours while all of bankai's
JSON files together make 0.3 GB of objects (Dec 2026). Few arenas, big blocks mapped on their own (so they go
back when freed), and a trim every few minutes. Does nothing where the C library is not glibc.
"""

from __future__ import annotations

import ctypes
import threading
import time
from pathlib import Path
from typing import Any

from bankai.logging import get_logger

log = get_logger(__name__)

EVERY_SECONDS = 300.0
_ARENAS = 4
_BIG_BLOCK = 256 * 1024
# malloc.h's numbers.
_M_TRIM_THRESHOLD, _M_MMAP_THRESHOLD, _M_ARENA_MAX = -1, -3, -8


def _libc() -> Any | None:
    try:
        libc = ctypes.CDLL(None)
        return libc if hasattr(libc, "malloc_trim") and hasattr(libc, "mallopt") else None
    except (OSError, TypeError):
        return None


def resident_mb() -> int | None:
    try:
        for line in Path("/proc/self/status").read_text(encoding="ascii").splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except (OSError, ValueError):
        pass
    return None


def trim() -> tuple[int | None, int | None]:
    """Give freed memory back; the process's size in MB before and after."""
    libc = _libc()
    before = resident_mb()
    if libc is not None:
        libc.malloc_trim(0)
    return before, resident_mb()


def _keep() -> None:
    while True:
        time.sleep(EVERY_SECONDS)
        before, after = trim()
        if before and after and before - after >= 200:
            log.info("memory: %d MB freed, %d MB in use", before - after, after)


def start() -> None:
    """Set the allocator up, before the threads start, and keep trimming."""
    libc = _libc()
    if libc is None:
        return
    libc.mallopt(_M_ARENA_MAX, _ARENAS)
    libc.mallopt(_M_MMAP_THRESHOLD, _BIG_BLOCK)
    libc.mallopt(_M_TRIM_THRESHOLD, _BIG_BLOCK)
    threading.Thread(target=_keep, name="memory-trim", daemon=True).start()


__all__ = ["resident_mb", "start", "trim"]
