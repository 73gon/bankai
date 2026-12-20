"""What playback needs to know of each library file, read once with ffprobe: container, duration,
video codec, profile, level, bit depth, resolution, HDR (HDR10, HLG, Dolby Vision with its profile).

Kept in ``file_probe.json`` by path with the file's size and mtime: a file changed (an encode) is read
again. The pass reads a limited number a time, and none while someone watches in Jellyfin -- every
read is a seek on the library's spinning disks (jellyfin.watching).
"""

from __future__ import annotations

import json
import subprocess
import threading
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.web import media

log = get_logger(__name__)

_LOCK = threading.Lock()
_LOADED: list[tuple[float, dict[str, dict]]] = []


def _path() -> Path:
    return bgjobs.jobs_root().parent / "file_probe.json"


def load() -> dict[str, dict]:
    path = _path()
    try:
        stamp = path.stat().st_mtime
    except OSError:
        return {}
    if _LOADED and _LOADED[0][0] == stamp:
        return _LOADED[0][1]
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        rows = {}
    rows = rows if isinstance(rows, dict) else {}
    _LOADED[:] = [(stamp, rows)]
    return rows


def known(path: str, size: int | None, mtime: float | None) -> dict | None:
    """The reading of this file, if it is of the file as it is now."""
    row = load().get(path)
    if row and row.get("size") == size and (mtime is None or abs(float(row.get("mtime") or 0) - float(mtime)) < 2):
        return row
    return None


def _int(value: object) -> int | None:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


def parse(data: dict) -> dict[str, Any]:
    """The facts kept, from ffprobe's JSON (format and streams)."""
    fmt = data.get("format") or {}
    video = next((row for row in data.get("streams") or [] if row.get("codec_type") == "video"
                  and not (row.get("disposition") or {}).get("attached_pic")), {})
    try:
        duration = round(float(fmt.get("duration")), 3)
    except (TypeError, ValueError):
        duration = None
    pix = str(video.get("pix_fmt") or "")
    depth = _int(video.get("bits_per_raw_sample")) or (12 if "12" in pix else 10 if "10" in pix else 8 if video else None)
    transfer = str(video.get("color_transfer") or "")
    side = video.get("side_data_list") or []
    dovi = next((row for row in side if "DOVI" in str(row.get("side_data_type") or "")), None)
    plus = any("2094-40" in str(row.get("side_data_type") or "") or "HDR10+" in str(row.get("side_data_type") or "") for row in side)
    if dovi is not None:
        hdr = "DV"
    elif transfer == "smpte2084":
        hdr = "HDR10+" if plus else "HDR10"
    elif transfer == "arib-std-b67":
        hdr = "HLG"
    else:
        hdr = "SDR" if video else None
    level = video.get("level")
    streams = []
    for row in data.get("streams") or []:
        kind = row.get("codec_type")
        if kind not in ("audio", "subtitle"):
            continue
        tags = {str(key).casefold(): value for key, value in (row.get("tags") or {}).items()}
        disposition = row.get("disposition") or {}
        streams.append({
            "index": _int(row.get("index")),
            "kind": kind,
            "lang": tags.get("language"),
            "codec": row.get("codec_name"),
            "channels": _int(row.get("channels")),
            "name": tags.get("title"),
            "default": bool(disposition.get("default")),
            "forced": bool(disposition.get("forced")),
        })
    return {
        "streams": streams,
        "container": str(fmt.get("format_name") or "").split(",")[0] or None,
        "duration": duration,
        "video_codec": video.get("codec_name"),
        "profile": video.get("profile"),
        "level": level if isinstance(level, int) and level > 0 else None,
        "bit_depth": depth,
        "width": _int(video.get("width")),
        "height": _int(video.get("height")),
        "hdr": hdr,
        "dv_profile": _int((dovi or {}).get("dv_profile")),
    }


def read(path: Path) -> dict[str, Any] | None:
    """ffprobe one file (in a thread: it may wait on the disk)."""
    binary = media.ffprobe_bin()
    if binary is None:
        return None
    try:
        out = subprocess.run(
            [binary, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
        )
        if out.returncode != 0:
            return None
        return parse(json.loads(out.stdout or "{}"))
    except (subprocess.SubprocessError, OSError, ValueError) as error:
        log.debug("probe %s: %s", path, error)
        return None


def keep(fresh: dict[str, dict]) -> None:
    with _LOCK:
        rows = {**load(), **fresh}
        write_json(_path(), rows, ensure_ascii=False)


__all__ = ["keep", "known", "load", "parse", "read"]
