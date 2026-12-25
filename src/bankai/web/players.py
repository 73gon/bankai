"""Who is watching something now: ZonTV's players and Jellyfin's, both in the shape of Jellyfin's ``/Sessions``.

Passes that load the library's spinning disks or the processor (the index's file readings and stills, the
artwork pool's reading) wait while somebody watches. A server that is set up and does not answer counts as
"somebody might be watching": taken as nobody, the passes would run in the middle of a film the moment
Jellyfin is stopped or ZonTV restarts. So that an outage does not stop them for good, they may run at night
once the silence has lasted (``_SILENT_FOR``, ``_NIGHT``).
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime
from typing import Any

import httpx

from bankai import net
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.web import jellyfin

log = get_logger(__name__)

_SILENT_FOR = 6 * 3600.0
_NIGHT = range(3, 6)  # the hours, local time
# Server -> since when it has not answered (this process).
_silent: dict[str, float] = {}


def _zontv() -> httpx.AsyncClient:
    settings = get_settings().zontv
    return net.async_client(
        base_url=settings.url.rstrip("/"),
        headers={"X-Emby-Token": settings.program_key, "Accept": "application/json"},
        timeout=10,
    )


def _servers() -> list[tuple[str, Any, str, dict[str, Any]]]:
    """The servers set up: name, client, address, its parameters."""
    out: list[tuple[str, Any, str, dict[str, Any]]] = []
    settings = get_settings().zontv
    if settings.url and settings.program_key:
        out.append(("ZonTV", _zontv, "/zontv/sessions", {}))
    if jellyfin.configured():
        out.append(("Jellyfin", jellyfin._client, "/Sessions", {"activeWithinSeconds": 120}))
    return out


async def _sessions(name: str, client: Any, address: str, params: dict[str, Any]) -> list[dict[str, Any]] | None:
    """One server's players with something open; None: no answer, or not one that says who watches."""
    try:
        async with client() as http:
            response = await http.get(address, params=params)
        rows = response.json() if response.status_code == 200 else None
        why = f"answered {response.status_code}" if rows is None else "answered with no list"
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as error:
        rows, why = None, type(error).__name__
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        if name not in _silent:
            _silent[name] = time.time()
            log.warning("%s does not say who is watching (%s): somebody might be", name, why)
        return None
    if _silent.pop(name, None) is not None:
        log.info("%s says again who is watching", name)
    return [row for row in rows if row.get("NowPlayingItem")]


async def _ask() -> list[tuple[str, list[dict[str, Any]] | None]]:
    servers = _servers()
    found = await asyncio.gather(*(_sessions(*server) for server in servers))
    return [(server[0], rows) for server, rows in zip(servers, found, strict=True)]


async def watching() -> bool:
    """Whether somebody is watching, or might be (paused counts: they come back). No server set up: nobody."""
    answers = await _ask()
    if any(rows for _, rows in answers):
        return True
    silent = [name for name, rows in answers if rows is None]
    if not silent:
        return False
    now = time.time()
    if datetime.fromtimestamp(now).hour in _NIGHT and all(now - _silent.get(name, now) >= _SILENT_FOR for name in silent):
        log.info("%s silent for hours: the waiting work runs, it is night", " and ".join(silent))
        return False
    return True


async def playing() -> tuple[list[dict[str, Any]], list[str]]:
    """What is being played now, for the Dashboard -- who, what, from which drive, and whether the file is sent
    as it is or transcoded (and why): the two causes of a slow start or a stutter besides the drive -- and the
    servers that did not answer."""
    answers = await _ask()
    sessions = [row for _, rows in answers for row in rows or []]
    out = []
    for row in sessions:
        item = row.get("NowPlayingItem")
        if not item:
            continue
        state = row.get("PlayState") or {}
        transcode = row.get("TranscodingInfo") or {}
        path = jellyfin.local_path(item.get("Path") or "")
        name = item.get("Name") or ""
        if item.get("SeriesName"):
            season, episode = item.get("ParentIndexNumber"), item.get("IndexNumber")
            number = f"S{season:02d}E{episode:02d} " if isinstance(season, int) and isinstance(episode, int) else ""
            name = f"{item['SeriesName']} {number}{name}".strip()
        out.append({
            "user": row.get("UserName"),
            "client": row.get("Client"),
            "device": row.get("DeviceName"),
            "title": name,
            "path": path or None,
            "drive": path[5].upper() if path.startswith("/mnt/") and len(path) > 5 else None,
            "paused": bool(state.get("IsPaused")),
            "method": state.get("PlayMethod"),  # DirectPlay / DirectStream / Transcode
            "position_seconds": (state.get("PositionTicks") or 0) / 10_000_000,
            "runtime_seconds": (item.get("RunTimeTicks") or 0) / 10_000_000 or None,
            "transcode": {
                "video_direct": transcode.get("IsVideoDirect"),
                "audio_direct": transcode.get("IsAudioDirect"),
                "reasons": transcode.get("TranscodeReasons") or [],
                "fps": transcode.get("Framerate"),
                "hardware": transcode.get("HardwareAccelerationType"),
                "done": transcode.get("CompletionPercentage"),
            } if transcode else None,
        })
    return out, [name for name, rows in answers if rows is None]


__all__ = ["playing", "watching"]
