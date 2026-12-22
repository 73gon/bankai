"""What bankai-web's CPU goes into: every thread's stack, looked at many times a second for a while.

py-spy needs root here. ``GET /api/debug/profile?seconds=30`` answers the functions seen running most, each with the
bankai function that called it. A thread waiting (a lock, a socket, a sleep) is left out; one waiting inside C code --
a file read on G: -- looks like it runs.
"""

from __future__ import annotations

import sys
import threading
import time
from collections import Counter
from pathlib import Path
from types import FrameType
from typing import Any

_WAITING = {"threading.py", "selectors.py", "queue.py", "socket.py", "ssl.py", "subprocess.py", "thread.py", "connection.py"}


def _where(frame: FrameType) -> str:
    path = Path(frame.f_code.co_filename)
    return f"{path.name}:{frame.f_code.co_name}"


def _line(frame: FrameType) -> tuple[str, str, str] | None:
    if Path(frame.f_code.co_filename).name in _WAITING:
        return None
    inner, own, outer = _where(frame), "", ""
    step: FrameType | None = frame
    while step is not None:
        if "/bankai/" in step.f_code.co_filename and "/site-packages/" not in step.f_code.co_filename:
            own = own or f"{_where(step)}:{step.f_lineno}"
            outer = _where(step)
        step = step.f_back
    return inner, own, outer


def sample(seconds: float = 30.0, every: float = 0.01) -> dict[str, Any]:
    """Blocks for ``seconds``: call it in a thread."""
    seen: Counter[tuple[str, str, str]] = Counter()
    passes: Counter[str] = Counter()
    me, looks = threading.get_ident(), 0
    cpu, end = time.process_time(), time.monotonic() + seconds
    while time.monotonic() < end:
        looks += 1
        for ident, frame in sys._current_frames().items():
            found = _line(frame) if ident != me else None
            if found:
                seen[found] += 1
                passes[found[2] or found[0]] += 1
        time.sleep(every)
    return {
        "cpu_percent": round((time.process_time() - cpu) / seconds * 100), "looks": looks,
        "by_pass": [{"share": round(n / looks, 3), "pass": name} for name, n in passes.most_common(20)],
        "running": [{"share": round(n / looks, 3), "function": a, "called_in": b, "pass": c} for (a, b, c), n in seen.most_common(45)],
    }


__all__ = ["sample"]
