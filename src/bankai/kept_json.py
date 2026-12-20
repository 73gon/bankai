"""A JSON file read once and kept until it changes on disk.

Eleven modules each wrote the same twenty lines: stat the file, re-read it when its mtime moved, turn it into
the shape they use, and answer an empty value when it is missing or broken. ``KeptJson`` is those lines once.
It is keyed on the path as well as the mtime, so a test's own state folder never sees another's rows.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Generic, TypeVar

T = TypeVar("T")


def int_keys(raw: Any) -> dict[int, Any]:
    """``{"123": row}`` as ``{123: row}``; keys that are not numbers dropped."""
    return {int(key): value for key, value in raw.items() if str(key).isdigit()} if isinstance(raw, dict) else {}


def a_dict(raw: Any) -> dict:
    return raw if isinstance(raw, dict) else {}


class KeptJson(Generic[T]):
    """``get()`` is the file at ``path()`` through ``shape``; ``empty()`` while it is missing or not JSON.

    ``recheck`` seconds: how long a reading is trusted without a stat -- a page that asks a thousand times
    in a burst pays one stat, not a thousand (0: a stat every time). ``forget()`` after writing the file.
    Give ``path`` as ``lambda: _store()``: the module's function is then looked up at each call, so a test
    that patches it is obeyed.
    """

    def __init__(
        self,
        path: Callable[[], Path],
        shape: Callable[[Any], T],
        empty: Callable[[], T],
        recheck: float = 0.0,
    ) -> None:
        self._path = path
        self._shape = shape
        self._empty = empty
        self.recheck = recheck
        self._kept: tuple[Path, float, T] | None = None
        self._checked = 0.0

    def get(self) -> T:
        path = self._path()
        kept = self._kept
        now = time.monotonic()
        if kept is not None and kept[0] == path and self.recheck and now - self._checked < self.recheck:
            return kept[2]
        try:
            mtime = path.stat().st_mtime
        except OSError:
            return self._empty()
        if kept is None or kept[0] != path or kept[1] != mtime:
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return self._empty()
            kept = self._kept = (path, mtime, self._shape(raw))
        self._checked = now
        return kept[2]

    def forget(self) -> None:
        self._kept = None
