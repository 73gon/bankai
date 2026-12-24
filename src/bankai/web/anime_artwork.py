"""Each anime collection's artwork: what Jellyfin shows of it, chosen automatically or by hand.

AniList keeps a poster and a banner per entry; TMDB keeps backdrops, logos,
landscape thumbs and season posters -- the "Specials" season's too, which no
AniList entry is. The layout (anime_layout.write_nfo) writes each slot as
the local image Jellyfin reads:

    poster     poster.jpg       the show's poster
    fanart     fanart.jpg       backdrop
    landscape  landscape.jpg    thumb: a backdrop with the title on it
    logo       logo.png         clear logo
    banner     banner.jpg       wide banner
    season:N   Season NN/poster.jpg

Posters go to TMDB's with the title on them, a clean one (web.artwork_pick: the title alone, not a cinema
advertisement) in English first, then German, then any language; AniList's cover -- art without the title -- when
TMDB has no clean one. The thumb likewise: a clean backdrop with the title, else one with more text, else textless. A slot chosen by hand (any picture's URL, offered from both sources in the
show's Artwork dialog) is kept in ``anime_artwork.json`` by collection id and
wins over the automatic choice; "Automatic" forgets it.
"""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from bankai import net
from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.metadata import anilist, animelists, tmdb
from bankai.web import anime_collections as collections
from bankai.web import artwork_pick

SHOW_SLOTS: dict[str, tuple[str, str]] = {
    "poster": ("Poster", "poster.jpg"),
    "fanart": ("Backdrop", "fanart.jpg"),
    "landscape": ("Thumb", "landscape.jpg"),
    "logo": ("Logo", "logo.png"),
    "banner": ("Banner", "banner.jpg"),
}
# Every file the layout may write in a show's folder, for its tidying.
FILES = frozenset(name for _label, name in SHOW_SLOTS.values())

_LOCK = threading.Lock()


def season_slot(number: int) -> str:
    return f"season:{number}"


def _path() -> Path:
    return bgjobs.jobs_root().parent / "anime_artwork.json"


def load() -> dict[str, dict[str, str]]:
    """The slots chosen by hand: collection id -> slot -> URL."""
    try:
        raw = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def choose(cid: int, slot: str, url: str | None) -> None:
    """Keep a slot's picture chosen by hand; None gives it back to the automatic choice."""
    with _LOCK:
        rows = load()
        mine = dict(rows.get(str(cid)) or {})
        if url:
            mine[slot] = url
        else:
            mine.pop(slot, None)
        if mine:
            rows[str(cid)] = mine
        else:
            rows.pop(str(cid), None)
        path = _path()
        write_json(path, rows, ensure_ascii=False)


def _tmdb_on() -> bool:
    return get_settings().anime.artwork_tmdb and tmdb.configured()


def _members(row: collections.Collection) -> list[int]:
    """The title entry first, then the rest in order."""
    title = row.title if row.title is not None else (row.members[0] if row.members else None)
    return list(dict.fromkeys([aid for aid in [title, *row.members] if aid is not None]))


def show_ref(row: collections.Collection) -> tuple[str, int] | None:
    """The TMDB show (else film) the collection is: its title entry's, else its first member's that has one;
    else the show its approved age rating was matched to (age_ratings, in its tvshow.nfo) -- the anime lists
    lag behind new shows, and Release that Witch, Crowned in a Hundred Days and Victoria of Many Faces had
    no TMDB picture at all, no logo, while their NFO named the show (Dec 2026)."""
    from bankai.web import age_ratings

    members = _members(row)
    for kind in ("tv", "movie"):
        for aid in members:
            found = animelists.ids(aid).get(f"tmdb_{kind}")
            if found:
                return kind, int(found)
    approved = age_ratings.nfo_rating(row.id)[1] if getattr(row, "id", None) is not None else None
    return ("tv", int(approved)) if approved else None


def _season_numbers(plan: collections.Plan) -> set[int]:
    numbers = plan.numbers()
    if plan.specials:
        numbers.add(0)
    return numbers


def wanted(row: collections.Collection, plan: collections.Plan) -> dict[tuple[str, int], set[int]]:
    """The TMDB records a collection's artwork is read from, and the seasons of each."""
    out: dict[tuple[str, int], set[int]] = {}
    ref = show_ref(row)
    if ref is not None:
        out[ref] = {0} if ref[0] == "tv" and plan.specials else set()
    for aid in plan.seasons:
        ids = animelists.ids(aid)
        if ids.get("tmdb_tv") and isinstance(ids.get("tmdb_season"), int):
            out.setdefault(("tv", int(ids["tmdb_tv"])), set()).add(int(ids["tmdb_season"]))
    return out


def _anilist(aid: int, url: str | None, label: str) -> dict[str, Any] | None:
    if not url:
        return None
    return {"url": url, "preview": url, "source": "anilist", "label": label, "anilist_id": aid, "lang": None}


# How a picture's language ranks, by what the slot wants: where there is text, English first, then
# German, then any other language with text, textless last; a textless picture first where the
# text would be in the way (a backdrop). The automatic choice of a poster or thumb goes further
# (web.artwork_pick): a clean picture with the title over a cinema advertisement.
_TEXT_FIRST = {"en": 0, "de": 1, None: 9}
_TEXTLESS_FIRST = {None: 0, "en": 1}
# The anime library is in English.
LANGUAGE = "en"


def _by_language(images: list[dict], rank: dict) -> list[dict]:
    """TMDB's pictures by language as ``rank`` says, the rest after; best voted first within each."""
    return sorted(images or [], key=lambda item: rank.get(item.get("lang"), len(rank)))


def _tmdb(item: dict, label: str, preview: str = "w342") -> dict[str, Any]:
    return {
        "url": tmdb.url(item["path"]),
        "path": item["path"],
        "preview": tmdb.url(item["path"], preview),
        "source": "tmdb",
        "label": label,
        "lang": item.get("lang"),
        "width": item.get("w"),
        "height": item.get("h"),
    }


def candidates(row: collections.Collection, plan: collections.Plan) -> dict[str, list[dict[str, Any]]]:
    """What each slot can show, best first: AniList's pictures, then TMDB's (from what is kept of it)."""
    members = _members(row)
    out: dict[str, list[dict[str, Any]]] = {slot: [] for slot in SHOW_SLOTS}
    for number in sorted(_season_numbers(plan)):
        out[season_slot(number)] = []

    def add(slot: str, item: dict[str, Any] | None) -> None:
        if item is not None and slot in out and all(seen["url"] != item["url"] for seen in out[slot]):
            out[slot].append(item)

    for aid in members:
        name = collections.entry_name(aid)
        add("poster", _anilist(aid, anilist.cover(aid), name))
        add("banner", _anilist(aid, anilist.media(aid).get("banner"), name))
    for number in sorted(plan.numbers()):
        # A season of several entries is pictured after its first, as it is named; an arc after its entry.
        first = plan.first_of(number)
        for aid in [first, *(aid for aid, at in plan.seasons.items() if at == number and aid != first)]:
            if aid is not None:
                add(season_slot(number), _anilist(aid, anilist.cover(aid), collections.entry_name(aid)))
    for aid in plan.specials:
        add(season_slot(0), _anilist(aid, anilist.cover(aid), collections.entry_name(aid)))

    ref = show_ref(row)
    kept = tmdb.images(*ref) if ref is not None else {}
    for item in _by_language(kept.get("posters"), _TEXT_FIRST):
        add("poster", _tmdb(item, "TMDB"))
    # Textless backdrops first: the title on a backdrop sits under Jellyfin's own.
    for item in _by_language(kept.get("backdrops"), _TEXTLESS_FIRST):
        add("fanart", _tmdb(item, "TMDB", "w780"))
    # A thumb is the opposite: the title on it is the point, in English.
    for item in _by_language(kept.get("backdrops"), _TEXT_FIRST):
        add("landscape", _tmdb(item, "TMDB", "w780"))
    # Jellyfin reads logo.png; TMDB has some logos only as SVG. A logo is text: English first.
    for item in _by_language(kept.get("logos"), {"en": 0}):
        if str(item.get("path") or "").casefold().endswith(".png"):
            add("logo", _tmdb(item, "TMDB", "w500"))
    for aid in members:
        add("fanart", _anilist(aid, anilist.media(aid).get("banner"), collections.entry_name(aid)))
    if ref is not None and ref[0] == "tv" and plan.specials:
        for item in _by_language((kept.get("seasons") or {}).get("0"), _TEXT_FIRST):
            add(season_slot(0), _tmdb(item, "TMDB Specials"))
    for aid, number in sorted(plan.seasons.items(), key=lambda pair: pair[1]):
        ids = animelists.ids(aid)
        if ids.get("tmdb_tv") and isinstance(ids.get("tmdb_season"), int):
            season = ids["tmdb_season"]
            for item in _by_language((tmdb.images("tv", int(ids["tmdb_tv"])).get("seasons") or {}).get(str(season)), _TEXT_FIRST):
                add(season_slot(number), _tmdb(item, f"TMDB season {season}"))
    return out


def _titles(row: collections.Collection) -> dict[str, str]:
    """The show's titles as TMDB has them: what a clean poster's text may say."""
    ref = show_ref(row)
    return dict(tmdb.images(*ref).get("titles") or {}) if ref is not None else {}


def _texted(items: list[dict[str, Any]], titles: dict[str, str]) -> tuple[dict[str, Any] | None, str]:
    """The best TMDB picture with the title on it (web.artwork_pick): a clean one in English, then
    German, then any language; else the best advertisement-style one ("ad"); "none" without text."""
    return artwork_pick.choose(items, artwork_pick.languages(LANGUAGE, titles), titles)


def _automatic(slot: str, items: list[dict[str, Any]], tmdb_on: bool, taken: frozenset[str] = frozenset(),
               titles: dict[str, str] | None = None) -> str | None:
    """The automatic choice of a slot, from its candidates. ``taken``: posters an earlier season already shows
    (two parts of one cour are one TMDB season), not given to this one."""
    titles = titles or {}
    usable = [item for item in items if tmdb_on or item["source"] != "tmdb"]
    from_tmdb = [item for item in usable if item["source"] == "tmdb"]
    from_anilist = [item for item in usable if item["source"] == "anilist"]
    if slot == "poster" or (slot.startswith("season:") and slot != season_slot(0)):
        # A clean poster with the title on it, from TMDB (its language tag says the text's); else AniList's
        # cover -- art without the title -- of the title entry or the season's first entry; a cinema
        # advertisement only where there is neither.
        item, verdict = _texted([item for item in from_tmdb if item["url"] not in taken], titles)
        clean = [item] if item is not None and verdict in {"clean", "unread"} else []
        pick = clean or from_anilist[:1] or ([item] if item is not None else []) or from_tmdb[:1]
    elif slot == "banner":
        pick = from_anilist[:1] or from_tmdb[:1]
    elif slot == season_slot(0):
        # Specials are no one entry: TMDB's specials season, else the first side story's cover.
        pick = from_tmdb[:1] or from_anilist[:1]
    elif slot == "landscape":
        # A thumb with the title on it, clean before an advertisement; textless only without either.
        item, _verdict = _texted(from_tmdb, titles)
        if artwork_pick.foreign(item):
            # Only Japanese text (or another script) on offer: a textless one reads better.
            textless = [candidate for candidate in from_tmdb if not candidate.get("lang")]
            pick = textless[:1] or [item]
        else:
            pick = [item] if item is not None else from_tmdb[:1]
    elif slot == "logo":
        # One that reads on a dark background (ZonTV's): a light one first, English before the rest.
        light = artwork_pick.light_first(*_logo_groups(from_tmdb))
        pick = [light] if light is not None else from_anilist[:1]
    else:  # fanart
        pick = from_tmdb[:1] or from_anilist[:1]
    return pick[0]["url"] if pick else None


def _logo_groups(logos: list[dict[str, Any]]) -> tuple[list[list[dict[str, Any]]], list[dict[str, Any]]]:
    """TMDB's logo candidates: English and German (in that order), and the other languages' apart."""
    groups = [[item for item in logos if item.get("lang") == language] for language in ("en", "de")]
    return [group for group in groups if group], [item for item in logos if item.get("lang") not in ("en", "de")]


def _choices(cid: int, slots: dict[str, list[dict[str, Any]]], tmdb_on: bool,
             titles: dict[str, str] | None = None) -> dict[str, str | None]:
    """Each slot's picture: chosen by hand, else automatic -- seasons in order, none getting a TMDB poster an
    earlier season already has."""
    chosen = load().get(str(cid)) or {}
    out: dict[str, str | None] = {}
    seasons: set[str] = set()
    order = sorted(slots, key=lambda slot: (slot.startswith("season:"), int(slot.split(":", 1)[1]) if slot.startswith("season:") else 0))
    for slot in order:
        url = chosen.get(slot) or _automatic(slot, slots[slot], tmdb_on, frozenset(seasons), titles)
        if slot.startswith("season:") and url:
            seasons.add(url)
        out[slot] = url
    return {slot: out[slot] for slot in slots}


def text_verdicts(cid: int, row: collections.Collection, plan: collections.Plan) -> dict[str, str]:
    """Whether the show's poster and thumb have a clean picture with the title: slot -> "clean" / "ad" /
    "none" -- "chosen" where one was chosen by hand. For the library's "no text artwork" mark."""
    chosen = load().get(str(cid)) or {}
    found = candidates(row, plan)
    titles = _titles(row)
    out: dict[str, str] = {}
    for slot in ("poster", "landscape"):
        if chosen.get(slot):
            out[slot] = "chosen"
            continue
        _item, out[slot] = _texted([item for item in found.get(slot) or [] if item["source"] == "tmdb"], titles)
    return out


def _texts_path() -> Path:
    return bgjobs.jobs_root().parent / "anime_artwork_text.json"


def text_marks() -> dict[str, dict[str, str]]:
    """What ``read_texts`` last found per collection id: slot -> "clean" / "unread" / "ad" / "none" / "chosen"."""
    try:
        raw = json.loads(_texts_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


async def read_texts(pairs: Iterable[tuple[collections.Collection, collections.Plan]], *, limit: int = 40) -> int:
    """Read the text on the TMDB pictures the automatic poster, season posters and thumb look at
    (web.artwork_pick), at most ``limit`` pictures a pass, and keep what each collection's poster and
    thumb have (``text_marks``). Returns how many pictures were read."""
    if not _tmdb_on():
        return 0
    done = 0
    marks: dict[str, dict[str, str]] = {}
    async with net.async_client(timeout=30, follow_redirects=True) as client:
        for row, plan in pairs:
            if done < limit and artwork_pick.available():
                found = await asyncio.to_thread(candidates, row, plan)
                titles = _titles(row)
                wanted = artwork_pick.languages(LANGUAGE, titles)
                groups, rest = _logo_groups([item for item in found.get("logo") or [] if item["source"] == "tmdb"])
                done += await artwork_pick.read_tones(groups, client, rest)
                for slot, items in found.items():
                    if done >= limit:
                        break
                    if slot == season_slot(0) or not (slot in {"poster", "landscape"} or slot.startswith("season:")):
                        continue
                    kind = "landscape" if slot == "landscape" else "poster"
                    done += await artwork_pick.read(
                        [item for item in items if item["source"] == "tmdb"], wanted, titles, kind, client
                    )
            marks[str(row.id)] = await asyncio.to_thread(text_verdicts, row.id, row, plan)
    if marks != text_marks():
        await asyncio.to_thread(write_json, _texts_path(), marks, ensure_ascii=False)
    return done


def resolved(cid: int, row: collections.Collection, plan: collections.Plan) -> dict[str, str]:
    """Each slot's picture: chosen by hand, else automatic. A slot with neither is left out."""
    return {slot: url for slot, url in _choices(cid, candidates(row, plan), _tmdb_on(), _titles(row)).items() if url}


def panel(cid: int, row: collections.Collection, plan: collections.Plan) -> list[dict[str, Any]]:
    """The Artwork dialog: each slot's label, picture now, whether chosen by hand, and what it can show."""
    chosen = load().get(str(cid)) or {}
    tmdb_on = _tmdb_on()
    slots = []
    found = candidates(row, plan)
    picked = _choices(cid, found, tmdb_on, _titles(row))
    for slot, items in found.items():
        if slot.startswith("season:"):
            number = int(slot.split(":", 1)[1])
            label = "Specials poster" if number == 0 else f"Season {number} poster"
        else:
            label = SHOW_SLOTS[slot][0]
        url = picked[slot]
        slots.append(
            {
                "slot": slot,
                "label": label,
                "url": url,
                "chosen": bool(chosen.get(slot)),
                "candidates": [item for item in items if tmdb_on or item["source"] != "tmdb"],
            }
        )
    return slots


async def ensure(pairs: Iterable[tuple[collections.Collection, collections.Plan]], *, limit: int = 10) -> int:
    """Fetch the TMDB records these collections need, at most ``limit``. Returns how many were fetched."""
    if not _tmdb_on():
        return 0
    fetched = 0
    for row, plan in pairs:
        for (kind, tmdb_id), seasons in wanted(row, plan).items():
            if fetched >= limit:
                return fetched
            if not tmdb.due(kind, tmdb_id, seasons):
                continue
            if not await tmdb.ensure(kind, tmdb_id, seasons):
                return fetched  # TMDB is refusing or down: the next pass tries again
            fetched += 1
    return fetched


__all__ = [
    "FILES",
    "LANGUAGE",
    "SHOW_SLOTS",
    "candidates",
    "choose",
    "ensure",
    "load",
    "panel",
    "read_texts",
    "resolved",
    "season_slot",
    "show_ref",
    "text_marks",
    "text_verdicts",
    "wanted",
]
