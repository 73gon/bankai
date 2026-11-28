"""A Movies & Shows title matched by hand takes its name on disk too (Nov 2026).

Matching a film or show to a TMDB title (``mas_library.set_match``) only changed what bankai showed;
the folder and files kept their names, so Jellyfin -- which reads the folder name -- could still take
it for another title, and new downloads of a show looked for its folder by a name it did not have.
Now the match renames, as the anime library's does: every folder of the title, in each root it sits
under, to the name a download of it would get (``direct.folder_name``), and every video in it to its
download name (``direct.placements``: ``Title (Year).ext`` for a film's main file, ``Season NN/Show -
SxxEyy.ext`` for an episode), its subtitles, NFO and thumbnail with it (``anime_layout._companions``).

Nothing is overwritten: a folder whose new name is taken has its files moved in one by one, and a file
whose new name is taken stays where it is (said so). A file the library worker is rewriting stops the
rename of its title before anything moves. Every rename is written to a journal first
(``mas_rename_moves/<stamp>.jsonl``), and ``undo`` puts a run back, last rename first. The records
bankai keeps by path (encodes, track inventory) follow, the match moves to the new folder name, the
held tree is read again and Jellyfin is told.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

from bankai.cli import bgjobs
from bankai.logging import get_logger

log = get_logger(__name__)

_VIDEO_EXTS = {".mkv", ".mp4", ".avi", ".m4v", ".mov", ".ts", ".webm", ".wmv", ".mpg", ".mpeg"}


def journal_dir() -> Path:
    return bgjobs.jobs_root().parent / "mas_rename_moves"


def _videos(folder: Path) -> list[Path]:
    return sorted(path for path in folder.rglob("*") if path.is_file() and path.suffix.casefold() in _VIDEO_EXTS)


def plan(kind: str, sources: list[Path], roots: list[Path], title: str, year: int | None) -> dict[str, Any]:
    """What renaming a title's files would do: folder renames first, then file renames inside the new
    folders, and the files left as they are (with why). ``sources``: the title's videos as the library
    lists them, each under one of ``roots``."""
    from bankai.processor.naming import sanitise
    from bankai.web import direct

    folders: list[tuple[Path, Path]] = []
    targets: set[str] = set()
    files: list[tuple[Path, Path]] = []
    left: list[tuple[str, str]] = []
    by_folder: dict[tuple[Path, str], list[Path]] = {}
    for source in sources:
        root = next((root for root in roots if root in source.parents), None)
        if root is None:
            left.append((source.name, "not under a library root"))
            continue
        top = source.relative_to(root).parts[0]
        by_folder.setdefault((root, top), []).append(source)
    for (root, top), videos in sorted(by_folder.items()):
        current = root / top
        # The title's proper name -- unless another folder of it is there already (with or without its
        # year), which it joins. Not the folder being renamed: "the office" is no name for The Office.
        there = direct.folder_name(root, title, year)
        proper = sanitise(f"{title} ({year})" if year else title)
        wanted = root / (proper if there == top else there)
        targets.add(wanted.name)
        # A bare film in the root ("Title.mkv") gets its folder; a folder is renamed whole when its new
        # name is free, else its videos move into the one there one by one.
        # On NTFS "The Office" exists when "the office" does: the same folder, renamed in case only.
        same = wanted.exists() and current.exists() and os.path.samefile(current, wanted)
        whole = current.is_dir() and current.name != wanted.name and (not wanted.exists() or same)
        if whole:
            folders.append((current, wanted))
        if kind == "movie":
            main = max(videos, key=lambda path: path.stat().st_size if path.exists() else 0)
            placed, _left = direct.placements([main], kind="movie", root=root, title=title, year=year, folder=wanted.name)
            moved = [main]
        else:
            placed, missed = direct.placements(videos, kind="show", root=root, title=title, year=year, folder=wanted.name)
            moved = videos
            left += [(source.name, why) for source, why in missed]
        for source, destination in placed:
            # Where the source is once its folder is renamed.
            now = wanted / source.relative_to(current) if whole else source
            if now == destination:
                continue
            files.append((now, destination))
        if kind == "movie" and not whole and current.is_dir() and current != wanted:
            left += [(video.name, "an extra of the film: stays in its folder") for video in videos if video not in moved]
    return {"folders": folders, "files": files, "left": left, "targets": sorted(targets)}


def _busy(sources: list[Path]) -> list[str]:
    from bankai.web import library_moves

    busy = set(library_moves._busy_paths())
    return [str(source) for source in sources if str(source) in busy]


def apply(kind: str, sources: list[Path], roots: list[Path], title: str, year: int | None) -> dict[str, Any]:
    """Rename a title's folders and files as ``plan`` says, journaled; what moved, and what did not."""
    from bankai.web import anime_layout

    if busy := _busy(sources):
        raise ValueError("a file of this title is being rewritten (encode, tracks): rename it once that is done: "
                         + Path(busy[0]).name)
    steps = plan(kind, sources, roots, title, year)
    folder = journal_dir()
    folder.mkdir(parents=True, exist_ok=True)
    log_path = folder / time.strftime(f"rename-%Y%m%d-%H%M%S-{os.getpid()}.jsonl")
    number = 1
    while log_path.exists():
        number += 1
        log_path = folder / time.strftime(f"rename-%Y%m%d-%H%M%S-{os.getpid()}-{number}.jsonl")
    renamed: dict[str, str] = {}
    skipped: list[str] = []
    done: list[tuple[Path, Path]] = []
    with log_path.open("a", encoding="utf-8") as journal:

        def rename(old: Path, new: Path) -> bool:
            # Only the case changes ("the office" -> "The Office"): on NTFS the new name is the old file
            # itself, so the rename goes through a name of its own.
            case_only = new.exists() and old.exists() and os.path.samefile(old, new) and old.name != new.name
            if new.exists() and not case_only:
                skipped.append(f"{old.name}: {new.name} is there already")
                return False
            new.parent.mkdir(parents=True, exist_ok=True)
            journal.write(json.dumps({"from": str(old), "to": str(new)}, ensure_ascii=False) + "\n")
            journal.flush()
            if case_only:
                passing = old.with_name(f".{old.name}.bankai-rename")
                os.rename(old, passing)
                old = passing
            os.rename(old, new)
            done.append((old, new))
            return True

        for old, new in steps["folders"]:
            inside = _videos(old)
            if rename(old, new):
                for video in inside:
                    renamed[str(video)] = str(new / video.relative_to(old))
        for old, new in steps["files"]:
            companions = anime_layout._companions(old)
            if not rename(old, new):
                continue
            original = next((was for was, now in renamed.items() if now == str(old)), str(old))
            renamed[original] = str(new)
            for extra in companions:
                rename(extra, new.with_name(new.stem + extra.name[len(old.stem):]))
    for old, _new in steps["files"]:
        # A folder its videos have all left goes, up to the root (nothing else of it was in it).
        _prune_empty(old.parent, roots)
    if not done:
        log_path.unlink(missing_ok=True)
    _follow(renamed)
    _refresh(roots, [new for _old, new in done])
    return {
        "moved": len(done),
        "files": len(renamed),
        "skipped": skipped,
        "left": [f"{name}: {why}" for name, why in steps["left"]],
        "journal": str(log_path) if done else None,
        "folders": steps["targets"],
    }


def _prune_empty(directory: Path, roots: list[Path]) -> None:
    """Remove a folder left empty by the renames, and its parents up to the root."""
    while directory not in roots and any(root in directory.parents for root in roots):
        try:
            directory.rmdir()
        except OSError:
            return
        directory = directory.parent


def _follow(renamed: dict[str, str]) -> None:
    """What bankai keeps by a file's path follows its rename: encodes, the track inventory."""
    from bankai.web import encode_library, track_cleanup

    if not renamed:
        return
    for follow in (encode_library.follow_renames, track_cleanup.follow_renames):
        try:
            follow(renamed)
        except Exception as exc:  # noqa: BLE001 -- a record left behind is read again later; the rename stands
            log.warning("rename: records did not follow: %s", exc)


def _refresh(roots: list[Path], changed: list[Path]) -> None:
    from bankai.web import jellyfin, library_walk
    from bankai.web import media as media_mod

    media_mod.invalidate_server_cache()
    for root in roots:
        try:
            library_walk.directories(root, rescan=True)
        except Exception:  # noqa: BLE001
            log.exception("Could not read %s again after a rename", root)
    try:
        jellyfin.queue(path if path.is_dir() else path.parent for path in changed)
    except Exception as exc:  # noqa: BLE001 -- Jellyfin's own scan finds them
        log.info("Jellyfin not told of the renames: %s", exc)


def journals() -> list[Path]:
    return sorted(journal_dir().glob("rename-*.jsonl"))


def undo(journal: Path, roots: list[Path]) -> dict[str, Any]:
    """Put one run back, its last rename first; a rename whose target is gone or whose source is taken
    is left (said so). The journal is kept, marked undone."""
    rows = [json.loads(line) for line in journal.read_text(encoding="utf-8").splitlines() if line.strip()]
    back = 0
    skipped: list[str] = []
    renamed: dict[str, str] = {}
    for row in reversed(rows):
        old, new = Path(row["from"]), Path(row["to"])
        case_only = new.exists() and old.exists() and os.path.samefile(old, new) and old.name != new.name
        if not new.exists() or (old.exists() and not case_only):
            skipped.append(f"{new.name}: {'gone' if not new.exists() else old.name + ' is there again'}")
            continue
        old.parent.mkdir(parents=True, exist_ok=True)
        if new.is_dir():
            for video in _videos(new):
                renamed[str(video)] = str(old / video.relative_to(new))
        elif new.suffix.casefold() in _VIDEO_EXTS:
            renamed[str(new)] = str(old)
        if case_only:
            passing = new.with_name(f".{new.name}.bankai-rename")
            os.rename(new, passing)
            os.rename(passing, old)
        else:
            os.rename(new, old)
        back += 1
        _prune_empty(new.parent, roots)
    journal.rename(journal.with_suffix(".undone"))
    _follow(renamed)
    _refresh(roots, [Path(row["from"]) for row in rows])
    return {"undone": back, "skipped": skipped}


def sources_of(card: dict[str, Any]) -> list[Path]:
    """A library card's videos: a film's files, a show's episodes on disk (and its other files)."""
    paths = [row.get("path") for row in card.get("files") or []]
    paths += [row.get("path") for row in card.get("episodes") or [] if not row.get("missing")]
    return sorted({Path(path) for path in paths if path})


__all__ = ["apply", "journals", "plan", "sources_of", "undo"]
