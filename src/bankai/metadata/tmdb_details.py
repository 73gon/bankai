"""A film's or show's details from TMDB for the library index (web/library_index.py).

One call per title -- texts in German and English (title, plot, tagline), cast and crew, the
collection (film series), keywords, the trailer, the German age rating, ids, dates, runtime,
rating -- and for a show its seasons' episodes in both languages (title, plot, air date,
runtime, still) in one call per language, seasons appended. Kept two weeks in
``anime_metadata/tmdb_details.json``; a pass fetches a limited number of the titles due.
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
import time
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.metadata import tmdb_titles

log = get_logger(__name__)

_TTL = 14 * 86400
_VERSION = 2
_CAST = 10
_APPEND_MAX = 20
# TMDB's stand-in for an episode without a name in that language.
_PLACEHOLDER = re.compile(r"^(episode|folge|episodio|épisode)\s*\d+$", re.IGNORECASE)

_LOCK = threading.Lock()
_LOADED: list[tuple[float, dict[str, dict]]] = []


def _path() -> Path:
    return bgjobs.jobs_root().parent / "anime_metadata" / "tmdb_details.json"


def load() -> dict[str, dict]:
    """``movie:<id>`` / ``tv:<id>`` -> the kept details."""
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


def get(kind: str, tmdb_id: int) -> dict:
    return load().get(f"{kind}:{int(tmdb_id)}") or {}


def due(kind: str, tmdb_id: int, *, seasons: bool = False) -> bool:
    row = get(kind, tmdb_id)
    if not row or int(row.get("v") or 0) < _VERSION or time.time() - float(row.get("at") or 0) >= _TTL:
        return True
    return seasons and kind == "tv" and "seasons" not in row


def _text(value: object) -> str | None:
    text = str(value or "").strip()
    return text or None


def _translation(record: dict, language: str, country: str | None = None) -> dict[str, str | None]:
    rows = [row for row in ((record.get("translations") or {}).get("translations") or []) if row.get("iso_639_1") == language]
    if country:
        rows.sort(key=lambda row: row.get("iso_3166_1") != country)
    for row in rows:
        data = row.get("data") or {}
        title = _text(data.get("title") or data.get("name"))
        plot = _text(data.get("overview"))
        if title or plot:
            return {"title": title, "plot": plot, "tagline": _text(data.get("tagline"))}
    return {"title": None, "plot": None, "tagline": None}


def _trailer(record: dict) -> str | None:
    videos = [row for row in ((record.get("videos") or {}).get("results") or [])
              if row.get("site") == "YouTube" and row.get("type") == "Trailer" and row.get("key")]
    for language in ("de", "en"):
        mine = [row for row in videos if row.get("iso_639_1") == language]
        mine.sort(key=lambda row: (not row.get("official"), str(row.get("published_at") or "")))
        if mine:
            return str(mine[0]["key"])
    return None


def _fsk(record: dict, kind: str) -> str | None:
    if kind == "movie":
        for country in (record.get("release_dates") or {}).get("results") or []:
            if country.get("iso_3166_1") == "DE":
                for row in country.get("release_dates") or []:
                    if _text(row.get("certification")):
                        return str(row["certification"]).strip()
        return None
    for row in (record.get("content_ratings") or {}).get("results") or []:
        if row.get("iso_3166_1") == "DE" and _text(row.get("rating")):
            return str(row["rating"]).strip()
    return None


def _people(record: dict, kind: str) -> list[dict[str, Any]]:
    credits = record.get("credits") or {}
    out: list[dict[str, Any]] = []
    if kind == "tv":
        for row in record.get("created_by") or []:
            out.append({"role": "creator", "name": row.get("name"), "character": None, "person": row.get("id")})
    for row in credits.get("crew") or []:
        if row.get("job") == "Director":
            out.append({"role": "director", "name": row.get("name"), "character": None, "person": row.get("id")})
    cast = sorted(credits.get("cast") or [], key=lambda row: row.get("order") if isinstance(row.get("order"), int) else 999)
    for row in cast[:_CAST]:
        out.append({"role": "cast", "name": row.get("name"), "character": _text(row.get("character")), "person": row.get("id")})
    seen: set[tuple[str, object]] = set()
    unique = []
    for row in out:
        if row["name"] and (row["role"], row["person"]) not in seen:
            seen.add((row["role"], row["person"]))
            unique.append(row)
    return unique


def _trim(record: dict, kind: str) -> dict[str, Any]:
    # The record is asked in German: TMDB gives its German title, or the original where it has none --
    # what Jellyfin shows too. English comes from the translations.
    original = _text(record.get("original_title") or record.get("original_name"))
    language = _text(record.get("original_language"))
    english = _translation(record, "en", "US")
    english["title"] = english["title"] or (original if language == "en" else None) or _text(record.get("title") or record.get("name"))
    german = _translation(record, "de", "DE")
    shown = _text(record.get("title") or record.get("name"))
    if not german["title"]:
        # The original title, unless it is in a third language: a Japanese one is no German title.
        german["title"] = shown if shown and (shown != original or language in ("de", "en")) else english["title"]
    german["plot"] = german["plot"] or _text(record.get("overview"))
    german["tagline"] = german["tagline"] or _text(record.get("tagline"))
    external = record.get("external_ids") or {}
    collection = record.get("belongs_to_collection") or {}
    runtimes = [value for value in record.get("episode_run_time") or [] if isinstance(value, int)]
    keywords = (record.get("keywords") or {}).get("keywords" if kind == "movie" else "results") or []
    return {
        "v": _VERSION,
        "at": time.time(),
        "imdb_id": _text(record.get("imdb_id") or external.get("imdb_id")),
        "tvdb_id": external.get("tvdb_id"),
        "original_title": _text(record.get("original_title") or record.get("original_name")),
        "original_language": _text(record.get("original_language")),
        "release_date": _text(record.get("release_date") or record.get("first_air_date")),
        "runtime": record.get("runtime") if isinstance(record.get("runtime"), int) else (runtimes[0] if runtimes else None),
        "rating": record.get("vote_average"),
        "collection": {"id": collection.get("id"), "name": collection.get("name")} if collection.get("id") else None,
        "keywords": [str(row["name"]) for row in keywords if row.get("name")],
        "trailer": _trailer(record),
        "fsk": _fsk(record, kind),
        "text": {"en": english, "de": german},
        "people": _people(record, kind),
        "season_list": [
            {"number": int(row["season_number"]), "episodes": int(row.get("episode_count") or 0), "name": _text(row.get("name"))}
            for row in record.get("seasons") or [] if isinstance(row.get("season_number"), int)
        ],
    }


async def _seasons(http: Any, tmdb_id: int, numbers: list[int]) -> dict[str, dict]:
    """Each season's episodes in both languages: number -> {name: {en, de}, episodes: {n: {...}}}."""
    out: dict[str, dict] = {}
    for language, tag in (("en", "en-US"), ("de", "de-DE")):
        for start in range(0, len(numbers), _APPEND_MAX):
            chunk = numbers[start:start + _APPEND_MAX]
            answer = await tmdb_titles.get(http, f"tv/{tmdb_id}", language=tag,
                                           append_to_response=",".join(f"season/{n}" for n in chunk))
            for number in chunk:
                block = (answer or {}).get(f"season/{number}") or {}
                season = out.setdefault(str(number), {"name": {}, "episodes": {}})
                season["name"][language] = _text(block.get("name"))
                for row in block.get("episodes") or []:
                    if not isinstance(row.get("episode_number"), int):
                        continue
                    episode = season["episodes"].setdefault(str(row["episode_number"]), {"text": {}})
                    name = _text(row.get("name"))
                    episode["text"][language] = {"title": None if name and _PLACEHOLDER.match(name) else name,
                                                 "plot": _text(row.get("overview"))}
                    if language == "en":
                        episode["air_date"] = _text(row.get("air_date"))
                        episode["runtime"] = row.get("runtime") if isinstance(row.get("runtime"), int) else None
                        episode["still"] = _text(row.get("still_path"))
    return out


async def fetch(kind: str, tmdb_id: int, *, seasons: bool = False, http: Any = None) -> dict | None:
    """One title's details (a show's episodes too, with ``seasons``), not kept yet; None if TMDB failed."""
    if not tmdb_titles.configured():
        return None
    ratings = "release_dates" if kind == "movie" else "content_ratings"
    own = http is None
    http = http or tmdb_titles.client(timeout=30.0)
    try:
        record = await tmdb_titles.get(
            http, f"{kind}/{int(tmdb_id)}", language="de-DE", include_video_language="de,en,null",
            append_to_response=f"translations,credits,keywords,videos,external_ids,{ratings}",
        )
        if not record:
            return None
        row = _trim(record, kind)
        if seasons and kind == "tv":
            row["seasons"] = await _seasons(http, int(tmdb_id), [season["number"] for season in row["season_list"]])
    except Exception as error:
        log.info("TMDB details of %s:%s: %s", kind, tmdb_id, error)
        return None
    finally:
        if own:
            await http.aclose()
    return row


def _keep(fresh: dict[str, dict]) -> None:
    with _LOCK:
        rows = dict(load())
        rows.update(fresh)
        write_json(_path(), rows, ensure_ascii=False)


async def ensure(wanted: list[tuple[str, int, bool]], *, limit: int = 60) -> int:
    """Fetch the titles due among ``wanted`` ((kind, id, with seasons)), at most ``limit``. Returns how many."""
    fresh: dict[str, dict] = {}
    if not tmdb_titles.configured():
        return 0
    async with tmdb_titles.client(timeout=30.0) as http:
        for kind, tmdb_id, seasons in wanted:
            if len(fresh) >= limit:
                break
            if f"{kind}:{int(tmdb_id)}" in fresh or not due(kind, tmdb_id, seasons=seasons):
                continue
            row = await fetch(kind, tmdb_id, seasons=seasons, http=http)
            if row is not None:
                fresh[f"{kind}:{int(tmdb_id)}"] = row
    if fresh:
        await asyncio.to_thread(_keep, fresh)
    return len(fresh)


__all__ = ["due", "ensure", "fetch", "get", "load"]
