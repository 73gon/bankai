"""Library files a better release took the place of, kept for a week: Replace in the Movies & Shows review.

The new file is brought beside the libraries first (``incoming``, on the library's own drive), so the swap itself
is renames: the old video and the subtitles named after it move into ``<libraries>/.bankai-replaced/<id>/``, the
new ones take their place. A swap cut off half way is put right at the next ``tidy``: finished when the new file
is there, taken back otherwise. The folder is beside the library's folders, not in one: neither Jellyfin nor
bankai lists it.

``restore`` swaps again: the old file goes back and the newer one is kept in its stead, so nothing is lost by
it. After ``KEEP_SECONDS`` the old files are deleted -- not while the file that replaced them cannot be found
(renamed, moved: then after ``AT_MOST_SECONDS``).

``kept_files.json``: id -> {at, title, release, state, moves: [[from, to]], new: [paths], bytes}.
"""

from __future__ import annotations

import json
import shutil
import time
import uuid
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.web.state_lock import StateLock

log = get_logger(__name__)

KEEP_SECONDS = 7 * 86400.0
AT_MOST_SECONDS = 30 * 86400.0
_CUT_OFF_SECONDS = 600.0
_INCOMING_SECONDS = 2 * 86400.0
FOLDER = ".bankai-replaced"
_SUBTITLES = {".srt", ".ass", ".ssa", ".vtt", ".sub", ".idx", ".sup"}
_LOCK = StateLock("kept_files.json")


def _path() -> Path:
    return bgjobs.jobs_root().parent / "kept_files.json"


def load() -> dict[str, dict[str, Any]]:
    try:
        rows = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return rows if isinstance(rows, dict) else {}


def _change(ident: str, row: dict[str, Any] | None) -> None:
    with _LOCK:
        rows = load()
        if row is None:
            rows.pop(ident, None)
        else:
            rows[ident] = row
        write_json(_path(), rows, ensure_ascii=False, indent=1)


def folder(root: Path) -> Path:
    """Where a library root's replaced files are kept: beside the root, on its drive."""
    return Path(root).parent / FOLDER


def incoming(root: Path) -> Path:
    """A new folder to bring a file into before it takes another's place."""
    target = folder(root) / "incoming" / uuid.uuid4().hex[:12]
    target.mkdir(parents=True)
    return target


def with_subtitles(video: Path) -> list[Path]:
    """A video and the subtitle files named after it: they fit its timing, not another release's."""
    try:
        beside = [path for path in video.parent.iterdir()
                  if path != video and path.name.startswith(video.stem + ".") and path.suffix.casefold() in _SUBTITLES]
    except OSError:
        beside = []
    return [video, *sorted(beside)]


def _undo(done: list[tuple[Path, Path]]) -> None:
    for source, target in reversed(done):
        target.rename(source)


def swap(old: list[Path], new: list[tuple[Path, Path]], *, root: Path, title: str, release: str) -> str:
    """Move ``old`` files away and ``new`` ones (where it is now, where it goes) into the library, all or nothing.
    ``root``: the library root the old files are under."""
    ident = uuid.uuid4().hex[:12]
    aside = folder(root) / ident
    moves = [(path, aside / f"{number:03d}" / path.name) for number, path in enumerate(old)]
    row = {
        "at": time.time(), "title": title, "release": release, "state": "moving",
        "moves": [[str(source), str(target)] for source, target in moves],
        "new": [str(target) for _source, target in new], "bytes": sum(path.stat().st_size for path in old),
    }
    _change(ident, row)
    done: list[tuple[Path, Path]] = []
    try:
        for source, target in moves:
            target.parent.mkdir(parents=True)
            source.rename(target)
            done.append((source, target))
        for source, target in new:
            if target.exists():
                raise FileExistsError(f"{target} is there already")
            target.parent.mkdir(parents=True, exist_ok=True)
            source.rename(target)
            done.append((source, target))
    except BaseException:
        _undo(done)
        shutil.rmtree(aside, ignore_errors=True)
        _change(ident, None)
        raise
    _change(ident, {**row, "state": "kept"})
    return ident


def _root_of(path: Path) -> Path | None:
    """The library root a kept file is beside (``<parent>/.bankai-replaced/...``) -- any folder of that parent does."""
    for parent in path.parents:
        if parent.name == FOLDER:
            return parent.parent / "library"
    return None


def restore(ident: str) -> dict[str, Any]:
    """Put a replaced file back; the one that took its place is kept instead."""
    row = load().get(ident)
    if row is None or row.get("state") != "kept":
        raise KeyError("that file is no longer kept")
    moves = [(Path(source), Path(target)) for source, target in row["moves"]]
    if not all(target.exists() for _source, target in moves):
        raise FileNotFoundError("the old file is no longer there")
    present = [path for name in row["new"] if (path := Path(name)).exists()]
    if not present:
        raise FileNotFoundError("the file that replaced it was moved or renamed since: put the old one back by hand")
    from bankai.web import direct

    # The newer file is kept on its own drive, which need not be the old one's.
    root = next((Path(row["root"]) for row in direct.targets() if Path(row["root"]) in present[0].parents), None) or _root_of(moves[0][1])
    old_root = _root_of(moves[0][1])
    assert root is not None and old_root is not None
    swap(present, [(target, source) for source, target in moves], root=root, title=row["title"], release="what replaced it, taken back")
    _change(ident, None)
    from bankai.web import archive

    # Which download the library's file is of again. The kept row names what took its place; what was there
    # before is the archive's newest download of it but that one.
    archive.back_in_use_before(row["release"])
    shutil.rmtree(folder(old_root) / ident, ignore_errors=True)
    return {"restored": [str(source) for source, _target in moves]}


def delete(ident: str) -> bool:
    """Delete a kept file now."""
    row = load().get(ident)
    if row is None or row.get("state") != "kept":
        return False
    for _source, target in row["moves"]:
        path = Path(target)
        # Only ever from the folder of kept files.
        if FOLDER in path.parts:
            path.unlink(missing_ok=True)
            for parent in (path.parent, path.parent.parent):
                try:
                    parent.rmdir()
                except OSError:
                    break
    _change(ident, None)
    return True


def tidy(now: float | None = None) -> dict[str, int]:
    """Put a swap cut off half way right, delete what was kept long enough. On the library's drives: in a thread."""
    now = time.time() if now is None else now
    deleted = mended = 0
    beside: set[Path] = set()
    for ident, row in load().items():
        moves = [(Path(source), Path(target)) for source, target in row["moves"]]
        beside |= {parent for _source, target in moves for parent in target.parents if parent.name == FOLDER}
        age = now - float(row["at"])
        there = all(Path(name).exists() for name in row["new"])
        if row["state"] == "moving":
            if age < _CUT_OFF_SECONDS:
                continue
            if there and all(target.exists() for _source, target in moves):
                _change(ident, {**row, "state": "kept"})
            else:
                for source, target in moves:
                    if target.exists() and not source.exists():
                        target.rename(source)
                _change(ident, None)
            mended += 1
        elif age >= (KEEP_SECONDS if there else AT_MOST_SECONDS):
            log.info("[kept] a week is over, deleted: %s (replaced by %s)", row["moves"][0][0], row["release"])
            deleted += delete(ident)
    for place in beside:
        for left in (place / "incoming").glob("*"):
            if now - left.stat().st_mtime > _INCOMING_SECONDS:
                shutil.rmtree(left, ignore_errors=True)
    return {"deleted": deleted, "mended": mended}


def listing() -> list[dict[str, Any]]:
    """What is kept, newest first."""
    rows = [
        {"id": ident, "title": row["title"], "release": row["release"], "at": row["at"], "until": row["at"] + KEEP_SECONDS,
         "bytes": row["bytes"], "file": Path(row["moves"][0][0]).name}
        for ident, row in load().items() if row.get("state") == "kept"
    ]
    return sorted(rows, key=lambda row: -row["at"])


__all__ = ["FOLDER", "KEEP_SECONDS", "delete", "folder", "incoming", "listing", "load", "restore", "swap", "tidy", "with_subtitles"]
