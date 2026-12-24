"""What each library file is by its content, not its path: a fingerprint per file.

A fingerprint is the picture's length and eight small pictures of it (16x9, grey, one bit a pixel against their
mean) at the keyframes before 1/9 ... 8/9 of its length -- one ffmpeg run, a few seconds a file. A copy or a
remux (Tracks, browser audio) keeps it; a fresh encode of the same picture does not: its keyframes fall elsewhere
(measured Dec 2026: an episode re-encoded differed in 7 of 8 pictures), and taking the exact frame instead of the
keyframe costs 2-5 s a picture on G:. So a duplicate here is the same encode twice, not the same episode in two
encodes (that is the episode check's work, ``anime_verify``).

What it is for:

- **Duplicates**: the same picture twice in the libraries, under two names or roots (``duplicates``).
- **Moves**: a file gone from one path whose fingerprint turns up at another was moved there, not lost and found
  anew (``moved``, kept 30 days).
- **Same content**: whether two files are the same episode or film (``same``).

Kept in ``fingerprints.json`` by path, with the size and mtime it was taken at: a changed file is taken again. The
scheduler's ``fingerprints`` pass takes a slice of the files still without one each turn (the first sweep of the
whole library is many hours of slices).
"""

from __future__ import annotations

import json
import subprocess
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.kept_json import KeptJson, a_dict
from bankai.logging import get_logger
from bankai.web.state_lock import StateLock

log = get_logger(__name__)

_LOCK = StateLock("fingerprints.json")
WIDTH, HEIGHT = 16, 9
BITS = WIDTH * HEIGHT
FRAMES = 8
# Two pictures are the same when at most this share of their bits differ, two files when most of their pictures
# are and their lengths agree.
NEAR_BITS = 0.14
SAME_FRAMES = 6
SAME_SECONDS = 1.5
# A fingerprint whose file is gone is kept this long, for the file to turn up elsewhere (a move).
GONE_DAYS = 30
SLICE = 30

_TWICE: KeptJson[dict] = KeptJson(lambda: _twice_path(), a_dict, dict)
_kept: tuple[tuple[int, int] | None, dict[str, Any]] | None = None
_kept_duplicates: tuple[tuple[int, int] | None, list[dict[str, Any]]] | None = None


def _path() -> Path:
    return bgjobs.jobs_root().parent / "fingerprints.json"


def _stamp() -> tuple[int, int] | None:
    try:
        stat = _path().stat()
    except OSError:
        return None
    return stat.st_mtime_ns, stat.st_size


def load() -> dict[str, Any]:
    """{files: {path: print}, gone: {path: print}, moved: {new: {from, at}}}; held while the file is unchanged."""
    global _kept
    stamp = _stamp()
    if _kept is None or stamp is None or _kept[0] != stamp:
        try:
            raw = json.loads(_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = {}
        raw = raw if isinstance(raw, dict) else {}
        for key in ("files", "gone", "moved"):
            raw.setdefault(key, {})
        _kept = (stamp, raw)
    return _kept[1]


def _save(data: dict[str, Any]) -> None:
    write_json(_path(), data, ensure_ascii=False, separators=(",", ":"))


# -- one file -----------------------------------------------------------------


def _hash(raw: bytes) -> str:
    mean = sum(raw) / len(raw)
    value = 0
    for byte in raw:
        value = (value << 1) | int(byte >= mean)
    return f"{value:0{BITS // 4}x}"


def _duration(path: Path) -> float | None:
    run = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
        capture_output=True, text=True, timeout=120, check=False,
    )
    try:
        return float(json.loads(run.stdout)["format"]["duration"])
    except (ValueError, KeyError, TypeError):
        return None


def take(path: Path, duration: float | None = None) -> dict[str, Any] | None:
    """A file's fingerprint, or None when ffmpeg cannot read it. ``duration``: as the track inventory has it."""
    try:
        stat = path.stat()
        duration = duration or _duration(path)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if not duration or duration < 5:
        return None
    args = ["nice", "-n", "10", "ffmpeg", "-nostdin", "-v", "error"]
    for k in range(1, FRAMES + 1):
        args += ["-skip_frame", "nokey", "-ss", f"{duration * k / (FRAMES + 1):.3f}", "-i", str(path)]
    # Each input's first keyframe, scaled; the eight joined into one stream of eight pictures.
    one = f"scale={WIDTH}:{HEIGHT}:flags=area,format=gray,trim=end_frame=1,setpts=PTS-STARTPTS"
    graph = ";".join(f"[{k}:v:0]{one}[o{k}]" for k in range(FRAMES))
    graph += ";" + "".join(f"[o{k}]" for k in range(FRAMES)) + f"concat=n={FRAMES}:v=1:a=0[all]"
    args += ["-filter_complex", graph, "-map", "[all]", "-fps_mode", "passthrough", "-frames:v", str(FRAMES), "-f", "rawvideo", "pipe:1"]
    try:
        run = subprocess.run(args, capture_output=True, timeout=600, check=False)
    except subprocess.TimeoutExpired:
        return None
    size = WIDTH * HEIGHT
    if run.returncode != 0 or len(run.stdout) < size * FRAMES:
        log.info("fingerprint of %s failed: %s", path, run.stderr[-200:].decode(errors="replace"))
        return None
    raw = run.stdout
    return {
        "size": stat.st_size,
        "mtime": int(stat.st_mtime),
        "duration": round(duration, 2),
        "frames": [_hash(raw[i * size:(i + 1) * size]) for i in range(FRAMES)],
        "at": int(time.time()),
    }


# -- comparing ------------------------------------------------------------------


def _near(left: str, right: str) -> bool:
    return (int(left, 16) ^ int(right, 16)).bit_count() <= NEAR_BITS * BITS


def _flat(frame: str) -> bool:
    """A black or one-colour picture (a fade): says nothing of which file it is."""
    ones = int(frame, 16).bit_count()
    return ones < BITS * 0.08 or ones > BITS * 0.92


def same(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """The same picture: lengths within a second and a half, and most telling pictures alike."""
    if abs(float(a["duration"]) - float(b["duration"])) > SAME_SECONDS:
        return False
    pairs = [(x, y) for x, y in zip(a["frames"], b["frames"]) if not (_flat(x) and _flat(y))]
    if len(pairs) < SAME_FRAMES - 2:
        return False
    alike = sum(_near(x, y) for x, y in pairs)
    return alike >= min(SAME_FRAMES, len(pairs))


def _groups(prints: dict[str, dict[str, Any]]) -> list[list[str]]:
    """Paths whose fingerprints are the same picture, in groups of two or more: ``same`` for every pair of
    about one length, with each frame read once (9,000 files make two million pairs, 40 s read per pair)."""
    near = NEAR_BITS * BITS
    spare = FRAMES - SAME_FRAMES
    rows = {path: (float(row["duration"]), [(int(frame, 16), _flat(frame)) for frame in row["frames"]])
            for path, row in prints.items()}
    order = sorted(rows, key=lambda path: rows[path][0])
    parent: dict[str, str] = {}

    def root(x: str) -> str:
        while parent.get(x, x) != x:
            x = parent[x]
        return x

    for i, a in enumerate(order):
        length, left = rows[a]
        for j in range(i + 1, len(order)):
            b = order[j]
            other, right = rows[b]
            if other - length > SAME_SECONDS:
                break
            telling = alike = 0
            for (x, x_flat), (y, y_flat) in zip(left, right):
                if x_flat and y_flat:
                    continue
                telling += 1
                if (x ^ y).bit_count() <= near:
                    alike += 1
                elif telling - alike > spare:
                    break  # too many differ already
            if telling - alike > spare or telling < SAME_FRAMES - 2 or alike < min(SAME_FRAMES, telling):
                continue
            first, second = root(a), root(b)
            if first != second:
                parent[second] = first
    groups: dict[str, list[str]] = defaultdict(list)
    for path in prints:
        groups[root(path)].append(path)
    return [sorted(members) for members in groups.values() if len(members) > 1]


def duplicates() -> list[dict[str, Any]]:
    """The same picture held twice or more: [{duration, files: [{path, size}]}], the most space first."""
    global _kept_duplicates
    files = load()["files"]
    stamp = _stamp()
    kept = _kept_duplicates
    if kept is not None and stamp is not None and kept[0] == stamp:
        return kept[1]
    prints = usable(files)
    out = []
    for members in _groups(prints):
        files = [{"path": path, "size": int(prints[path]["size"])} for path in members]
        out.append({"duration": prints[members[0]]["duration"], "files": files,
                    "spare_bytes": sum(row["size"] for row in files) - max(row["size"] for row in files)})
    out.sort(key=lambda row: -row["spare_bytes"])
    _kept_duplicates = (stamp, out)
    return out


def _twice_path() -> Path:
    return _path().with_name("fingerprints_twice.json")


def twice() -> dict[str, list[str]]:
    """Path -> the other files that are the same picture, as last worked out (``note_twice``): read by the
    libraries, which cannot wait for ``duplicates`` (half a minute over the whole library)."""
    return _TWICE.get()


def note_twice(taken: list[str]) -> None:
    """Bring ``twice`` up to date: the new fingerprints against all others; everything the first time."""
    prints = usable(load()["files"])
    if not _twice_path().exists():
        groups = _groups(prints)
        found = {path: [other for other in members if other != path] for members in groups for path in members}
    else:
        found = {path: [other for other in others if other in prints and other not in taken]
                 for path, others in twice().items() if path in prints and path not in taken}
        for path in taken:
            if path not in prints:
                continue
            for other, row in prints.items():
                if other != path and same(prints[path], row):
                    found.setdefault(path, []).append(other)
                    if path not in found.setdefault(other, []):
                        found[other].append(path)
    found = {path: sorted(set(others)) for path, others in found.items() if others}
    if found != twice() or not _twice_path().exists():
        write_json(_twice_path(), found, ensure_ascii=False)
        _TWICE.forget()


def moved() -> dict[str, dict[str, Any]]:
    """New path -> {from, at}: files that went away from one path and turned up at another."""
    return dict(load()["moved"])


# -- the sweep --------------------------------------------------------------------


def _current(row: dict | None, size: int, mtime: float) -> bool:
    return bool(row) and row.get("size") == size and row.get("mtime") == int(mtime)


def waiting(inventory: dict[str, dict]) -> list[str]:
    """Library files without a fingerprint of their present content (by the track inventory's size and mtime)."""
    prints = load()["files"]
    return [path for path, entry in inventory.items()
            if not _current(prints.get(path), entry.get("size"), float(entry.get("mtime") or 0))]


def sweep(*, limit: int = SLICE) -> dict[str, int]:
    """Take the next slice of fingerprints; note files gone and files moved. Runs in a thread."""
    from bankai.web import track_cleanup

    inventory = track_cleanup.load_inventory()
    todo = waiting(inventory)
    taken: dict[str, dict[str, Any] | None] = {}
    started = time.monotonic()
    for path in todo[:limit]:
        taken[path] = take(Path(path), (inventory.get(path) or {}).get("duration"))
    now = int(time.time())
    with _LOCK:
        data = load()
        data = {key: dict(value) for key, value in data.items()}
        failed = 0
        for path, row in taken.items():
            if row is None:
                failed += 1
                entry = inventory.get(path) or {}
                # Not tried again until the file changes: a stub that says so.
                data["files"][path] = {"size": entry.get("size"), "mtime": int(float(entry.get("mtime") or 0)),
                                       "duration": 0, "frames": [], "failed": True, "at": now}
                continue
            # Kept under the size and mtime the inventory has: a file changed since it was read is not taken
            # again every turn until the inventory catches up.
            entry = inventory.get(path) or {}
            data["files"][path] = {**row, "size": entry.get("size", row["size"]),
                                   "mtime": int(float(entry.get("mtime") or row["mtime"]))}
        # Files the inventory no longer has are gone; a gone print that a new file matches was a move.
        for path in [p for p in data["files"] if p not in inventory]:
            data["gone"][path] = {**data["files"].pop(path), "gone_at": now}
        moves = 0
        for path, row in taken.items():
            if not row:
                continue
            for old, was in list(data["gone"].items()):
                if was.get("frames") and was.get("size") == row["size"] and same(was, row):
                    data["moved"][path] = {"from": old, "at": now}
                    del data["gone"][old]
                    moves += 1
                    break
        data["gone"] = {p: r for p, r in data["gone"].items() if now - int(r.get("gone_at") or now) < GONE_DAYS * 86400}
        data["moved"] = {p: r for p, r in data["moved"].items() if now - int(r.get("at") or now) < GONE_DAYS * 86400}
        _save(data)
    note_twice(list(taken))
    done = sum(1 for row in load()["files"].values() if row.get("frames"))
    return {"taken": len(taken) - failed, "failed": failed, "moved": moves, "remaining": max(0, len(todo) - len(taken)),
            "known": done, "seconds": round(time.monotonic() - started)}


def usable(prints: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {path: row for path, row in prints.items() if row.get("frames")}
