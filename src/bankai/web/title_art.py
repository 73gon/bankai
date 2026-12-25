"""What the UI draws a title with: its backdrop, logo, poster and facts, read from the library index (library.db).

Read only: the index and the artwork pool are written by ``library_index`` / ``artwork_pool``. ``every`` is the whole
library in one small answer (the Now page and the palette join it to their rows by TMDB or AniList id), ``one`` a
title's facts for the head of its page.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

from bankai.web import library_index

_KEPT: dict[str, Any] = {"stamp": None, "titles": []}


def _stamp(path: Path) -> tuple[int, int] | None:
    """The database's and its journal's last write: SQLite in WAL mode leaves the database alone for a while."""
    try:
        wal = path.with_name(path.name + "-wal")
        return path.stat().st_mtime_ns, wal.stat().st_mtime_ns if wal.exists() else 0
    except OSError:
        return None


def _open(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    connection.row_factory = sqlite3.Row
    return connection


def _best(rows: list[sqlite3.Row]) -> dict[tuple[str, str], str]:
    """(title, slot) -> its picture: the one chosen by hand, then a clean one, then the best voted."""
    best: dict[tuple[str, str], tuple[tuple, str]] = {}
    for row in rows:
        rank = (
            row["by_hand"],
            row["verdict"] != "dark_logo",
            row["verdict"] == "clean",
            row["verdict"] != "extra_text",
            row["slot"] != "logo" or row["lang"] == "en",
            (row["vote_average"] or 0) * min(row["vote_count"] or 0, 10),
        )
        key = (row["title_id"], row["slot"])
        if key not in best or rank > best[key][0]:
            best[key] = (rank, row["url"])
    return {key: url for key, (_rank, url) in best.items()}


def every() -> list[dict[str, Any]]:
    """Every title with a picture: ids, name, year and its backdrop, logo and poster. Kept until the index changes."""
    path = library_index.path()
    stamp = _stamp(path)
    if stamp is None:
        return []
    if _KEPT["stamp"] == stamp:
        return _KEPT["titles"]
    try:
        with closing(_open(path)) as db:
            titles = db.execute("SELECT id, kind, library, name, year, tmdb_id, anilist_id, anilist_ids FROM titles").fetchall()
            pictures = _best(db.execute(
                "SELECT title_id, slot, url, lang, vote_average, vote_count, by_hand, verdict FROM artwork_pool"
                " WHERE slot IN ('backdrop', 'logo', 'poster')").fetchall())
    except sqlite3.Error:
        return _KEPT["titles"]
    out = [{
        "id": row["id"], "kind": row["kind"], "library": row["library"], "name": row["name"], "year": row["year"],
        "tmdb_id": row["tmdb_id"], "anilist_ids": json.loads(row["anilist_ids"] or "[]") or [i for i in [row["anilist_id"]] if i],
        **{slot: pictures.get((row["id"], slot)) for slot in ("backdrop", "logo", "poster")},
    } for row in titles]
    _KEPT.update(stamp=stamp, titles=out)
    return out


def _files(db: sqlite3.Connection, title_id: str) -> list[dict[str, Any]]:
    """A film's files as the track reader found them: picture, length, audio and subtitle tracks."""
    out = []
    for file in db.execute("SELECT path, container, duration, video_codec, bit_depth, width, height, hdr FROM files"
                           " WHERE title_id = ? AND probed = 1 ORDER BY size DESC", (title_id,)).fetchall():
        tracks = [dict(item) for item in db.execute(
            "SELECT kind, lang, codec, channels, name, forced FROM tracks WHERE path = ? ORDER BY idx", (file["path"],))]
        out.append({**dict(file), "tracks": tracks})
    return out


def one(title_id: str) -> dict[str, Any] | None:
    """A title's facts: plot and tagline in English and German, rating, runtime, age, genres, its people, a film's files."""
    path = library_index.path()
    if _stamp(path) is None:
        return None
    try:
        with closing(_open(path)) as db:
            row = db.execute("SELECT * FROM titles WHERE id = ?", (title_id,)).fetchone()
            if row is None:
                return None
            text = {item["lang"]: {"title": item["title"], "plot": item["plot"], "tagline": item["tagline"]}
                    for item in db.execute("SELECT lang, title, plot, tagline FROM title_text WHERE title_id = ?", (title_id,))}
            files = _files(db, title_id) if row["kind"] == "movie" else []
            people = [dict(item) for item in db.execute(
                "SELECT role, name, character FROM people WHERE title_id = ? ORDER BY ord LIMIT 12", (title_id,))]
    except sqlite3.Error:
        return None
    return {
        "id": title_id, "text": text, "people": people, "rating": row["rating"], "runtime": row["runtime"],
        "age_rating": row["age_rating"], "genres": json.loads(row["genres"] or "[]"), "original_title": row["original_title"],
        "trailer_youtube": row["trailer_youtube"], "imdb_id": row["imdb_id"], "files": files,
    }
