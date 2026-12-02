"""AniList: what anime is identified by.

Every anime bankai knows is an AniList entry -- one per season, or per cour,
as AniList splits them -- and a release is that entry plus its own episode
number. Two sources:

- anime-offline-database (see offline): every AniList entry with its title
  and synonyms from every site, which is what a release name is matched on,
  offline and without asking AniList anything;
- AniList's API, for what is shown and what links entries: names, format,
  episode counts, episode titles and air dates, covers, and the typed
  relations (sequel, prequel, side story...) that put a show's seasons in
  order. Asked fifty entries at a time, slowly, and kept a week.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.metadata import jikan, offline
from bankai.loop_lock import LoopLock

log = get_logger(__name__)

# -- Names ---------------------------------------------------------------------

_SPELLED = {"second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6, "seventh": 7}

# "Season 3", "3rd Season", "Third Season", "S3", "Final Season", each
# optionally followed by a "Part N"; or a bare "Part N" / "Cour N".
_SEASON_MARKER = re.compile(
    r"^(?P<base>.+?)\s+(?:(?:S|Season\s*)(?P<season>\d{1,2})"
    r"|(?P<nth>\d{1,2})(?:st|nd|rd|th)\s+Season"
    r"|(?P<spelled>Second|Third|Fourth|Fifth|Sixth|Seventh)\s+Season"
    r"|(?P<final>Final\s+Season))"
    r"(?:\s+(?:Part|Cour)\s+(?P<part>\d))?$"
    r"|^(?P<base_only>.+?)\s+(?:Part|Cour)\s+(?P<part_only>\d)$",
    re.IGNORECASE,
)
# Erai tags the same show once per audio language: "Dragon Raja (CA)".
_LANGUAGE_TAG = re.compile(r"\s*\((?:[A-Z]{2})\)\s*$")
# Formats a season of a show comes in; movies, specials and OVAs are not seasons.
SEASON_FORMATS = frozenset({"TV", "TV_SHORT", "ONA"})


def normalise(value: str) -> str:
    return " ".join(re.findall(r"\w+", value.casefold().replace("_", " "), re.UNICODE))


def loose(value: str) -> str:
    """A romanisation-insensitive key, for when the exact one finds nothing.

    Erai writes "wo" and "Tsuhan" where others write "o" and "Tsuuhan"; the
    same title otherwise. Only ever used when it finds exactly one anime.
    """
    joined = " ".join(f" {normalise(value)} ".replace(" wo ", " o ").split())
    for long, short in (("ou", "o"), ("uu", "u"), ("oo", "o"), ("aa", "a"), ("ii", "i"), ("ee", "e")):
        joined = joined.replace(long, short)
    return joined


def compact(value: str) -> str:
    """loose() without spaces: "Nani ka" and "Nanika" are one word apart."""
    return loose(value).replace(" ", "")


# -- The API cache -------------------------------------------------------------

_API = "https://graphql.anilist.co"
_KEEP = 7 * 86400
_BATCH = 50
# AniList allows ninety requests a minute, thirty while degraded: well under.
_PAUSE = 2.5
_QUERY = """
query ($ids: [Int]) {
  Page(perPage: 50) {
    media(id_in: $ids, type: ANIME) {
      id idMal format status episodes duration season seasonYear
      startDate { year month day }
      title { romaji english native }
      synonyms description(asHtml: false) genres
      studios(isMain: true) { nodes { name } }
      coverImage { extraLarge large } bannerImage
      airingSchedule(perPage: 100) { nodes { episode airingAt } }
      streamingEpisodes { title }
      relations { edges { relationType(version: 2) node { id type format } } }
    }
  }
}
"""
_SEARCH = """
query ($q: String, $n: Int) {
  Page(perPage: $n) {
    media(search: $q, type: ANIME, sort: SEARCH_MATCH) {
      id format status episodes seasonYear
      title { romaji english native }
      coverImage { large }
    }
  }
}
"""
_STREAMING = re.compile(r"^Episode\s+(\d+)\s*[-–:]\s*(.+)$", re.IGNORECASE)

_MEDIA: tuple[float, dict[int, dict]] | None = None
# When the store's mtime was last looked at: a page reads media() a thousand times in a burst,
# and a stat each time cost the manga drawer 0.6 s of its 1.5 (Nov 2026).
_MEDIA_CHECKED = 0.0
_MEDIA_RECHECK_SECONDS = 1.0
_MEDIA_PATH: Path | None = None
_LOCK = LoopLock()  # one per event loop (bankai.loop_lock)
# The last time AniList could not be asked and what it said, for the dashboard;
# cleared by the next answer. Without it a refused pass reads as "nothing to do".
last_error: dict[str, object] = {}


_STORE_FOR: dict[Path, Path] = {}


def _media_store() -> Path:
    # Called on every media() -- 14,000 times for one German dub review --: the joins done once per state folder.
    root = bgjobs.jobs_root()
    found = _STORE_FOR.get(root)
    if found is None:
        found = _STORE_FOR[root] = root.parent / "anime_metadata" / "anilist_media.json"
    return found


def media_all() -> dict[int, dict]:
    """Everything kept from AniList's API, by AniList id."""
    global _MEDIA, _MEDIA_CHECKED, _MEDIA_PATH
    now = time.monotonic()
    path = _media_store()
    if _MEDIA is not None and _MEDIA_PATH == path and now - _MEDIA_CHECKED < _MEDIA_RECHECK_SECONDS:
        return _MEDIA[1]
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    _MEDIA_CHECKED = now
    if _MEDIA is None or _MEDIA[0] != mtime or _MEDIA_PATH != path:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        _MEDIA = (mtime, {int(key): row for key, row in raw.items() if str(key).isdigit()})
        _MEDIA_PATH = path
    return _MEDIA[1]


def media(anilist_id: object) -> dict:
    try:
        return media_all().get(int(anilist_id), {})  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return {}


def _save_media(rows: dict[int, dict]) -> None:
    global _MEDIA
    path = _media_store()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps({str(key): row for key, row in rows.items()}, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)
    _MEDIA = None


def _date(parts: dict | None) -> str | None:
    if not parts or not parts.get("year"):
        return None
    return f"{parts['year']:04d}-{parts.get('month') or 1:02d}-{parts.get('day') or 1:02d}"


def parse(item: dict) -> dict:
    """One API answer, as kept: what bankai shows and links by."""
    title = item.get("title") or {}
    airing = {}
    for node in (item.get("airingSchedule") or {}).get("nodes") or []:
        if isinstance(node.get("episode"), int) and isinstance(node.get("airingAt"), int):
            stamp = datetime.fromtimestamp(node["airingAt"], tz=UTC)
            airing[str(node["episode"])] = stamp.date().isoformat()
    streaming = {}
    for episode in item.get("streamingEpisodes") or []:
        match = _STREAMING.match(str(episode.get("title") or ""))
        if match:
            streaming.setdefault(str(int(match[1])), match[2].strip())
    relations = [
        [edge["node"]["id"], edge.get("relationType"), edge["node"].get("format")]
        for edge in (item.get("relations") or {}).get("edges") or []
        if (edge.get("node") or {}).get("type") == "ANIME" and isinstance(edge["node"].get("id"), int)
    ]
    # The manga and light novels it is linked to (its source, adaptations,
    # spin-offs), apart: the anime's own relations stay anime only.
    manga = [
        [edge["node"]["id"], edge.get("relationType"), edge["node"].get("format")]
        for edge in (item.get("relations") or {}).get("edges") or []
        if (edge.get("node") or {}).get("type") == "MANGA" and isinstance(edge["node"].get("id"), int)
    ]
    image = item.get("coverImage") or {}
    return {
        "romaji": title.get("romaji"),
        "english": title.get("english"),
        "native": title.get("native"),
        # MyAnimeList's id: episode titles where AniList has none (see jikan).
        "mal_id": item.get("idMal"),
        "synonyms": item.get("synonyms") or [],
        "format": item.get("format"),
        "status": item.get("status"),
        "episodes": item.get("episodes"),
        "duration": item.get("duration"),
        "season": item.get("season"),
        "year": item.get("seasonYear") or (item.get("startDate") or {}).get("year"),
        "start": _date(item.get("startDate")),
        "description": item.get("description"),
        "genres": item.get("genres") or [],
        "studios": [node.get("name") for node in (item.get("studios") or {}).get("nodes") or [] if node.get("name")],
        "cover": image.get("extraLarge") or image.get("large"),
        "banner": item.get("bannerImage"),
        "airing": airing,
        "streaming": streaming,
        "relations": relations,
        "manga": manga,
        "fetched_at": time.time(),
    }


async def _ask(client: httpx.AsyncClient, query: str, variables: dict) -> dict:
    for _attempt in range(3):
        response = await client.post(_API, json={"query": query, "variables": variables})
        if response.status_code == 429:
            # Too many: AniList says how long to wait.
            await asyncio.sleep(float(response.headers.get("Retry-After") or 30) + 1)
            continue
        if response.status_code >= 400:
            # AniList says why in its answer ("temporarily disabled ..."): that, not the status line.
            raise RuntimeError(f"{response.status_code}: {_refusal(response)}")
        return response.json() or {}
    raise RuntimeError("429: rate limited three times running")


def _refusal(response: httpx.Response) -> str:
    try:
        errors = (response.json() or {}).get("errors") or []
        message = next((str(error["message"]) for error in errors if error.get("message")), "")
    except (ValueError, AttributeError, TypeError):
        message = ""
    return message or response.reason_phrase or "refused"


def _note(error: Exception | None) -> None:
    """Remember the last refusal (with when it began), or forget it once AniList answers."""
    if error is None:
        last_error.clear()
        return
    since = last_error.get("since") if last_error else None
    last_error.update(message=str(error), at=time.time(), since=since or time.time())


async def ensure(anilist_ids: set[int] | list[int], *, max_batches: int = 6, refresh: bool = True) -> int:
    """Fetch what is not kept yet -- or, with ``refresh``, a week old -- of these entries.

    Returns how many entries were fetched. At most ``max_batches`` requests.
    """
    async with _LOCK:
        rows = dict(media_all())
        now = time.time()
        wanted = [
            int(aid) for aid in dict.fromkeys(anilist_ids)
            if int(aid) not in rows
            or (refresh and now - float(rows[int(aid)].get("fetched_at", 0)) >= _KEEP)
            # Kept by a build that did not ask for the MyAnimeList id, or did not
            # keep the manga links: taken again.
            or (refresh and not ({"mal_id", "manga"} <= rows[int(aid)].keys()) and not rows[int(aid)].get("missing"))
        ][: _BATCH * max_batches]
        if not wanted:
            return 0
        fetched = 0
        async with httpx.AsyncClient(timeout=30, headers={"Content-Type": "application/json"}) as client:
            for start in range(0, len(wanted), _BATCH):
                ids = wanted[start : start + _BATCH]
                try:
                    answer = await _ask(client, _QUERY, {"ids": ids})
                except Exception as exc:
                    log.warning("AniList could not be asked: %s", exc)
                    _note(exc)
                    break
                _note(None)
                found = ((answer.get("data") or {}).get("Page") or {}).get("media") or []
                seen = set()
                for item in found:
                    if isinstance(item, dict) and isinstance(item.get("id"), int):
                        rows[item["id"]] = parse(item)
                        seen.add(item["id"])
                        fetched += 1
                # Gone from AniList: remembered as such rather than asked for again.
                for missing in set(ids) - seen:
                    rows[missing] = {**rows.get(missing, {}), "fetched_at": time.time(), "missing": True}
                if start + _BATCH < len(wanted):
                    await asyncio.sleep(_PAUSE)
        _save_media(rows)
        return fetched


# Names the title index did not know, as AniList's search answered them: {compact name: [id or None, when]}.
NAME_LOOKUP_KEEP = 7 * 86400


def _lookups_store() -> Path:
    return bgjobs.jobs_root().parent / "anime_metadata" / "anilist_name_lookups.json"


async def look_up_names(names: list[str], *, limit: int = 8) -> dict[str, int]:
    """Names the offline title index does not know, asked of AniList's own search: a show newer than the
    anime-offline-database ("TANK CHAIR", "Devils Crest" -- every release of them unmatched, Nov 2026).
    Taken only where a result's title is the name itself (letters and digits), and its entry fetched so
    the index knows it from then on. Each name asked once a week, ``limit`` new ones a call."""
    try:
        kept = json.loads(_lookups_store().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        kept = {}
    kept = kept if isinstance(kept, dict) else {}
    now = time.time()
    found: dict[str, int] = {}
    asked = 0
    for name in names:
        key = compact(name)
        if not key:
            continue
        hit = kept.get(key)
        if isinstance(hit, list) and len(hit) == 2 and now - float(hit[1] or 0) < NAME_LOOKUP_KEEP:
            if hit[0]:
                found[name] = int(hit[0])
            continue
        if asked >= limit:
            continue
        asked += 1
        try:
            results = await search(name, 5)
        except Exception as exc:  # noqa: BLE001 -- asked again next time
            log.info("AniList search for %r failed: %s", name, exc)
            continue
        same = [row["anilist_id"] for row in results
                if any(compact(title or "") == key for title in (row.get("english"), row.get("romaji")))]
        aid = same[0] if len(set(same)) == 1 else None
        kept[key] = [aid, now]
        if aid:
            found[name] = aid
    if asked:
        path = _lookups_store()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(kept, separators=(",", ":")), encoding="utf-8")
        os.replace(temp, path)
    if found:
        await ensure(sorted(set(found.values())), refresh=False, max_batches=1)
    return found


async def search(query: str, limit: int = 20) -> list[dict]:
    """AniList's own search, for picking an entry by hand."""
    query = query.strip()
    if not query:
        return []
    if query.isdigit() or "anilist.co/anime/" in query:
        found = re.search(r"(\d+)", query.split("anilist.co/anime/")[-1])
        if found:
            await ensure([int(found[1])], refresh=False)
            return [as_choice(int(found[1]))] if media(int(found[1])) else []
    async with httpx.AsyncClient(timeout=30, headers={"Content-Type": "application/json"}) as client:
        answer = await _ask(client, _SEARCH, {"q": query, "n": limit})
    rows = ((answer.get("data") or {}).get("Page") or {}).get("media") or []
    return [
        {
            "anilist_id": item["id"],
            "name": (item.get("title") or {}).get("english") or (item.get("title") or {}).get("romaji"),
            "romaji": (item.get("title") or {}).get("romaji"),
            "english": (item.get("title") or {}).get("english"),
            "format": item.get("format"),
            "episodes": item.get("episodes"),
            "year": item.get("seasonYear"),
            "cover": (item.get("coverImage") or {}).get("large"),
        }
        for item in rows if isinstance(item, dict) and isinstance(item.get("id"), int)
    ]


# -- An entry ------------------------------------------------------------------


@dataclass(frozen=True)
class Anime:
    id: int
    # How it is shown: English, else romaji, else the database's title.
    name: str
    romaji: str | None
    english: str | None
    titles: tuple[str, ...]
    format: str | None = None
    episodes: int | None = None
    year: int | None = None

    @property
    def title(self) -> str:
        """The romanised title, as a release would be named."""
        return self.romaji or self.name

    def as_dict(self) -> dict[str, Any]:
        return {
            "anilist_id": self.id,
            "name": self.name,
            "romaji": self.romaji,
            "english": self.english,
            "format": self.format,
            "episodes": self.episodes,
            "year": self.year,
            "matching_titles": list(self.titles),
        }


def _anime(anilist_id: int, row: dict, kept: dict) -> Anime:
    romaji = kept.get("romaji") or row.get("title") or None
    english = kept.get("english") or None
    names = [row.get("title"), *(row.get("synonyms") or []), kept.get("romaji"), kept.get("english")]
    return Anime(
        id=anilist_id,
        name=english or romaji or str(row.get("title") or anilist_id),
        romaji=romaji,
        english=english,
        titles=tuple(dict.fromkeys(name for name in names if name)),
        format=kept.get("format") or _format_of(row.get("type")),
        episodes=kept.get("episodes") or row.get("episodes"),
        year=kept.get("year") or row.get("year"),
    )


def _format_of(kind: object) -> str | None:
    """anime-offline-database's type, in AniList's words."""
    return {"TV": "TV", "MOVIE": "MOVIE", "OVA": "OVA", "ONA": "ONA", "SPECIAL": "SPECIAL"}.get(str(kind or "").upper())


def name(anilist_id: object) -> str | None:
    """How an entry is shown: English, else romaji, else the database's title."""
    kept = media(anilist_id)
    return kept.get("english") or kept.get("romaji") or offline.entry(anilist_id).get("title") or None


def cover(anilist_id: object) -> str | None:
    return media(anilist_id).get("cover") or offline.entry(anilist_id).get("picture") or None


def kind(anilist_id: object) -> str | None:
    """Its format: TV, MOVIE, OVA, ONA, SPECIAL, MUSIC; TV_SHORT counts as TV."""
    value = media(anilist_id).get("format") or _format_of(offline.entry(anilist_id).get("type"))
    return "TV" if value == "TV_SHORT" else value


def relations(anilist_id: object) -> list[tuple[int, str, str | None]]:
    """(other entry, AniList relation type, its format) for each anime it is related to."""
    return [(int(other), str(kind_), form) for other, kind_, form in media(anilist_id).get("relations") or []]


# A film's place (``film_home``): a link that makes it part of a show, and the formats a show's entries have.
_SHOW_LINKS = frozenset({"SEQUEL", "PREQUEL", "PARENT", "SIDE_STORY", "SUMMARY"})
_SHOW_FORMATS = frozenset({"TV", "TV_SHORT", "ONA", "OVA"})
# Links that may tie a film to a show or not: a compilation of a season, a remake, "other".
_LOOSE_LINKS = frozenset({"ALTERNATIVE", "OTHER"})


async def film_home(anilist_id: object) -> tuple[str, str]:
    """Where an entry AniList files as a film belongs, and why: ("show" | "series" | "movie" | "unsure", reason).

    "show": more than one episode -- a show, whatever AniList calls it (Tatsuki Fujimoto 17-26: a
    "movie" of eight episodes), a season of its own. "series": its chain of sequels, prequels, parent,
    side stories and summaries, walked through other films, reaches a series (JUJUTSU KAISEN 0, Take On
    Me, Kizumonogatari): a Season 00 block of that show. "movie": nothing ties it to a series (Spirited
    Away, Your Name, Maquia): a film for Movies & Shows. "unsure": AniList knows nothing of it, or its only
    tie to a series is a loose one (Akira's announced remake series) -- the user decides.
    """
    aid = int(str(anilist_id))
    try:
        await ensure([aid], refresh=False)
    except Exception as exc:  # noqa: BLE001 -- unknown is "unsure", never a guess
        log.warning("AniList could not be asked about %s: %s", aid, exc)
    if not media(aid) or media(aid).get("missing"):
        return "unsure", "AniList could not be asked about it"
    count = episode_count(aid) or 0
    if count > 1:
        return "show", f"{count} episodes"
    seen = {aid}
    front = [aid]
    loose: str | None = None
    for _depth in range(8):
        await ensure(front, refresh=False)
        reached: list[int] = []
        for entry in front:
            for other, link, form in relations(entry):
                if link in _SHOW_LINKS and form in _SHOW_FORMATS:
                    return "series", f"{link.lower().replace('_', ' ')} of {name(other) or other}"
                if link in _LOOSE_LINKS and form in _SHOW_FORMATS and loose is None:
                    loose = f"linked to {name(other) or other} only as {link.lower()}"
                if link in _SHOW_LINKS | {"ALTERNATIVE"} and form in {"MOVIE", "SPECIAL"} and other not in seen:
                    seen.add(other)
                    reached.append(other)
        front = reached
        if not front:
            break
    if loose:
        return "unsure", loose
    return "movie", "no series it belongs to"


def episode_count(anilist_id: object) -> int | None:
    return media(anilist_id).get("episodes") or offline.entry(anilist_id).get("episodes")


def _own_numbers(numbered: dict, count: int) -> dict[int, str]:
    """An entry's episodes by its own numbers, from a list AniList may number another way.

    Streaming sites list a second season as "Episode 26".."Episode 37", or
    list the first season's episodes on the second's page. Numbers that fit
    the entry are taken as they are; a run of exactly as many as the entry has
    is renumbered from 1; anything else says nothing about this entry.
    """
    rows = {int(number): value for number, value in numbered.items() if str(number).isdigit()}
    if not rows or not count:
        return rows
    keys = sorted(rows)
    if keys[-1] <= count:
        return rows
    if len(keys) == count and keys[-1] - keys[0] == count - 1:
        return {number - keys[0] + 1: rows[number] for number in keys}
    return {}


# What streaming sites call an episode they have no name for -- Crunchyroll lists
# all of Bleach as "Untitled". No title, not a title.
_PLACEHOLDER_TITLES = frozenset({"untitled", "tba", "tbd", "to be announced"})


# "Episode 5", "Ep. 5", "Folge 5", "Épisode 5", "第5話": a number, no title -- the next source is asked.
_NUMBER_ONLY = re.compile(r"(?:episode|ep\.?|folge|[ée]pisode|episodio|#)\s*\d+|第\s*\d+\s*[話话集]", re.I)


def _placeholder(title: object) -> bool:
    if not isinstance(title, str):
        return True
    text = title.strip()
    return not text or text.casefold() in _PLACEHOLDER_TITLES or bool(_NUMBER_ONLY.fullmatch(text))


_SHARED_STREAMING: tuple[int, dict[int, int]] | None = None


def _streaming_owner() -> dict[int, int]:
    """Entries whose streaming list another entry carries too, to the one it belongs to.

    AniList gave Dr. STONE's first season the streaming list of SCIENCE FUTURE, its fourth --
    "Ryusui vs. Senku" as episode 1 -- and both tabs read the same (Nov 2026). The sites list the
    season they stream now, so an identical list is the newest entry's.
    """
    global _SHARED_STREAMING
    rows = media_all()
    if _SHARED_STREAMING is not None and _SHARED_STREAMING[0] == id(rows):
        return _SHARED_STREAMING[1]
    by_list: dict[tuple, list[int]] = {}
    for aid, row in rows.items():
        titles = tuple(sorted(str(title).casefold() for title in (row.get("streaming") or {}).values() if title))
        if len(titles) >= 3:
            by_list.setdefault(titles, []).append(aid)
    owner: dict[int, int] = {}
    for aids in by_list.values():
        if len(aids) > 1:
            # A season's, not a film's or a special's (One Piece's list is the series', not Episode of
            # Skypiea's); the other seasons take MyAnimeList's titles, which are their own.
            seasons = [aid for aid in aids if kind(aid) in SEASON_FORMATS]
            newest = max(seasons or aids, key=lambda aid: (str(rows[aid].get("start") or ""), aid))
            owner.update({aid: newest for aid in aids if aid != newest})
    _SHARED_STREAMING = (id(rows), owner)
    return owner


def episodes(anilist_id: object) -> list[tuple[int, str | None, str | None]]:
    """(number, title, air date) of each of its episodes, as far as known.

    As many as AniList says it has; while it is airing and has no count yet,
    as many as are scheduled.
    """
    kept = media(anilist_id)
    count = episode_count(anilist_id) or 0
    airing = _own_numbers(kept.get("airing") or {}, count)
    # Another entry's list (_streaming_owner) names none of this one's episodes.
    shared = _streaming_owner().get(int(anilist_id)) if str(anilist_id).isdigit() else None
    streaming = {
        number: title
        for number, title in _own_numbers({} if shared else kept.get("streaming") or {}, count).items()
        if not _placeholder(title)
    }
    # Where the streaming sites name none, MyAnimeList's titles, as far as they are kept.
    # Its list is this very entry's (AniList links it), numbered as its own, so
    # it is taken as it is: an airing show's runs ahead of AniList's count (One
    # Piece, 1180 against 1168), which _own_numbers would read as another
    # entry's list and drop whole.
    mal = {
        number: title
        for number, title in (jikan.titles(kept["mal_id"]) if kept.get("mal_id") else {}).items()
        if not _placeholder(title)
    }
    last = count or max([*airing, *streaming], default=0)
    if not finished(anilist_id):
        # While it airs the count lags: AniList gives none for One Piece, and
        # the offline database's 1168 left episodes 1169-1178 on disk untitled.
        last = max([last, *airing, *streaming, *mal])
    # Where neither names one, TMDB's (the episode check's copy of its show, matched by air dates: no request
    # here). MyAnimeList often has none for a month or two after a season ends; TMDB usually has them.
    lacking = [n for n in range(1, last + 1) if n not in streaming and n not in mal]
    tmdb: dict[int, str] = {}
    if lacking and str(anilist_id).isdigit():
        from bankai.web import anime_verify

        tmdb = {n: t for n, t in anime_verify.tmdb_titles(int(anilist_id), lacking).items() if not _placeholder(t)}
    return [(n, streaming.get(n) or mal.get(n) or tmdb.get(n), airing.get(n)) for n in range(1, last + 1)]


def untitled(anilist_id: object) -> bool:
    """Has it episodes the streaming sites name none of? Then MyAnimeList is asked (see jikan)."""
    return any(title is None for _number, title, _aired in episodes(anilist_id))


def finished(anilist_id: object) -> bool:
    return (media(anilist_id).get("status") or offline.entry(anilist_id).get("status")) == "FINISHED"


def year(anilist_id: object) -> int | None:
    return media(anilist_id).get("year") or offline.entry(anilist_id).get("year")


def as_choice(anilist_id: int) -> dict:
    """An entry as the pick-an-anime dialog shows it."""
    kept = media(anilist_id)
    return {
        "anilist_id": anilist_id,
        "name": name(anilist_id),
        "romaji": kept.get("romaji"),
        "english": kept.get("english"),
        "format": kind(anilist_id),
        "episodes": episode_count(anilist_id),
        "year": year(anilist_id),
        "cover": cover(anilist_id),
    }


# -- The title index -------------------------------------------------------------


@dataclass
class Resolution:
    anime: Anime | None = None
    method: str = ""
    candidates: list[int] = field(default_factory=list)
    error: str | None = None


@dataclass
class _Index:
    anime: dict[int, Anime]
    exact: dict[str, set[int]]
    loose: dict[str, set[int]]
    primary: dict[str, set[int]] = field(default_factory=dict)
    compact: dict[str, set[int]] = field(default_factory=dict)


_INDEX: tuple[tuple[float, float], _Index] | None = None


def build_index(entries: dict[int, dict], kept: dict[int, dict]) -> _Index:
    """The lookup tables: every title of every entry, its main ones apart."""
    anime: dict[int, Anime] = {}
    exact: dict[str, set[int]] = defaultdict(set)
    primary: dict[str, set[int]] = defaultdict(set)
    loose_keys: dict[str, set[int]] = defaultdict(set)
    compact_keys: dict[str, set[int]] = defaultdict(set)
    for anilist_id in set(entries) | set(kept):
        row = entries.get(anilist_id, {})
        api = kept.get(anilist_id, {})
        if api.get("missing") and not row:
            continue
        entry = _anime(anilist_id, row, api)
        anime[anilist_id] = entry
        mains = {row.get("title"), api.get("romaji"), api.get("english")}
        for value in entry.titles:
            exact[normalise(value)].add(anilist_id)
            loose_keys[loose(value)].add(anilist_id)
            compact_keys[compact(value)].add(anilist_id)
            if value in mains:
                primary[normalise(value)].add(anilist_id)
    for table in (exact, primary, loose_keys, compact_keys):
        table.pop("", None)
    return _Index(anime=anime, exact=dict(exact), loose=dict(loose_keys), primary=dict(primary), compact=dict(compact_keys))


def table() -> _Index | None:
    """The index over what is kept; rebuilt when either source changes. No network."""
    global _INDEX
    stamps = []
    for path in (offline._store(), _media_store()):
        try:
            stamps.append(path.stat().st_mtime)
        except OSError:
            stamps.append(0.0)
    revision = (stamps[0], stamps[1])
    if not stamps[0] and not stamps[1]:
        return None
    if _INDEX is None or _INDEX[0] != revision:
        _INDEX = (revision, build_index(offline.entries(), media_all()))
    return _INDEX[1]


async def index() -> _Index | None:
    return await asyncio.to_thread(table)


def cached_index() -> _Index | None:
    """The index as last built, without building it; for sync callers that must not wait."""
    return _INDEX[1] if _INDEX is not None else table()


async def anime(anilist_id: int) -> Anime | None:
    found = await index()
    if found is None:
        return None
    if int(anilist_id) not in found.anime:
        await ensure([int(anilist_id)], refresh=False)
        found = await index()
    return found.anime.get(int(anilist_id)) if found else None


def _names(value: str) -> list[str]:
    """The name, each side of a "Romaji | English" pair, and without a language tag."""
    variants = [value.strip()]
    if "|" in value:
        variants.extend(part.strip() for part in value.split("|"))
    variants.extend(_LANGUAGE_TAG.sub("", variant) for variant in list(variants))
    return list(dict.fromkeys(v for v in variants if v))


def resolve_in(found: _Index, value: str) -> Resolution:
    """Which AniList entry an Erai show name is; over a built index, no network.

    Strictest first, each level only when it finds exactly one entry: main
    titles, then synonyms too, then romanisation-insensitive, then without
    spaces, then a sequel traced by its season number.
    """
    names = _names(value)
    ambiguous: set[int] = set()
    levels = (
        (found.primary, normalise, "exact"),
        (found.exact, normalise, "exact"),
        (found.loose, loose, "loose"),
        (found.compact, compact, "loose"),
    )
    for lookup, key, method in levels:
        for variant in names:
            hits = lookup.get(key(variant), set())
            if len(hits) == 1:
                hit = next(iter(hits))
                return Resolution(found.anime[hit], method if variant == names[0] else "split")
            if len(hits) > 1 and not ambiguous:
                ambiguous = set(hits)
    seasonal = _resolve_season(found, names[0])
    if seasonal.anime is None and ":" in names[0]:
        # "Ore dake Level Up na Ken Season 2: Arise from the Shadow": the
        # season marker sits before a subtitle.
        seasonal = _resolve_season(found, names[0].rsplit(":", 1)[0])
    if seasonal.anime is not None or not ambiguous:
        return seasonal
    picked = _settle_ambiguity(found, ambiguous)
    if picked is not None:
        return Resolution(found.anime[picked], "chain")
    return Resolution(
        candidates=sorted(ambiguous),
        error="AniList match is ambiguous: " + ", ".join(found.anime[a].name for a in sorted(ambiguous)[:4]),
    )


def _next_season(anilist_id: int) -> int | None:
    """The entry that continues a show's seasons after this one: its TV-like sequel -- through a special
    or film between two seasons, whose own sequel the next season is (Dr. STONE: STONE WARS, then the
    special "Ryusui", then NEW WORLD; "Dr STONE S04E29" found no fourth season, Nov 2026)."""
    sequels = [other for other, kind_, form in relations(anilist_id) if kind_ == "SEQUEL" and form in SEASON_FORMATS]
    if not sequels:
        sequels = [
            after
            for other, kind_, form in relations(anilist_id) if kind_ == "SEQUEL" and form not in SEASON_FORMATS
            for after, kind_after, form_after in relations(other) if kind_after == "SEQUEL" and form_after in SEASON_FORMATS
        ]
    return min(sequels, key=lambda other: (year(other) or 9999, other)) if sequels else None


def _first_season(found: _Index, hits: set[int]) -> int | None:
    """Of the entries a show's bare name finds, the first season: TV-like, earliest."""
    seasons = [aid for aid in hits if kind(aid) in {"TV", "ONA"}]
    pool = seasons or list(hits)
    return min(pool, key=lambda aid: (year(aid) or 9999, aid)) if pool else None


_LATER_PART = re.compile(r"\b(?:part|cour)\s*(?:[2-9]|ii)\b|\b(?:2nd|second|3rd|third)\s+(?:part|cour)\b", re.IGNORECASE)


def _is_later_part(found: _Index, anilist_id: int) -> bool:
    """Whether an entry is a season's second (or later) part, by its titles."""
    entry = found.anime.get(anilist_id)
    return entry is not None and any(_LATER_PART.search(value) for value in (entry.romaji, entry.english) if value)


def _resolve_season(found: _Index, value: str) -> Resolution:
    """A sequel named by season number, found by walking the show's sequels on AniList.

    Release names say "6th Season" where AniList names an entry by year or
    subtitle. Season N is the show's first season followed N-1 times to the
    TV sequel; a "Part N" goes N-1 further.
    """
    match = _SEASON_MARKER.match(value.strip())
    if not match:
        return Resolution(error="No AniList entry has this title")
    base = match["base"] or match["base_only"]
    part = int(match["part"] or match["part_only"] or 1)
    hits = (
        found.primary.get(normalise(base))
        or found.exact.get(normalise(base))
        or found.loose.get(loose(base))
        or set()
    )
    current = _first_season(found, hits)
    if current is None:
        return Resolution(error="No AniList entry has this title, and its season cannot be traced")
    if match["base_only"]:
        steps = part - 1  # a bare "Part N" continues the base itself
    elif match["final"]:
        steps = 10**3  # to the last season there is
    else:
        season = int(match["season"] or match["nth"] or _SPELLED.get((match["spelled"] or "").casefold(), 1))
        steps = season - 1 + (part - 1)
    if not match["base_only"] and not match["final"]:
        # A season's second part is its own entry on AniList ("Shingeki no Kyojin Season 3 Part 2"):
        # walked as a season, "S04" of Attack on Titan was Season 3 Part 2 and Re:Zero's 4th season
        # its 3rd (Nov 2026). Seasons step past parts; the parts asked for come after.
        # Where that reaches no season, the parts are what the name counts: Chitose-kun's "S2" is its
        # "2nd Cour".
        seasons, start = steps - (part - 1), current
        for _ in range(seasons):
            after = _next_season(current)
            while after is not None and _is_later_part(found, after):
                after = _next_season(after)
            if after is None:
                current = start
                break
            current = after
        else:
            steps = part - 1
    for _ in range(steps):
        after = _next_season(current)
        if after is None:
            if match["final"]:
                break
            return Resolution(error="AniList's sequels of this show do not reach that season yet")
        current = after
    entry = found.anime.get(current)
    if entry is None:
        return Resolution(error="That season is not in the title index yet")
    return Resolution(entry, "season")


async def resolve(value: str) -> Resolution:
    found = await index()
    if found is None:
        return Resolution(error="AniList titles are unavailable")
    result = resolve_in(found, value)
    if result.anime is None and _SEASON_MARKER.match(value.strip()):
        # The sequels walked may not be fetched yet: fetch the show's, and try again.
        base = _SEASON_MARKER.match(value.strip())
        name_ = base["base"] or base["base_only"]
        hits = found.primary.get(normalise(name_)) or found.exact.get(normalise(name_)) or set()
        chain = set(hits)
        for _ in range(6):
            await ensure(chain, refresh=False, max_batches=1)
            more = {other for aid in chain for other, kind_, _form in relations(aid) if kind_ == "SEQUEL"} - chain
            if not more:
                break
            chain |= more
        result = resolve_in(await index(), value)
    return result


def _settle_ambiguity(found: _Index, candidates: set[int]) -> int | None:
    """One of several entries a name finds, where they are all one show's seasons and parts, one after
    the other ("DAN DA DAN": its three seasons; "Dr. STONE Season 4": SCIENCE FUTURE and its Cour 3): its
    first, from which an episode past its end settles into the right part (``settle_in``). Unrelated
    entries stay ambiguous: two titles apart by punctuation alone are no choice to guess."""
    first = min(candidates, key=lambda aid: (year(aid) or 9999, aid))
    reached, current = {first}, first
    for _ in range(12):
        current = _next_season(current)
        if current is None:
            break
        reached.add(current)
    return first if candidates <= reached and (kind(first) or found.anime[first].format) in SEASON_FORMATS else None


def settle_in(entry: Anime, episode: int) -> tuple[Anime, int]:
    """Put an episode number past the end of its entry where it belongs; no network.

    AniList splits a season with a broadcast break into parts, each numbered
    from 1. Some releases number straight through instead -- Crunchyroll calls
    the first episode of a second cour "13". Past the entry's episode count,
    the number moves on into its TV sequel.
    """
    found = cached_index()
    current, number = entry, episode
    for _ in range(12):
        count = episode_count(current.id)
        after = _next_season(current.id)
        if not count or number <= count or after is None or found is None or after not in found.anime:
            break
        number -= count
        current = found.anime[after]
    return current, number


async def settle(entry: Anime, episode: int) -> tuple[Anime, int]:
    await ensure([entry.id], refresh=False, max_batches=1)
    after = _next_season(entry.id)
    if after is not None:
        await ensure([after], refresh=False, max_batches=1)
    return settle_in(entry, episode)


__all__ = [
    "Anime",
    "Resolution",
    "anime",
    "as_choice",
    "build_index",
    "cached_index",
    "cover",
    "ensure",
    "episode_count",
    "episodes",
    "finished",
    "index",
    "kind",
    "media",
    "name",
    "normalise",
    "relations",
    "resolve",
    "resolve_in",
    "search",
    "settle",
    "settle_in",
    "table",
    "year",
]
