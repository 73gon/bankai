"""TMDB's artwork of a show or film: posters, backdrops, logos, season posters.

Read for the anime library (see web.anime_artwork), which AniList alone
leaves thin. Kept on disk per TMDB id for a month: artwork barely changes,
and the layout reads it on every pass without asking TMDB.

``metadata.tmdb_api_key`` takes either kind of TMDB credential: a v4 read
access token (a JWT, sent as a bearer token) or a v3 API key (a parameter).
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import httpx

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger

log = get_logger(__name__)

_API = "https://api.themoviedb.org/3"
_IMAGES = "https://image.tmdb.org/t/p/"
_TTL = 30 * 86400
# Kept per kind, best first: enough to choose from, not TMDB's hundreds -- and besides those the best
# few of each language, so a picture with the title on it is kept where textless ones get all the votes.
_KEEP = 40
_KEEP_PER_LANGUAGE = 6
# A row kept before the per-language rule is fetched again (``v``).
_VERSION = 2
# Languages asked for: English, Japanese, German, and none (textless).
_LANGUAGES = "en,ja,de,null"

_LOADED: tuple[float, dict[str, dict]] | None = None
# Who could not be asked this pass, and what they said: the dashboard shows it.
last_error: dict[str, str] = {}


def _store() -> Path:
    return bgjobs.jobs_root().parent / "anime_metadata" / "tmdb_images.json"


def configured() -> bool:
    return bool(get_settings().metadata.tmdb_api_key.strip())


def _auth() -> tuple[dict[str, str], dict[str, str]]:
    key = get_settings().metadata.tmdb_api_key.strip()
    if key.startswith("eyJ"):
        return {"Authorization": f"Bearer {key}"}, {}
    return {}, {"api_key": key}


def url(path: str, size: str = "original") -> str:
    return f"{_IMAGES}{size}{path}"


def _load() -> dict[str, dict]:
    global _LOADED
    path = _store()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    if _LOADED is None or _LOADED[0] != mtime:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        _LOADED = (mtime, raw if isinstance(raw, dict) else {})
    return _LOADED[1]


def _save(rows: dict[str, dict]) -> None:
    global _LOADED
    path = _store()
    write_json(path, rows, ensure_ascii=False)
    _LOADED = None


def _trim(images: list[dict]) -> list[dict]:
    rows = [
        {
            "path": item["file_path"],
            "lang": item.get("iso_639_1"),
            "w": item.get("width"),
            "h": item.get("height"),
            "votes": round(float(item.get("vote_average") or 0.0), 2),
            "count": int(item.get("vote_count") or 0),
        }
        for item in images or []
        if item.get("file_path")
    ]
    rows.sort(key=lambda row: (row["votes"], row["count"], row["w"] or 0), reverse=True)
    kept = rows[:_KEEP]
    per_language: dict[str | None, int] = {}
    for row in kept:
        per_language[row["lang"]] = per_language.get(row["lang"], 0) + 1
    for row in rows[_KEEP:]:
        if per_language.get(row["lang"], 0) < _KEEP_PER_LANGUAGE:
            per_language[row["lang"]] = per_language.get(row["lang"], 0) + 1
            kept.append(row)
    return kept


def _titles(details: dict) -> dict[str, str]:
    """A film's or show's title in English and German, and its original, from a details answer with translations."""
    from bankai.metadata import tmdb_titles

    out = {
        "en": str(details.get("title") or details.get("name") or "").strip(),
        "original": str(details.get("original_title") or details.get("original_name") or "").strip(),
        "de": tmdb_titles.german_name(details) or "",
    }
    for row in ((details.get("translations") or {}).get("translations")) or []:
        if row.get("iso_639_1") == "en" and row.get("iso_3166_1") == "US":
            data = row.get("data") or {}
            out["en"] = str(data.get("title") or data.get("name") or "").strip() or out["en"]
    return {key: value for key, value in out.items() if value}


def images(kind: str, tmdb_id: int) -> dict[str, Any]:
    """What is kept of a show ("tv") or film ("movie"): posters, backdrops, logos, seasons -> posters."""
    return _load().get(f"{kind}:{tmdb_id}") or {}


def due(kind: str, tmdb_id: int, seasons: set[int] = frozenset()) -> bool:  # type: ignore[assignment]
    row = images(kind, tmdb_id)
    if not row or time.time() - float(row.get("at") or 0) >= _TTL or int(row.get("v") or 1) < _VERSION:
        return True
    kept = row.get("seasons") or {}
    return any(str(number) not in kept for number in seasons)


async def ensure(kind: str, tmdb_id: int, seasons: set[int] = frozenset(), *, force: bool = False) -> bool:  # type: ignore[assignment]
    """Fetch a show's or film's artwork (and these seasons' posters) unless kept and fresh. True if fetched."""
    if not configured() or (not force and not due(kind, tmdb_id, seasons)):
        return False
    headers, params = _auth()
    key = f"{kind}:{tmdb_id}"
    rows = dict(_load())
    row = dict(rows.get(key) or {})
    stale = force or not row or time.time() - float(row.get("at") or 0) >= _TTL or int(row.get("v") or 1) < _VERSION
    try:
        async with httpx.AsyncClient(timeout=30, headers=headers) as client:
            if stale:
                # The details with the pictures and translations in one answer: the titles say which
                # language a poster's text should be in (web.artwork_pick).
                response = await client.get(
                    f"{_API}/{kind}/{tmdb_id}",
                    params={**params, "append_to_response": "images,translations", "include_image_language": _LANGUAGES},
                )
                if response.status_code == 404:
                    row = {"posters": [], "backdrops": [], "logos": [], "seasons": {}}
                else:
                    response.raise_for_status()
                    data = response.json()
                    row = {
                        "posters": _trim(data.get("posters")),
                        "backdrops": _trim(data.get("backdrops")),
                        "logos": _trim(data.get("logos")),
                        "seasons": {} if force else dict(row.get("seasons") or {}),
                    }
                row["at"] = time.time()
                row["v"] = _VERSION
            if kind == "tv":
                kept = dict(row.get("seasons") or {})
                for number in sorted(seasons):
                    if str(number) in kept and not stale:
                        continue
                    response = await client.get(
                        f"{_API}/tv/{tmdb_id}/season/{number}/images",
                        params={**params, "include_image_language": _LANGUAGES},
                    )
                    # A season TMDB does not have is remembered as none, not asked again.
                    kept[str(number)] = [] if response.status_code == 404 else _trim(
                        response.raise_for_status().json().get("posters")
                    )
                row["seasons"] = kept
    except (httpx.HTTPError, ValueError) as exc:
        last_error.update(source="TMDB", error=str(exc))
        log.warning("TMDB artwork of %s: %s", key, exc)
        return False
    last_error.clear()
    rows = dict(_load())
    rows[key] = row
    _save(rows)
    return True


# -- Genres -------------------------------------------------------------------------------
# A film's or show's genres as TMDB has them, in English, for web.genre_sync: one consistent
# source, by the TMDB id Jellyfin keeps -- Jellyfin's own Genres come from whichever provider
# matched, and a wrong TVDB match gave Avatar: The Way of Water its stunt documentary's.

_GENRES_LOADED: tuple[float, dict[str, dict]] | None = None


def _genre_store() -> Path:
    return bgjobs.jobs_root().parent / "anime_metadata" / "tmdb_genres.json"


def _genre_rows() -> dict[str, dict]:
    global _GENRES_LOADED
    path = _genre_store()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    if _GENRES_LOADED is None or _GENRES_LOADED[0] != mtime:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        _GENRES_LOADED = (mtime, raw if isinstance(raw, dict) else {})
    return _GENRES_LOADED[1]


def genres(kind: str, tmdb_id: int | str) -> list[str] | None:
    """TMDB's genres of a film ("movie") or show ("tv"); None when TMDB was not asked or has none."""
    row = _genre_rows().get(f"{kind}:{tmdb_id}") or {}
    return list(row["genres"]) if row.get("genres") else None


async def ensure_genres(items: list[tuple[str, int | str]], *, at_once: int = 8) -> int:
    """Ask TMDB for the genres of the films and shows not kept, or kept longer than a month. How many were asked."""
    global _GENRES_LOADED
    if not configured():
        return 0
    rows = _genre_rows()
    now = time.time()
    due_items = list(dict.fromkeys(
        (kind, str(tmdb_id)) for kind, tmdb_id in items
        if now - float((rows.get(f"{kind}:{tmdb_id}") or {}).get("at") or 0) >= _TTL
    ))
    if not due_items:
        return 0
    headers, params = _auth()
    found: dict[str, dict] = {}
    gate = asyncio.Semaphore(at_once)

    async def ask(client: httpx.AsyncClient, kind: str, tmdb_id: str) -> None:
        async with gate:
            try:
                response = await client.get(f"{_API}/{kind}/{tmdb_id}", params={**params, "language": "en-US"})
                if response.status_code == 404:
                    found[f"{kind}:{tmdb_id}"] = {"genres": [], "at": time.time()}
                    return
                response.raise_for_status()
                names = [str(row["name"]) for row in response.json().get("genres") or [] if row.get("name")]
                found[f"{kind}:{tmdb_id}"] = {"genres": names, "at": time.time()}
            except (httpx.HTTPError, ValueError) as exc:
                last_error.update(source="TMDB", error=str(exc))
                log.warning("TMDB genres of %s %s: %s", kind, tmdb_id, exc)

    async with httpx.AsyncClient(timeout=30, headers=headers) as client:
        await asyncio.gather(*(ask(client, kind, tmdb_id) for kind, tmdb_id in due_items))
    if found:
        merged = {**_genre_rows(), **found}
        path = _genre_store()
        write_json(path, merged, ensure_ascii=False)
        _GENRES_LOADED = None
    return len(found)


# -- age ratings ------------------------------------------------------------------
# Each show's content ratings by country (``/tv/{id}/content_ratings``: "DE" -> "16", "US" -> "TV-MA"),
# kept a month: web.age_ratings makes the FSK rating of anime and shows from them.

_RATINGS_LOADED: tuple[float, dict[str, dict]] | None = None


def _ratings_store() -> Path:
    return bgjobs.jobs_root().parent / "anime_metadata" / "tmdb_ratings.json"


def _ratings_rows() -> dict[str, dict]:
    global _RATINGS_LOADED
    path = _ratings_store()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    if _RATINGS_LOADED is None or _RATINGS_LOADED[0] != mtime:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        _RATINGS_LOADED = (mtime, raw if isinstance(raw, dict) else {})
    return _RATINGS_LOADED[1]


def content_ratings(tmdb_id: int | str) -> dict[str, str] | None:
    """A show's ratings by country code; None when TMDB was not asked yet (empty: it has none)."""
    row = _ratings_rows().get(f"tv:{tmdb_id}")
    return dict(row["ratings"]) if row is not None else None


async def ensure_content_ratings(ids: list[int | str], *, at_once: int = 8) -> int:
    """Ask TMDB for the content ratings of the shows not kept, or kept longer than a month. How many were asked."""
    global _RATINGS_LOADED
    if not configured():
        return 0
    rows = _ratings_rows()
    now = time.time()
    due_ids = list(dict.fromkeys(
        str(tmdb_id) for tmdb_id in ids if now - float((rows.get(f"tv:{tmdb_id}") or {}).get("at") or 0) >= _TTL
    ))
    if not due_ids:
        return 0
    headers, params = _auth()
    found: dict[str, dict] = {}
    gate = asyncio.Semaphore(at_once)

    async def ask(client: httpx.AsyncClient, tmdb_id: str) -> None:
        async with gate:
            try:
                response = await client.get(f"{_API}/tv/{tmdb_id}/content_ratings", params=params)
                if response.status_code == 404:
                    found[f"tv:{tmdb_id}"] = {"ratings": {}, "at": time.time()}
                    return
                response.raise_for_status()
                ratings = {
                    str(row["iso_3166_1"]): str(row["rating"]).strip()
                    for row in response.json().get("results") or []
                    if row.get("iso_3166_1") and str(row.get("rating") or "").strip()
                }
                found[f"tv:{tmdb_id}"] = {"ratings": ratings, "at": time.time()}
            except (httpx.HTTPError, ValueError) as exc:
                last_error.update(source="TMDB", error=str(exc))
                log.warning("TMDB content ratings of tv %s: %s", tmdb_id, exc)

    async with httpx.AsyncClient(timeout=30, headers=headers) as client:
        await asyncio.gather(*(ask(client, tmdb_id) for tmdb_id in due_ids))
    if found:
        merged = {**_ratings_rows(), **found}
        path = _ratings_store()
        write_json(path, merged, ensure_ascii=False)
        _RATINGS_LOADED = None
    return len(found)


async def search_tv(query: str, year: int | None = None) -> list[dict[str, Any]]:
    """TMDB's shows of a name (and first-air year): id, name, first_air_date, genre_ids. Empty on failure."""
    if not configured() or not query.strip():
        return []
    headers, params = _auth()
    try:
        async with httpx.AsyncClient(timeout=30, headers=headers) as client:
            response = await client.get(
                f"{_API}/search/tv",
                params={**params, "query": query, **({"first_air_date_year": year} if year else {})},
            )
            response.raise_for_status()
            return list(response.json().get("results") or [])
    except (httpx.HTTPError, ValueError) as exc:
        last_error.update(source="TMDB", error=str(exc))
        log.warning("TMDB search for %r: %s", query, exc)
        return []


__all__ = [
    "configured", "content_ratings", "due", "ensure", "ensure_content_ratings", "ensure_genres", "genres", "images",
    "search_tv", "url",
]
