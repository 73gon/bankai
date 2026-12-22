"""qBittorrent's torrents for the pages, asked for once and shared.

The torrent list, the anime queue and the Dashboard each logged in and listed every torrent, seconds apart; a
qBittorrent busy writing to G: answered none of them in time (275 timeouts a day, Dec 2026). One listing at a
time, kept a few seconds; after a failure nobody asks again for a moment. For what a page shows: a download or a
decision asks qBittorrent itself.
"""

from __future__ import annotations

import time
from typing import Any

from bankai.loop_lock import LoopLock

KEEP_SECONDS = 2.0
FAILED_SECONDS = 10.0
TIMEOUT = 15.0

_LOCK = LoopLock()
_kept: tuple[float, list[Any]] | None = None
_failed: tuple[float, Exception] | None = None


async def torrents(max_age: float = KEEP_SECONDS) -> list[Any]:
    """Every torrent (``TorrentStatus``), at most ``max_age`` seconds old. Raises when qBittorrent does not answer."""
    global _kept, _failed
    from bankai.torrent.qbittorrent import QBittorrentClient

    async with _LOCK:
        now = time.monotonic()
        if _kept is not None and now - _kept[0] < max_age:
            return _kept[1]
        if _failed is not None and now - _failed[0] < FAILED_SECONDS:
            raise _failed[1]
        try:
            async with QBittorrentClient(timeout=TIMEOUT) as client:
                rows = await client.list_torrents()
        except Exception as error:
            _failed = (time.monotonic(), error)
            raise
        _kept, _failed = (time.monotonic(), rows), None
        return rows


def forget() -> None:
    """The next look asks anew: a torrent was just changed through bankai."""
    global _kept, _failed
    _kept = _failed = None


__all__ = ["forget", "torrents"]
