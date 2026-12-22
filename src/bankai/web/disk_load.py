"""How busy each Windows drive is, for the Dashboard: busy share, read and write speed, response time, queue.

The media drives reach WSL as 9p mounts (``/mnt/g``), whose load Linux cannot see; Windows' performance
counters can. They are read through WMI (``Win32_PerfFormattedData_PerfDisk_PhysicalDisk`` and its raw twin),
whose names are English on any Windows -- keller's is German, where typeperf's counter paths are not
"\\PhysicalDisk" at all. Starting PowerShell takes about 9 s, so one is kept running while the Dashboard is
open, writing a line of JSON every 2 s, and stopped a minute after nobody asked.

Response time is the raw counter's (``AvgDisksecPerTransfer``: ticks summed over transfers, a 32-bit count
that wraps) difference between two lines over the transfers between them; the formatted one is whole seconds.
"""

from __future__ import annotations

import base64
import contextlib
import json
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from bankai.config import get_settings
from bankai.logging import get_logger

log = get_logger(__name__)

POWERSHELL = Path("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")
_EVERY = 2
# Stopped when nobody asked for this long.
_IDLE_SECONDS = 60.0
# A line older than this is not shown (PowerShell hung or died).
_STALE_SECONDS = 15.0

_SCRIPT = f"""
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {{
  $f = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object Name -ne '_Total'
  $r = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | Where-Object Name -ne '_Total'
  $rows = foreach ($d in $f) {{
    $x = $r | Where-Object Name -eq $d.Name
    [pscustomobject]@{{ name=$d.Name; idle=$d.PercentIdleTime; read=$d.DiskReadBytesPersec;
      write=$d.DiskWriteBytesPersec; queue=$d.CurrentDiskQueueLength; ticks=$x.AvgDisksecPerTransfer;
      base=$x.AvgDisksecPerTransfer_Base; freq=$x.Frequency_PerfTime }}
  }}
  # bankai gone (its end of the pipe closed): end too, rather than read the disks for nobody.
  try {{
    [Console]::Out.WriteLine((@{{ disks=@($rows) }} | ConvertTo-Json -Compress -Depth 3))
    [Console]::Out.Flush()
  }} catch {{ exit 0 }}
  Start-Sleep -Seconds {_EVERY}
}}
"""

_LOCK = threading.Lock()
_STATE: dict[str, Any] = {"process": None, "asked": 0.0, "rows": None, "at": 0.0, "last_raw": {}, "failed_at": 0.0}


def available() -> bool:
    return POWERSHELL.is_file()


def _command() -> list[str]:
    encoded = base64.b64encode(_SCRIPT.encode("utf-16-le")).decode("ascii")
    return [str(POWERSHELL), "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


def _letters(name: str) -> list[str]:
    """``"0 G:"`` -> ``["G"]``; a disk with two partitions: ``"1 D: E:"``."""
    return [part[0].upper() for part in str(name).split()[1:] if len(part) == 2 and part[1] == ":"]


def parse(line: str, last_raw: dict[str, tuple[int, int]]) -> list[dict[str, Any]]:
    """One line of the reader as the Dashboard's rows; ``last_raw`` (name -> ticks, transfers) is updated."""
    data = json.loads(line)
    rows = data.get("disks") or []
    if isinstance(rows, dict):
        rows = [rows]
    out = []
    for row in rows:
        name = str(row.get("name") or "")
        ticks, transfers, frequency = (int(row.get(key) or 0) for key in ("ticks", "base", "freq"))
        latency = None
        before = last_raw.get(name)
        if before and frequency:
            spent = (ticks - before[0]) % (1 << 32)
            done = (transfers - before[1]) % (1 << 32)
            latency = round(spent / frequency / done * 1000, 1) if done else 0.0
        last_raw[name] = (ticks, transfers)
        idle = row.get("idle")
        out.append({
            "name": name,
            "letters": _letters(name),
            "busy": max(0, min(100, 100 - int(idle))) if idle is not None else None,
            "read": int(row.get("read") or 0),
            "write": int(row.get("write") or 0),
            "queue": int(row.get("queue") or 0),
            "latency_ms": latency,
        })
    return out


def _reader(process: subprocess.Popen) -> None:
    assert process.stdout is not None
    for raw in process.stdout:
        line = raw.strip()
        if not line.startswith("{"):
            continue
        try:
            with _LOCK:
                rows = parse(line, _STATE["last_raw"])
                _STATE["rows"], _STATE["at"] = rows, time.monotonic()
        except (ValueError, TypeError) as error:
            log.debug("disk load line not read: %s", error)
        with _LOCK:
            idle = time.monotonic() - _STATE["asked"] > _IDLE_SECONDS
        if idle:
            break
    process.kill()
    with contextlib.suppress(subprocess.TimeoutExpired, OSError):
        process.wait(timeout=5)
    with _LOCK:
        if _STATE["process"] is process:
            _STATE.update(process=None, rows=None, last_raw={})


def _start() -> None:
    try:
        process = subprocess.Popen(_command(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   stdin=subprocess.DEVNULL, text=True, cwd="/mnt/c")
    except OSError as error:
        log.warning("disk load: PowerShell did not start: %s", error)
        _STATE["failed_at"] = time.monotonic()
        return
    _STATE["process"] = process
    threading.Thread(target=_reader, args=(process,), name="disk-load", daemon=True).start()


def sample() -> list[dict[str, Any]] | None:
    """Each drive's load as last read; starts the reader when it is not running (rows come a few seconds
    later). None while there is nothing yet, or on a machine without Windows' PowerShell."""
    if not available():
        return None
    with _LOCK:
        now = time.monotonic()
        _STATE["asked"] = now
        process = _STATE["process"]
        if (process is None or process.poll() is not None) and now - _STATE["failed_at"] > 60:
            _STATE.update(process=None, rows=None, last_raw={})
            _start()
        if _STATE["rows"] is None or now - _STATE["at"] > _STALE_SECONDS:
            return None
        return [dict(row) for row in _STATE["rows"]]


def stop() -> None:
    with _LOCK:
        process = _STATE["process"]
        _STATE.update(process=None, rows=None, last_raw={})
    if process is not None and process.poll() is None:
        process.kill()



def holds() -> dict[str, list[str]]:
    """What bankai keeps on each drive letter, from the configured paths alone (no look at the disks):
    ``{"G": ["Movies", "Shows", "qBittorrent downloads", ...]}``."""
    from bankai.web import storage

    settings = get_settings()
    areas = [
        ("Anime library", settings.transfer.anime_shows_dir), ("Movies", settings.transfer.movies_dir),
        ("Shows", settings.transfer.shows_dir),
        *((label, path) for _key, label, path, _parts in storage._more_roots()),
        ("Staging", settings.output.directory), ("qBittorrent downloads", settings.paths.downloads_dir),
    ]
    out: dict[str, list[str]] = {}
    for label, path in areas:
        text = str(path or "")
        if text.startswith("/mnt/") and len(text) >= 6 and (len(text) == 6 or text[6] == "/"):
            names = out.setdefault(text[5].upper(), [])
            if label not in names:
                names.append(label)
    return out


__all__ = ["available", "holds", "parse", "sample", "stop"]
