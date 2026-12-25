"""Which AniList episode each anime file is.

The anime library is laid out by bankai (see anime_layout), so a file's place
says what it is -- but only while the layout is current, and a name says
nothing about a file filed by hand. The index says it outright: each file,
by its path below the anime root, is one or more episodes of AniList entries.
The same relative path is used in staging (``<staging>/Shows/...``), so a
file keeps its identity when Transfer moves it into the library.

Written when a download is published, when the layout moves a file, when an
episode is deleted and when a folder is matched by hand; seeded once from
Shoko's links by the migration.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.kept_json import KeptJson

Pairs = list[tuple[int, int]]


def _path() -> Path:
    return bgjobs.jobs_root().parent / "anime_files.json"


def _lock():
    from bankai.web.erai import _STATE_LOCK

    return _STATE_LOCK


def anime_root() -> Path:
    return Path(get_settings().transfer.anime_shows_dir)


def staging_root() -> Path:
    return Path(get_settings().output.directory) / "Shows"


def key(path: str | Path) -> str | None:
    """A file's key: its path below the anime root or staging, with forward slashes.

    With strings, not pathlib: it runs once per library file for every
    drawer, and Path.relative_to took 0.8 s of each for 4,700 files.
    """
    text = os.path.normpath(os.fspath(path))
    folded = os.path.normcase(text)
    for root in (anime_root(), staging_root()):
        base = os.path.normpath(os.fspath(root))
        if folded == os.path.normcase(base):
            return "."
        prefix = base.rstrip(os.sep) + os.sep
        if folded.startswith(os.path.normcase(prefix)):
            return text[len(prefix):].replace(os.sep, "/")
    return None


def locations(rel: str) -> list[Path]:
    """Where a key can be: in the library and in staging."""
    parts = PurePosixPath(rel).parts
    return [anime_root().joinpath(*parts), staging_root().joinpath(*parts)]


def _rows(raw: object) -> dict[str, Pairs]:
    rows: dict[str, Pairs] = {}
    for rel, pairs in (raw.items() if isinstance(raw, dict) else ()):
        clean = [(int(a), int(e)) for a, e in pairs or [] if str(a).isdigit() and str(e).isdigit()]
        if clean:
            rows[str(rel)] = clean
    return rows


_CACHE = KeptJson(lambda: _path(), _rows, dict)


def _read() -> dict[str, Pairs]:
    return _CACHE.get()


def _write(rows: dict[str, Pairs]) -> None:
    data = {rel: [list(pair) for pair in pairs] for rel, pairs in sorted(rows.items())}
    write_json(_path(), data, ensure_ascii=False, separators=(",", ":"))
    _CACHE.forget()


def load() -> dict[str, Pairs]:
    """Key -> [(AniList id, episode)]; a copy, safe to change."""
    with _lock():
        return {rel: list(pairs) for rel, pairs in _read().items()}


@contextmanager
def editing() -> Iterator[dict[str, Pairs]]:
    """The index to change in place, saved when the block ends without error."""
    with _lock():
        rows = {rel: list(pairs) for rel, pairs in _read().items()}
        yield rows
        _write(rows)


def record(path: str | Path, pairs: Pairs) -> None:
    rel = key(path)
    if rel is None:
        return
    with editing() as rows:
        if pairs:
            rows[rel] = [(int(a), int(e)) for a, e in pairs]
        else:
            rows.pop(rel, None)


def forget(path: str | Path) -> None:
    record(path, [])


def of(path: str | Path) -> Pairs:
    rel = key(path)
    return list(_read().get(rel, [])) if rel else []


def by_entry(rows: dict[str, Pairs] | None = None) -> dict[int, dict[int, list[str]]]:
    """AniList id -> episode -> the keys of its files."""
    found: dict[int, dict[int, list[str]]] = {}
    for rel, pairs in (rows if rows is not None else _read()).items():
        for aid, episode in pairs:
            found.setdefault(aid, {}).setdefault(episode, []).append(rel)
    return found


def existing(rel: str) -> list[Path]:
    """The copies of a key that are on disk: the library's, then staging's."""
    return [path for path in locations(rel) if path.is_file()]


def held(rows: dict[str, Pairs] | None = None) -> dict[int, dict[int, list[Path]]]:
    """Every entry's episodes with a file, in the library or staged, from the held library tree: for a pass over
    all of them. ``on_disk`` asks the drive about each file: seven thousand of them at 13 ms each kept G: busy for
    minutes, every ten minutes (Dec 2026)."""
    from bankai.web import library_walk

    there = {row["path"] for row in library_walk.files([anime_root(), staging_root()])}
    found: dict[int, dict[int, list[Path]]] = {}
    for rel, pairs in (rows if rows is not None else _read()).items():
        paths = [path for path in locations(rel) if str(path) in there]
        for aid, episode in pairs if paths else ():
            found.setdefault(aid, {}).setdefault(episode, []).extend(paths)
    return found


def on_disk(anilist_id: int, *, rows: dict[str, Pairs] | None = None) -> dict[int, list[Path]]:
    """One entry's episodes that have a file, and those files."""
    found: dict[int, list[Path]] = {}
    for episode, keys in by_entry(rows).get(int(anilist_id), {}).items():
        paths = [path for rel in keys for path in existing(rel)]
        if paths:
            found[episode] = paths
    return found


def library_episodes(
    anilist_ids: Iterable[int], *, rows: dict[str, Pairs] | None = None, from_tree: bool = False
) -> tuple[dict[int, dict[int, list[Path]]], dict[Path, set[str]]]:
    """Each entry's episodes with a file in the library itself, and those files.

    Also returns the names in each folder looked at, which hold the subtitle
    files beside an episode. A folder is listed once rather than a stat per
    file: over /mnt/g a stat is ~5 ms, and the long shows have a thousand episodes.
    ``from_tree``: from the held library tree, up to a few minutes old, for a pass over the whole library.
    """
    from bankai.web import library_walk

    entries = by_entry(rows)
    listed: dict[Path, set[str]] = {}
    names = library_walk.lister([anime_root()]) if from_tree else None

    def present(path: Path) -> bool:
        if path.parent not in listed and names is not None:
            listed[path.parent] = set(names(path.parent) or ())
        elif path.parent not in listed:
            try:
                listed[path.parent] = {child.name for child in path.parent.iterdir()}
            except OSError:
                listed[path.parent] = set()
        return path.name in listed[path.parent]

    found: dict[int, dict[int, list[Path]]] = {}
    for aid in {int(aid) for aid in anilist_ids}:
        found[aid] = {}
        for episode, keys in entries.get(aid, {}).items():
            paths = [path for rel in keys if present(path := locations(rel)[0])]
            if paths:
                found[aid][episode] = paths
    return found, listed


def in_library(anilist_ids: Iterable[int], *, rows: dict[str, Pairs] | None = None) -> dict[int, set[int]]:
    """Each entry's episodes with a file in the library itself, staging not counted.

    What a download leaves out: a copy only in staging is a download not yet
    published, which a download of it again must carry on with.
    """
    found, _listed = library_episodes(anilist_ids, rows=rows)
    return {aid: set(episodes) for aid, episodes in found.items()}


__all__ = [
    "Pairs",
    "anime_root",
    "by_entry",
    "editing",
    "existing",
    "forget",
    "in_library",
    "key",
    "library_episodes",
    "load",
    "locations",
    "of",
    "on_disk",
    "record",
    "staging_root",
]
