"""The library index: one SQLite file (``library.db`` in the state directory) that says what the
library holds, for ZonTV to read instead of asking Jellyfin. bankai is its only writer; readers open
it read-only (WAL, so a reader never waits on a build).

What it holds -- films, shows and anime collections as ``titles``, their texts in German and English,
cast, ``seasons``, ``episodes``, every video ``file`` with what playback needs (from file_probe), its
audio and subtitle ``tracks``, subtitle files beside it (``sidecars``), and ``artwork`` with a version
(the picture file's mtime_ns), and ``artwork_pool`` (web/artwork_pool.py), every picture a title could show,
for ZonTV's picking -- and ``changes``: every row added, changed or gone, by ``seq``, so a
reader asks only what changed since its last sync. ``meta.min_seq``: older changes were trimmed (after
30 days); a reader behind it reads everything again.

Ids are text: a film ``tmdb:movie:<id>``, a show ``tmdb:tv:<id>`` (``folder:<kind>:<name>`` without a
TMDB match), an anime collection ``anime:<collection id>``; a season ``<title>:s<N>``, an episode
``<title>:s<N>e<M>``; a file is its path. Season 0 is the specials.

``added_at`` (titles, episodes) is set once and kept: by renames, encodes and moves alike. Files bankai
saw arrive get the time it first saw them; those already there on the first build take Jellyfin's
``DateCreated``. A title's is its first episode's or file's.

A pass (``keep``, every 15 minutes in bankai-web): TMDB details of the titles due (tmdb_details), the
episode stills of Movies & Shows (TMDB's, saved as ``<episode>-thumb.jpg`` beside the file, as anime's
frame grabs are), ffprobe of files not yet read (file_probe; none while someone watches in Jellyfin),
then the rows built and written where they changed; last, some textless pictures read for hidden text.
"""

from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import time
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any

from bankai import net
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.metadata import tmdb, tmdb_details

log = get_logger(__name__)

SCHEMA_VERSION = 1
_KEEP_CHANGES = 30 * 86400
_FIRST = 180.0
_EVERY = 900.0
# Per pass: TMDB titles fetched, stills saved, and how long files are read.
_DETAILS_PER_PASS = 120
_STILLS_PER_PASS = 300
_PROBE_SECONDS = 600.0
_PROBE_BATCH = 20

_SEASON_DIR = re.compile(r"season\s*(\d+)", re.IGNORECASE)
_EPISODE = re.compile(r"S(\d{1,4})E(\d{1,4})([a-d])?(?:-E?(\d{1,4}))?(?![0-9])", re.IGNORECASE)
_TAGS = re.compile(r"<[^>]+>")
_SUBTITLE = {".srt", ".ass", ".ssa", ".vtt", ".sub", ".sup", ".idx"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS titles (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, library TEXT NOT NULL, name TEXT NOT NULL,
    tmdb_id INTEGER, tmdb_kind TEXT, imdb_id TEXT, tvdb_id INTEGER, anilist_id INTEGER, anilist_ids TEXT,
    folders TEXT, roots TEXT, year INTEGER, release_date TEXT, runtime INTEGER, rating REAL,
    original_title TEXT, original_language TEXT, age_rating TEXT, genres TEXT,
    collection_tmdb_id INTEGER, collection_name TEXT, keywords TEXT, trailer_youtube TEXT,
    added_at TEXT, seq INTEGER);
CREATE TABLE IF NOT EXISTS title_text (
    title_id TEXT NOT NULL, lang TEXT NOT NULL, title TEXT, plot TEXT, tagline TEXT,
    PRIMARY KEY (title_id, lang));
CREATE TABLE IF NOT EXISTS people (
    title_id TEXT NOT NULL, ord INTEGER NOT NULL, role TEXT NOT NULL, name TEXT NOT NULL,
    character TEXT, tmdb_person_id INTEGER, PRIMARY KEY (title_id, ord));
CREATE TABLE IF NOT EXISTS seasons (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL, number INTEGER NOT NULL, name_en TEXT, name_de TEXT,
    episode_count INTEGER, episodes_in_library INTEGER, anilist_id INTEGER, seq INTEGER);
CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL, season INTEGER NOT NULL, number INTEGER NOT NULL, part TEXT,
    number_last INTEGER, air_date TEXT, runtime INTEGER, anilist_id INTEGER, anilist_episode INTEGER,
    added_at TEXT, seq INTEGER);
CREATE TABLE IF NOT EXISTS episode_text (
    episode_id TEXT NOT NULL, lang TEXT NOT NULL, title TEXT, plot TEXT, PRIMARY KEY (episode_id, lang));
CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY, title_id TEXT NOT NULL, episode_id TEXT, root TEXT, size INTEGER, mtime REAL,
    probed INTEGER NOT NULL DEFAULT 0, container TEXT, duration REAL, video_codec TEXT, profile TEXT,
    level INTEGER, bit_depth INTEGER, width INTEGER, height INTEGER, hdr TEXT, dv_profile INTEGER,
    seq INTEGER);
CREATE TABLE IF NOT EXISTS tracks (
    path TEXT NOT NULL, idx INTEGER NOT NULL, kind TEXT NOT NULL, lang TEXT, codec TEXT, channels INTEGER,
    name TEXT, is_default INTEGER, forced INTEGER, PRIMARY KEY (path, idx));
CREATE TABLE IF NOT EXISTS sidecars (
    path TEXT PRIMARY KEY, file_path TEXT NOT NULL, lang TEXT, forced INTEGER, sdh INTEGER, format TEXT);
CREATE TABLE IF NOT EXISTS artwork (
    title_id TEXT NOT NULL, slot TEXT NOT NULL, path TEXT NOT NULL, root TEXT, url TEXT,
    version INTEGER, verdict TEXT, seq INTEGER, PRIMARY KEY (title_id, slot, path));
CREATE TABLE IF NOT EXISTS artwork_pool (
    title_id TEXT NOT NULL, slot TEXT NOT NULL, url TEXT NOT NULL, lang TEXT, has_text INTEGER,
    width INTEGER, height INTEGER, vote_average REAL, vote_count INTEGER, by_hand INTEGER NOT NULL DEFAULT 0,
    verdict TEXT, seq INTEGER, PRIMARY KEY (title_id, slot, url));
CREATE TABLE IF NOT EXISTS changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS seasons_title ON seasons (title_id);
CREATE INDEX IF NOT EXISTS episodes_title ON episodes (title_id);
CREATE INDEX IF NOT EXISTS files_title ON files (title_id);
CREATE INDEX IF NOT EXISTS files_episode ON files (episode_id);
CREATE INDEX IF NOT EXISTS sidecars_file ON sidecars (file_path);
CREATE INDEX IF NOT EXISTS titles_added ON titles (added_at);
CREATE INDEX IF NOT EXISTS episodes_added ON episodes (added_at);
CREATE TABLE IF NOT EXISTS _entities (kind TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (kind, key));
CREATE TABLE IF NOT EXISTS _added (key TEXT PRIMARY KEY, at TEXT NOT NULL);
"""

# Each kind of entity: its main table and key column, and the child tables that go with it.
_KINDS: dict[str, tuple[str, str, list[tuple[str, str]]]] = {
    "title": ("titles", "id", [("title_text", "title_id"), ("people", "title_id")]),
    "season": ("seasons", "id", []),
    "episode": ("episodes", "id", [("episode_text", "episode_id")]),
    "file": ("files", "path", [("tracks", "path"), ("sidecars", "file_path")]),
    "artwork": ("artwork", "key", []),
    # One entity per title: all its rows together, so a month's new votes are one change a title.
    "artwork_pool": ("artwork_pool", "title_id", []),
}
_ART_KEY = "\x1f"


def path() -> Path:
    return bgjobs.jobs_root().parent / "library.db"


# -- the rows -------------------------------------------------------------------------------------


class Rows:
    """Everything the index is to hold, as entities: kind -> key -> {table: [row, ...]}."""

    def __init__(self) -> None:
        self.entities: dict[str, dict[str, dict[str, list[dict[str, Any]]]]] = {kind: {} for kind in _KINDS}
        # Keys whose "added" is wanted: title or episode id -> the files they were seen in.
        self.added: dict[str, list[str]] = {}

    def put(self, kind: str, key: str, main: dict[str, Any], **children: list[dict[str, Any]]) -> None:
        table = _KINDS[kind][0]
        self.entities[kind][key] = {table: [main], **children}

    def pool(self, title_id: str, ref: tuple[str, int] | None, chosen: dict[str, str]) -> None:
        """The pictures a title could show (web.artwork_pool)."""
        from bankai.web import artwork_pool

        if found := artwork_pool.rows(title_id, ref, chosen):
            self.entities["artwork_pool"][title_id] = {"artwork_pool": found}


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso(value: str) -> str:
    """Jellyfin's DateCreated ("2026-09-26T12:40:07.4181702Z") as the index writes times."""
    return value[:19] + "Z" if len(value) >= 19 else value


def _json(value: Any) -> str | None:
    return json.dumps(value, ensure_ascii=False) if value not in (None, [], {}) else None


def _plain(text: object) -> str | None:
    value = _TAGS.sub("", str(text or "")).replace("&quot;", '"').replace("&amp;", "&").strip()
    return value or None


def _sidecar(video: Path, name: str) -> dict[str, Any] | None:
    """A subtitle file beside ``video``: ``<stem>.de.forced.srt`` -> de, forced."""
    if not name.startswith(video.stem + ".") or Path(name).suffix.lower() not in _SUBTITLE:
        return None
    parts = [part.casefold() for part in name[len(video.stem) + 1:].split(".")[:-1]]
    lang = next((part for part in parts if part.isalpha() and len(part) in (2, 3) and part not in ("sdh", "cc")), None)
    return {
        "path": str(video.with_name(name)), "file_path": str(video), "lang": lang,
        "forced": int("forced" in parts), "sdh": int("sdh" in parts or "cc" in parts or "hi" in parts),
        "format": Path(name).suffix.lower().lstrip("."),
    }


def _file(rows: Rows, title_id: str, episode_id: str | None, video: dict[str, Any], subtitles: list[str]) -> None:
    from bankai.web import file_probe

    probe = file_probe.known(video["path"], video.get("size"), video.get("mtime")) or {}
    main = {
        "path": video["path"], "title_id": title_id, "episode_id": episode_id, "root": video.get("root"),
        "size": video.get("size"), "mtime": video.get("mtime"), "probed": int(bool(probe)),
        **{name: probe.get(name) for name in ("container", "duration", "video_codec", "profile", "level",
                                              "bit_depth", "width", "height", "hdr", "dv_profile")},
    }
    tracks = [{
        "path": video["path"], "idx": row.get("index"), "kind": row.get("kind"), "lang": row.get("lang"),
        "codec": row.get("codec"), "channels": row.get("channels"), "name": row.get("name"),
        "is_default": int(bool(row.get("default"))), "forced": int(bool(row.get("forced"))),
    } for row in probe.get("streams") or [] if row.get("index") is not None]
    sidecars = [row for name in subtitles if (row := _sidecar(Path(video["path"]), name))]
    rows.put("file", video["path"], main, tracks=tracks, sidecars=sidecars)


def _artwork(rows: Rows, title_id: str, slot: str, picture: Path, root: str | None, stats: dict[str, int],
             verdict: str | None = None, url: str | None = None) -> None:
    version = stats.get(str(picture))
    if version is None:
        return
    key = _ART_KEY.join((title_id, slot, str(picture)))
    rows.put("artwork", key, {"key": key, "title_id": title_id, "slot": slot, "path": str(picture), "root": root,
                              "url": url, "version": version, "verdict": verdict})


def _pictures(folders: set[Path]) -> dict[str, int]:
    """Every picture file in ``folders`` (a show's and its seasons'), by path -> mtime_ns. On the library's
    disks: in a thread only."""
    out: dict[str, int] = {}
    for folder in folders:
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if entry.name.lower().endswith((".jpg", ".jpeg", ".png")):
                        try:
                            out[entry.path] = entry.stat().st_mtime_ns
                        except OSError:
                            pass
        except OSError:
            continue
    return out


def _subtitles_by_dir(roots: list[str]) -> dict[str, list[str]]:
    from bankai.web import library_walk

    out: dict[str, list[str]] = {}
    for root in roots:
        try:
            for directory, node in library_walk.directories(root).items():
                out[directory] = list(node.get("subtitles") or ())
        except Exception as error:
            log.info("library index: subtitles of %s: %s", root, error)
    return out


def _texts(rows_text: list[dict], title_id: str, details: dict, fallback: str) -> list[dict]:
    out = []
    for lang in ("de", "en"):
        text = (details.get("text") or {}).get(lang) or {}
        title = text.get("title") or (fallback if lang == "en" else None)
        if title or text.get("plot"):
            out.append({"title_id": title_id, "lang": lang, "title": title, "plot": text.get("plot"),
                        "tagline": text.get("tagline")})
    rows_text.extend(out)
    return out


def _people(title_id: str, details: dict) -> list[dict]:
    return [{"title_id": title_id, "ord": number, "role": row["role"], "name": row["name"],
             "character": row.get("character"), "tmdb_person_id": row.get("person")}
            for number, row in enumerate(details.get("people") or [])]


def _age(key: str, details: dict, written: dict) -> str | None:
    rating = (written.get(key) or {}).get("rating")
    if rating:
        return str(rating)
    fsk = str(details.get("fsk") or "")
    return f"FSK-{fsk}" if fsk.isdigit() else None


def _genres(key: str, kind: str, tmdb_id: int | None, state: dict) -> list[str]:
    written = (state.get(key) or {}).get("written")
    if written:
        return list(written)
    return list(tmdb.genres(kind, str(tmdb_id)) or []) if tmdb_id else []


def _walked(roots: list[str]) -> dict[str, list[dict[str, Any]]]:
    """Every video under the show roots, by show folder (root/first part)."""
    from bankai.web import library_walk

    out: dict[str, list[dict[str, Any]]] = {}
    try:
        for row in library_walk.files(sorted(set(roots))):
            parts = Path(row["rel_path"]).parts
            if len(parts) > 1:
                out.setdefault(str(Path(row["root"]) / parts[0]), []).append(row)
    except Exception as error:
        log.info("library index: show folders: %s", error)
    return out


def _episode_files(videos: list[dict[str, Any]], card: dict[str, Any], walked: dict[str, list[dict[str, Any]]]
                   ) -> list[tuple[dict[str, Any], int, int, int | None, str]]:
    """A show's files with (season, first episode, last episode or None, part letter or ""), one per file:
    the library page lists a two-episode file once per episode and leaves the second half of a split
    episode (SpongeBob's S07E127b) out; both are read from the file name here."""
    by_path: dict[str, dict[str, Any]] = {}
    for video in videos:
        by_path.setdefault(video["path"], video)
    folders = {str(Path(v["root"]) / Path(v["rel_path"]).parts[0]) for v in videos
               if v.get("root") and len(Path(v.get("rel_path") or "").parts) > 1}
    for folder in folders:
        for row in walked.get(folder, []):
            by_path.setdefault(row["path"], row)
    out = []
    for path, video in by_path.items():
        match = _EPISODE.search(Path(path).name)
        if match:
            season, number = int(match[1]), int(match[2])
            last = int(match[4]) if match[4] else None
            part = (match[3] or "").lower()
        else:
            numbers = [v.get("episode") for v in videos if v.get("path") == path and isinstance(v.get("episode"), int)]
            season = video.get("season_number")
            if not isinstance(season, int) or not numbers:
                continue
            number, last, part = min(numbers), (max(numbers) if len(numbers) > 1 else video.get("episode_last")), ""
        out.append((video, season, number, last if last and last != number else None, part))
    return out


def _mas(rows: Rows, cards: dict[str, Any]) -> None:
    from bankai.web import age_ratings, genres, mas_artwork

    rated = age_ratings.load().get("written") or {}
    state = genres.state()
    by_hand = mas_artwork.load()
    roots = sorted({str(row["root"]) for card in [*cards.get("movies", []), *cards.get("shows", [])]
                    for row in (card.get("files") or card.get("episodes") or []) if row.get("root")})
    subtitles = _subtitles_by_dir(roots)
    walked = _walked([str(root) for card in cards.get("shows") or [] for root in card.get("roots") or []])
    for kind, section in (("movie", "movie"), ("show", "tv")):
        for card in cards.get("movies" if kind == "movie" else "shows") or []:
            videos = [row for row in (card.get("files") if kind == "movie" else card.get("episodes")) or []
                      if row.get("path") and not row.get("missing")]
            if not videos:
                continue
            tmdb_id = card.get("tmdb_id")
            title_id = f"tmdb:{section}:{tmdb_id}" if tmdb_id else f"folder:{kind}:{card['key']}"
            details = tmdb_details.get(section, tmdb_id) if tmdb_id else {}
            text: list[dict] = []
            _texts(text, title_id, details, card.get("title") or card["key"])
            collection = details.get("collection") or {}
            main = {
                "id": title_id, "kind": kind, "library": "movies" if kind == "movie" else "shows",
                "name": card.get("title") or card["key"], "tmdb_id": tmdb_id, "tmdb_kind": section if tmdb_id else None,
                "imdb_id": details.get("imdb_id"), "tvdb_id": details.get("tvdb_id"), "anilist_id": None, "anilist_ids": None,
                "folders": _json(sorted(card.get("folders") or [])), "roots": _json(sorted(card.get("roots") or [])),
                "year": card.get("year"), "release_date": details.get("release_date"), "runtime": details.get("runtime"),
                "rating": details.get("rating"), "original_title": details.get("original_title"),
                "original_language": details.get("original_language"),
                "age_rating": _age(f"tmdb:{section}:{tmdb_id}", details, rated) if tmdb_id else None,
                "genres": _json(_genres(f"tmdb:{section}:{tmdb_id}", section, tmdb_id, state)),
                "collection_tmdb_id": collection.get("id"), "collection_name": collection.get("name"),
                "keywords": _json(details.get("keywords")), "trailer_youtube": details.get("trailer"),
            }
            rows.put("title", title_id, main, title_text=text, people=_people(title_id, details))
            rows.added[title_id] = [row["path"] for row in videos]
            if tmdb_id:
                rows.pool(title_id, (section, int(tmdb_id)), by_hand.get(f"{section}:{tmdb_id}") or {})
            folders = {Path(row["root"]) / Path(row["rel_path"]).parts[0] for row in videos
                       if row.get("root") and len(Path(row.get("rel_path") or "").parts) > 1}
            season_dirs = {Path(row["path"]).parent for row in videos} - folders
            stats = _pictures(folders | season_dirs)
            marks = card.get("artwork_text") or {}
            for slot, pictures in mas_artwork.files(kind, card).items():
                for picture in pictures:
                    root = next((r for r in roots if str(picture).startswith(r + "/")), None)
                    _artwork(rows, title_id, slot, picture, root, stats, marks.get(slot) if isinstance(marks, dict) else None)
            if kind == "movie":
                for video in videos:
                    _file(rows, title_id, None, video, subtitles.get(str(Path(video["path"]).parent), []))
                continue
            seasons_tmdb = details.get("seasons") or {}
            listed = {int(row["number"]): row for row in details.get("season_list") or []}
            held: dict[int, int] = {}
            for video, season, number, last, part in _episode_files(videos, card, walked):
                held[season] = held.get(season, 0) + 1
                episode_id = f"{title_id}:s{season}e{number}{part}"
                facts = ((seasons_tmdb.get(str(season)) or {}).get("episodes") or {}).get(str(number)) or {}
                texts = [{"episode_id": episode_id, "lang": lang, "title": text_row.get("title"), "plot": text_row.get("plot")}
                         for lang, text_row in (facts.get("text") or {}).items() if text_row.get("title") or text_row.get("plot")]
                if not part and not any(row["lang"] == "en" for row in texts) and video.get("episode_title"):
                    texts.append({"episode_id": episode_id, "lang": "en", "title": video["episode_title"], "plot": None})
                rows.put("episode", episode_id, {
                    "id": episode_id, "title_id": title_id, "season": season, "number": number, "part": part or None,
                    "number_last": last, "air_date": facts.get("air_date") or video.get("aired"),
                    "runtime": facts.get("runtime"), "anilist_id": None, "anilist_episode": None,
                }, episode_text=texts)
                rows.added[episode_id] = [video["path"]]
                _file(rows, title_id, episode_id, video, subtitles.get(str(Path(video["path"]).parent), []))
                thumb = Path(video["path"]).with_name(Path(video["path"]).stem + "-thumb.jpg")
                still = facts.get("still")
                _artwork(rows, episode_id, "still", thumb, video.get("root"), stats,
                         url=tmdb.url(still, "original") if still else None)
            for season in sorted(set(held) | set(listed)):
                if season not in held:
                    continue
                names = (seasons_tmdb.get(str(season)) or {}).get("name") or {}
                rows.put("season", f"{title_id}:s{season}", {
                    "id": f"{title_id}:s{season}", "title_id": title_id, "number": season,
                    "name_en": names.get("en") or (listed.get(season) or {}).get("name") or ("Specials" if season == 0 else f"Season {season}"),
                    "name_de": names.get("de"), "episode_count": (listed.get(season) or {}).get("episodes") or held[season],
                    "episodes_in_library": held[season], "anilist_id": None,
                })


def _anime(rows: Rows) -> None:
    from bankai.metadata import anilist, animelists
    from bankai.web import (
        age_ratings,
        anime_artwork,
        anime_collections,
        anime_files,
        anime_layout,
        genre_sync,
        genres,
        library_walk,
    )

    root = anime_files.anime_root()
    store = anime_collections.load()
    files = anime_files.load()
    layout = anime_layout.Layout.build(store, files)
    rated = age_ratings.load().get("written") or {}
    state = genres.state()
    marks = anime_artwork.text_marks()
    by_hand = anime_artwork.load()
    walked = {row["rel_path"].replace(os.sep, "/"): row for row in library_walk.files([root])}
    subtitles = _subtitles_by_dir([str(root)])
    by_collection: dict[int, list[tuple[str, list[tuple[int, int]]]]] = {}
    for rel, pairs in files.items():
        if rel not in walked or not pairs:
            continue
        cid = layout.of.get(int(pairs[0][0]))
        if cid is not None:
            by_collection.setdefault(cid, []).append((rel, [(int(a), int(e)) for a, e in pairs]))
    for cid, held_files in by_collection.items():
        row = store.collections.get(cid)
        if row is None or not row.members:
            continue
        plan = layout.plans[cid]
        folder = layout.folders.get(cid) or f"Collection {cid}"
        main_aid = row.title if row.title is not None else row.members[0]
        media = anilist.media(main_aid)
        title_id = genres.anime_key(cid)
        rating, rated_tmdb = age_ratings.nfo_rating(cid)
        tmdb_id = rated_tmdb or animelists.ids(main_aid).get("tmdb_tv")
        details = tmdb_details.get("tv", tmdb_id) if tmdb_id else {}
        de = (details.get("text") or {}).get("de") or {}
        text = [{"title_id": title_id, "lang": "en", "title": folder, "plot": _plain(media.get("description")), "tagline": None}]
        if de.get("title") or de.get("plot"):
            text.append({"title_id": title_id, "lang": "de", "title": de.get("title"), "plot": de.get("plot"), "tagline": None})
        year = media.get("year")
        rows.put("title", title_id, {
            "id": title_id, "kind": "show", "library": "anime", "name": folder, "tmdb_id": tmdb_id,
            "tmdb_kind": "tv" if tmdb_id else None, "imdb_id": details.get("imdb_id"), "tvdb_id": animelists.ids(main_aid).get("tvdb"),
            "anilist_id": main_aid, "anilist_ids": _json(list(row.members)), "folders": _json([folder]), "roots": _json([str(root)]),
            "year": int(year) if str(year or "").isdigit() else None, "release_date": media.get("start") if isinstance(media.get("start"), str) else None,
            "runtime": media.get("duration"), "rating": details.get("rating"), "original_title": media.get("romaji"),
            "original_language": "ja", "age_rating": rating or _age(title_id, details, rated),
            "genres": _json((state.get(title_id) or {}).get("written") or genre_sync.anime_genres(cid, list(media.get("genres") or []))),
            "collection_tmdb_id": None, "collection_name": None,
            "keywords": _json(details.get("keywords")), "trailer_youtube": details.get("trailer"),
        }, title_text=text, people=_people(title_id, details))
        rows.pool(title_id, anime_artwork.show_ref(row), by_hand.get(str(cid)) or {})
        show_dir = root / folder
        season_dirs: set[Path] = set()
        held: dict[int, int] = {}
        names: dict[int, dict[int, tuple[str | None, str | None]]] = {}
        paths: list[str] = []
        stills: list[tuple[str, str]] = []
        placed = []
        for rel, pairs in held_files:
            aid, first = pairs[0]
            place = plan.place(aid, first)
            if first == 0 and plan.offsets.get(aid):
                # An episode 0 (a recap) of an entry carried on in the season before it: its place would be
                # that season's last episode (Slime Season 2 Part 2's: S02E12). A special.
                place = None
            elif place is None:
                match = _EPISODE.search(PurePosixPath(rel).name)
                if not match:
                    continue
                place = (int(match[1]), int(match[2]))
            placed.append((rel, pairs, place))
        specials = max([p[1] for _r, _p, p in placed if p and p[0] == 0], default=0)
        for rel, pairs, place in sorted(placed, key=lambda row: row[0]):
            aid, first = pairs[0]
            last = pairs[-1][1] if len(pairs) > 1 and pairs[-1][0] == aid else None
            if place is None:
                specials += 1
                place = (0, specials)
            season, number = place
            number_last = number + (last - first) if last else None
            held[season] = held.get(season, 0) + 1
            if aid not in names:
                names[aid] = {n: (title, date) for n, title, date in anilist.episodes(aid) or []}
            title, aired = names[aid].get(first, (None, None))
            episode_id = f"{title_id}:s{season}e{number}"
            video = {**walked[rel], "root": str(root)}
            season_dirs.add(Path(video["path"]).parent)
            rows.put("episode", episode_id, {
                "id": episode_id, "title_id": title_id, "season": season, "number": number, "part": None, "number_last": number_last,
                "air_date": aired, "runtime": anilist.media(aid).get("duration"), "anilist_id": aid, "anilist_episode": first,
            }, episode_text=[{"episode_id": episode_id, "lang": "en", "title": title, "plot": None}] if title else [])
            rows.added[episode_id] = [video["path"]]
            paths.append(video["path"])
            stills.append((episode_id, video["path"]))
            _file(rows, title_id, episode_id, video, subtitles.get(str(Path(video["path"]).parent), []))
        rows.added[title_id] = paths
        stats = _pictures({show_dir} | season_dirs)
        mark = marks.get(cid) or marks.get(str(cid)) or {}
        for slot, (_label, name) in anime_artwork.SHOW_SLOTS.items():
            _artwork(rows, title_id, slot, show_dir / name, str(root), stats, mark.get(slot) if isinstance(mark, dict) else None)
        for season_dir in season_dirs:
            match = _SEASON_DIR.fullmatch(season_dir.name)
            if match:
                _artwork(rows, title_id, f"season:{int(match[1])}", season_dir / "poster.jpg", str(root), stats)
        for episode_id, video_path in stills:
            video = Path(video_path)
            _artwork(rows, episode_id, "still", video.with_name(video.stem + "-thumb.jpg"), str(root), stats)
        for season, count in held.items():
            aids = [aid for aid, number in plan.seasons.items() if number == season and aid not in plan.arcs]
            total = sum(int(anilist.media(aid).get("episodes") or 0) for aid in aids) if aids and not any(
                number == season for arcs in plan.arcs.values() for _f, number, _n in arcs) else 0
            name = "Specials" if season == 0 else anime_collections.season_title(plan, season, folder, also=anime_collections.show_names(row.title))
            rows.put("season", f"{title_id}:s{season}", {
                "id": f"{title_id}:s{season}", "title_id": title_id, "number": season, "name_en": name, "name_de": None,
                "episode_count": max(total, count) if season else count, "episodes_in_library": count,
                "anilist_id": plan.first_of(season) if season else None,
            })


# -- writing ----------------------------------------------------------------------------------------


@contextmanager
def _writer():
    """The index open for writing, one writer at a time (bankai-web, or a build run by hand)."""
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db = sqlite3.connect(target, timeout=60)
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            # Added after the first build: a split episode's half ("a", "b").
            if "part" not in {row[1] for row in db.execute("PRAGMA table_info(episodes)")}:
                db.execute("ALTER TABLE episodes ADD COLUMN part TEXT")
            yield db
        finally:
            db.close()


def _hash(entity: dict[str, list[dict]]) -> str:
    return hashlib.sha1(json.dumps(entity, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()


def _insert(db: sqlite3.Connection, table: str, row: dict[str, Any]) -> None:
    names = list(row)
    db.execute(f"INSERT OR REPLACE INTO {table} ({','.join(names)}) VALUES ({','.join('?' * len(names))})",
               [row[name] for name in names])


def _delete(db: sqlite3.Connection, kind: str, key: str) -> None:
    table, column, children = _KINDS[kind]
    db.execute(f"DELETE FROM {table} WHERE {column} = ?", (key,))
    for child, child_column in children:
        db.execute(f"DELETE FROM {child} WHERE {child_column} = ?", (key,))


def write(rows: Rows, jellyfin_dates: dict[str, str] | None = None) -> dict[str, Any]:
    """Write what changed; returns counts. ``jellyfin_dates`` (path -> DateCreated) dates what has no "added" yet."""
    with _writer() as db:
        # The artwork table keys on three columns; its entity key is kept in _entities only.
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM meta WHERE key = 'schema_version'").fetchone():
            db.executemany("INSERT INTO meta VALUES (?, ?)", [("schema_version", str(SCHEMA_VERSION)), ("min_seq", "0"),
                                                               ("created_at", _now())])
        added = dict(db.execute("SELECT key, at FROM _added"))
        now = _now()
        for key, paths in rows.added.items():
            if key in added:
                continue
            dates = sorted(_iso(jellyfin_dates[p]) for p in paths if jellyfin_dates and p in jellyfin_dates)
            added[key] = dates[0] if dates else now
            db.execute("INSERT INTO _added VALUES (?, ?)", (key, added[key]))
        # A title's: its first episode's or file's, so a show's "added" moves with nothing but itself.
        for key, entity in rows.entities["title"].items():
            episodes = [added[e] for e in rows.added if e.startswith(key + ":s") and e in added]
            entity["titles"][0]["added_at"] = min([added.get(key, now), *episodes]) if episodes else added.get(key, now)
        for key, entity in rows.entities["episode"].items():
            entity["episodes"][0]["added_at"] = added.get(key, now)
        old = {(kind, key): digest for kind, key, digest in db.execute("SELECT kind, key, hash FROM _entities")}
        counts = {"upserted": 0, "deleted": 0}
        at = time.time()
        for kind, entities in rows.entities.items():
            table = _KINDS[kind][0]
            for key, entity in entities.items():
                digest = _hash(entity)
                if old.pop((kind, key), None) == digest:
                    continue
                _delete_entity(db, kind, key)
                seq = db.execute("INSERT INTO changes (kind, key, op, at) VALUES (?, ?, 'upsert', ?)", (kind, key, at)).lastrowid
                for name, table_rows in entity.items():
                    for row in table_rows:
                        row = dict(row)
                        if name == table:
                            if kind == "artwork":
                                row.pop("key", None)
                            row["seq"] = seq
                        _insert(db, name, row)
                db.execute("INSERT OR REPLACE INTO _entities VALUES (?, ?, ?)", (kind, key, digest))
                counts["upserted"] += 1
        for kind, key in old:
            _delete_entity(db, kind, key)
            db.execute("INSERT INTO changes (kind, key, op, at) VALUES (?, ?, 'delete', ?)", (kind, key, at))
            db.execute("DELETE FROM _entities WHERE kind = ? AND key = ?", (kind, key))
            counts["deleted"] += 1
        trimmed = db.execute("SELECT MAX(seq) FROM changes WHERE at < ?", (at - _KEEP_CHANGES,)).fetchone()[0]
        if trimmed:
            db.execute("DELETE FROM changes WHERE seq <= ?", (trimmed,))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('min_seq', ?)", (str(trimmed),))
        last = db.execute("SELECT MAX(seq) FROM changes").fetchone()[0] or 0
        # refreshed_at: when the library was last looked at, written on every pass even with nothing changed --
        # ZonTV counts a file Jellyfin has and the index lacks as gone only if the index looked after it came.
        stamp = _now()
        db.executemany("INSERT OR REPLACE INTO meta VALUES (?, ?)",
                       [("built_at", stamp), ("refreshed_at", stamp), ("last_seq", str(last))])
        db.execute("COMMIT")
        return counts


def _delete_entity(db: sqlite3.Connection, kind: str, key: str) -> None:
    if kind == "artwork":
        title_id, slot, picture = key.split(_ART_KEY)
        db.execute("DELETE FROM artwork WHERE title_id = ? AND slot = ? AND path = ?", (title_id, slot, picture))
    else:
        _delete(db, kind, key)


def build(cards: dict[str, Any], jellyfin_dates: dict[str, str] | None = None) -> dict[str, Any]:
    """Build every row and write what changed. On the library's disks: in a thread only."""
    rows = Rows()
    _mas(rows, cards)
    _anime(rows)
    return write(rows, jellyfin_dates)


# -- the pass ---------------------------------------------------------------------------------------


def _wanted(cards: dict[str, Any]) -> list[tuple[str, int, bool]]:
    """The TMDB details the index uses: every film and show, and each anime collection's show."""
    from bankai.metadata import animelists
    from bankai.web import age_ratings, anime_collections, anime_files

    out = [("movie", int(card["tmdb_id"]), False) for card in cards.get("movies") or [] if card.get("tmdb_id")]
    out += [("tv", int(card["tmdb_id"]), True) for card in cards.get("shows") or [] if card.get("tmdb_id")]
    store = anime_collections.load()
    held = set(anime_files.by_entry())
    for cid, row in store.collections.items():
        if not row.members or not held & set(row.members):
            continue
        main = row.title if row.title is not None else row.members[0]
        tmdb_id = age_ratings.nfo_rating(cid)[1] or animelists.ids(main).get("tmdb_tv")
        if tmdb_id:
            out.append(("tv", int(tmdb_id), False))
    return out


def _stills_path() -> Path:
    return bgjobs.jobs_root().parent / "episode_stills.json"


def _wanted_stills(cards: dict[str, Any]) -> list[tuple[Path, str]]:
    """Movies & Shows episodes whose TMDB still is not saved beside them yet: (picture, TMDB path)."""
    try:
        done = json.loads(_stills_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        done = {}
    out = []
    for card in cards.get("shows") or []:
        details = tmdb_details.get("tv", card["tmdb_id"]) if card.get("tmdb_id") else {}
        seasons = details.get("seasons") or {}
        for video in card.get("episodes") or []:
            if not video.get("path") or video.get("missing"):
                continue
            season, number = video.get("season_number"), video.get("episode")
            still = (((seasons.get(str(season)) or {}).get("episodes") or {}).get(str(number)) or {}).get("still")
            if not still:
                continue
            picture = Path(video["path"]).with_name(Path(video["path"]).stem + "-thumb.jpg")
            if done.get(str(picture)) != still:
                out.append((picture, still))
    return out


async def save_stills(cards: dict[str, Any], *, limit: int = _STILLS_PER_PASS) -> int:
    """Save TMDB's episode stills beside the episodes (``<episode>-thumb.jpg``, which Jellyfin reads too). A
    picture there that bankai did not save is left alone; none while someone watches."""
    import httpx

    from bankai.atomic import write_json
    from bankai.web import jellyfin

    todo = _wanted_stills(cards)[:limit]
    if not todo or await jellyfin.watching():
        return 0
    try:
        done = json.loads(_stills_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        done = {}
    saved = 0
    async with net.async_client(timeout=30.0, follow_redirects=True) as client:
        for picture, still in todo:
            if str(picture) not in done and await asyncio.to_thread(picture.exists):
                done[str(picture)] = None  # someone else's: not ours to replace
                continue
            try:
                response = await client.get(tmdb.url(still, "original"))
                response.raise_for_status()
            except httpx.HTTPError as error:
                log.info("library index: still %s: %s", still, error)
                continue
            await asyncio.to_thread(_write_picture, picture, response.content)
            done[str(picture)] = still
            saved += 1
    await asyncio.to_thread(write_json, _stills_path(), done)
    return saved


def _write_picture(picture: Path, data: bytes) -> None:
    part = picture.with_name(picture.name + ".part")
    part.write_bytes(data)
    os.replace(part, picture)


def _unprobed(cards: dict[str, Any]) -> list[dict[str, Any]]:
    """Library files without a current ffprobe reading, newest first (what was just added shows first)."""
    from bankai.web import anime_files, file_probe, library_walk

    videos = [row for card in cards.get("movies") or [] for row in card.get("files") or []]
    videos += [row for card in cards.get("shows") or [] for row in card.get("episodes") or [] if not row.get("missing")]
    videos += library_walk.files([anime_files.anime_root()])
    todo = [row for row in videos if row.get("path") and not file_probe.known(row["path"], row.get("size"), row.get("mtime"))]
    todo.sort(key=lambda row: -(row.get("mtime") or 0))
    return todo


async def probe(cards: dict[str, Any], *, seconds: float = _PROBE_SECONDS) -> int:
    """Read files not read yet, for up to ``seconds``, in batches; stops while someone watches in Jellyfin."""
    from bankai.web import file_probe, jellyfin, stopping

    todo = await asyncio.to_thread(_unprobed, cards)
    started = time.monotonic()
    read = 0
    while todo and time.monotonic() - started < seconds and not stopping.requested():
        if await jellyfin.watching():
            log.info("library index: someone is watching, files are read later (%d to go)", len(todo))
            break
        batch, todo = todo[:_PROBE_BATCH], todo[_PROBE_BATCH:]

        def read_batch(batch: list[dict[str, Any]] = batch) -> dict[str, dict]:
            fresh = {}
            for row in batch:
                found = file_probe.read(Path(row["path"]))
                if found is not None:
                    fresh[row["path"]] = {**found, "size": row.get("size"), "mtime": row.get("mtime")}
            return fresh

        fresh = await asyncio.to_thread(read_batch)
        if fresh:
            await asyncio.to_thread(file_probe.keep, fresh)
            read += len(fresh)
    return read


last_run: dict[str, Any] = {}


async def run(cards: dict[str, Any], *, probe_seconds: float = _PROBE_SECONDS) -> dict[str, Any]:
    """One pass: TMDB details due, episode stills, files read, then the index written where it changed."""
    from bankai.web import artwork_pool, jellyfin

    started = time.time()
    summary: dict[str, Any] = {}
    try:
        summary["details"] = await tmdb_details.ensure(await asyncio.to_thread(_wanted, cards), limit=_DETAILS_PER_PASS)
    except Exception as error:
        log.warning("library index: TMDB details: %s", error)
    try:
        summary["stills"] = await save_stills(cards)
    except Exception as error:
        log.warning("library index: episode stills: %s", error)
    try:
        summary["probed"] = await probe(cards, seconds=probe_seconds)
    except Exception as error:
        log.warning("library index: probe: %s", error)
    dates: dict[str, str] = {}
    if not path().exists():
        # The first build: what is in the library already was added when Jellyfin took it in.
        try:
            dates = await jellyfin.added_dates()
        except Exception as error:
            log.warning("library index: Jellyfin's dates: %s", error)
    summary.update(await asyncio.to_thread(build, cards, dates))
    try:
        # Textless pictures read for hidden text; the next pass writes what was found.
        summary["pictures"] = await artwork_pool.read(path())
    except Exception as error:
        log.warning("library index: pictures' text: %s", error)
    summary["seconds"] = round(time.time() - started, 1)
    last_run.clear()
    last_run.update(summary, at=time.time())
    log.info("library index: %s", summary)
    return summary


async def keep(cards: Callable[[], Awaitable[dict[str, Any]]]) -> None:
    """bankai-web's loop: a pass a few minutes after start, then every 15 minutes."""
    await asyncio.sleep(_FIRST)
    while True:
        try:
            await run(await cards())
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.warning("library index pass failed: %s", error)
        await asyncio.sleep(_EVERY)


def counts() -> dict[str, int]:
    db = sqlite3.connect(f"file:{path()}?mode=ro", uri=True)
    try:
        return {table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in ("titles", "title_text", "people", "seasons", "episodes", "episode_text", "files",
                              "tracks", "sidecars", "artwork", "artwork_pool", "changes")}
    finally:
        db.close()


__all__ = ["SCHEMA_VERSION", "build", "counts", "keep", "path", "probe", "run", "save_stills", "write"]
