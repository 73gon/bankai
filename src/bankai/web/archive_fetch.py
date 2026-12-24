"""Downloads out of the archive (web.archive): an entry fetched again, what the library lost, and substitutes for
titles whose own torrent is not known.

A film or show goes the review's way (``mas_download``): what is there now is replaced and kept a week. Anime goes
the library's "Replace with magnet link" way (``erai.replace_from_magnet``), which has its own check for German.
Manga is only listed: its magnet and page.
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any

from bankai.logging import get_logger
from bankai.web import archive

log = get_logger(__name__)

# Titles looked up a pass for a substitute, and how long until one nothing was found for is asked again.
TITLES_PER_PASS = 2
AGAIN = 30 * 86400.0
SOONER = 3 * 86400.0
_FOREIGN = re.compile(r"\b(latino|castellano|spanish|espa[nñ]ol|dublado|ita|vostfr|vff|truefrench)\b", re.I)
_CAM = re.compile(r"\b(cam(rip)?|hdcam|ts|telesync|hdts|tc)\b", re.I)
MIN_SEEDS = 3


async def fetch(row: dict[str, Any], *, confirmed: bool = False) -> dict[str, Any]:
    """Download an entry (or an alternative: ``covers`` absent) again. ValueError: it cannot be; ``mas_download.Conflict``."""
    from bankai.torrent import uploads
    from bankai.web import direct, mas_download, mas_releases

    if row["private"] if "private" in row.keys() else False:
        if archive.kept_torrent(row["hash"]) is None:
            raise ValueError("a private tracker's torrent: add it from its page")
    magnet = row.get("magnet") or uploads.magnet(row["hash"], row["release"] or row["hash"])
    if row["kind"] == "manga":
        raise ValueError("manga is added from the Manga search: its magnet and page are listed here")
    if row["kind"] == "anime":
        return await _fetch_anime(row, magnet, confirmed=confirmed)
    library = await asyncio.to_thread(archive.Library)
    held = library.titles.get(library.title_of(row) or "") or {}
    release = {
        "title": row["release"] or row["title"], "kind": row["kind"], "magnet_uri": magnet, "info_hash": row["hash"], "info_url": row.get("info_url"),
        "size_bytes": row.get("size"), "guess": {**direct.guess(row["release"] or ""), "season": _season(row)},
        "match": {"tmdb_id": row.get("tmdb_id") or held.get("tmdb_id"), "name": held.get("name") or row.get("title"),
                  "year": held.get("year") or row.get("year")},
    }
    if not release["match"]["tmdb_id"]:
        release["match"].pop("tmdb_id")
        if row["kind"] == "movie" and held:
            raise ValueError("the library's title for it has no TMDB match")
    replace, any_language = False, True
    if release["match"].get("tmdb_id"):
        said = await asyncio.to_thread(mas_releases.compared, release)
        replace = bool(said["replaces"])
        # A release never downloaded only has its name's word for German: it is checked before it takes the place of a
        # German file. What was downloaded once is known, and wanted as it is.
        if row.get("source") != "download" and said["owned"] and said["owned"]["german"]:
            any_language = False
    return await mas_download.queue(release, replace=replace, any_language=any_language, label="From the archive")


def _season(row: dict[str, Any]) -> int | None:
    if row["kind"] != "show":
        return None
    seasons = {int(match[1]) for code in row.get("covers") or [] if (match := re.match(r"S(\d+)", code))}
    if len(seasons) == 1:
        return seasons.pop()
    from bankai.web import direct

    return None if seasons else direct.guess(row["release"] or "")["season"]


async def _fetch_anime(row: dict[str, Any], magnet: str, *, confirmed: bool) -> dict[str, Any]:
    from bankai.metadata import anilist
    from bankai.web import anime_collections, anime_files, anime_layout, erai

    wanted: dict[int, set[int]] = {}
    for code in row.get("covers") or ([f"{row['anilist_id']}:*"] if row.get("anilist_id") else []):
        aid, _, number = code.partition(":")
        if number == "*":
            total = int(anilist.media(int(aid)).get("episodes") or 0)
            wanted.setdefault(int(aid), set()).update(range(1, total + 1))
        else:
            wanted.setdefault(int(aid), set()).add(int(number))
    if not any(wanted.values()):
        raise ValueError("which episodes it holds is not known: use Replace with magnet link on the show's page")

    def places() -> tuple[list[str], list[dict[str, Any]]]:
        held, _listed = anime_files.library_episodes(set(wanted))
        layout = anime_layout.Layout.build(anime_collections.load(), anime_files.load())
        paths, missing = [], []
        for aid, numbers in wanted.items():
            for number in sorted(numbers):
                files = held.get(aid, {}).get(number)
                if files:
                    paths += [str(path) for path in files]
                    continue
                cid = layout.of.get(aid)
                place = layout.plans[cid].place(aid, number) if cid is not None else None
                missing.append({"anilist_id": aid, "anilist_episode": number, "season_number": place[0] if place else 1, "episode": place[1] if place else number})
        return paths, missing

    paths, missing = await asyncio.to_thread(places)
    return await erai.replace_from_magnet(list(dict.fromkeys(paths)), magnet, lose_german=confirmed, missing=missing)


# -- what the library lost ---------------------------------------------------------------------------------


def lost() -> list[dict[str, Any]]:
    """The newest downloads of titles, or episodes, the library no longer has: what a dead drive held -- or what was
    deleted on purpose, which only the user can tell. Films, shows and anime."""
    library = archive.Library()
    with archive._open() as db:
        rows = [dict(row) for row in db.execute("SELECT * FROM entries WHERE source = 'download' AND kind != 'manga' ORDER BY current_at DESC")]
    import json

    out, claimed = [], set()
    for row in rows:
        row["covers"] = json.loads(row["covers"])
        key = archive._title_key(row, library)
        held = library.effective(library.title_of(row), row["covers"])
        wanted = {(key, code) for code in row["covers"] if code not in held and not (code.endswith("*") and held)} - claimed
        claimed |= {(key, code) for code in row["covers"]}
        if wanted:
            out.append({**row, "key": key})
    return out


# -- substitutes -----------------------------------------------------------------------------------------------


def _uncovered(library: archive.Library, rows: list[Any]) -> list[dict[str, Any]]:
    """Library titles (a show by season, an anime by AniList entry) with episodes no living torrent is known for."""
    import json

    from bankai.processor.pipeline import german_audio_named

    claimed: dict[str, set[str]] = {}
    for row in rows:
        title_id = library.title_of(row)
        # A substitute without German is a stopgap: one with it is looked for again.
        stopgap = row["source"] == "substitute" and row["kind"] in ("movie", "show") and not german_audio_named(row["release"] or "")
        if title_id and row["seeds_state"] != "dead" and not stopgap:
            claimed.setdefault(title_id, set()).update(library.effective(title_id, json.loads(row["covers"])))
    out = []
    for ident, title in library.titles.items():
        bare = library.held.get(ident, set()) - claimed.get(ident, set())
        parts: dict[str, set[str]] = {}
        for code in bare:
            part = "" if code == "m" else code.partition(":")[0] if title["kind"] == "anime" else code[:3]
            parts.setdefault(part, set()).add(code)
        out += [{"key": f"{ident}|{part}", "title": title, "part": part, "codes": codes} for part, codes in parts.items()]
    return out


async def _film_or_season(title: dict[str, Any], part: str, codes: set[str]) -> dict[str, Any] | None:
    """The release closest to what the library has of a film or season: its picture, its German audio, its size."""
    from bankai.metadata import tmdb
    from bankai.processor.pipeline import german_audio_named
    from bankai.torrent import swarm
    from bankai.web import direct, mas_owned, mas_releases

    held = (await asyncio.to_thread(mas_owned.library)).get((title["kind"], int(title["tmdb_id"] or 0))) or []
    if part:
        held = [row for row in held if row["season"] == int(part[1:])]
    if not held:
        return None
    german = any(row["german"] for row in held)
    known = tmdb.images("tv" if title["kind"] == "show" else "movie", int(title["tmdb_id"] or 0)).get("titles") or {}
    labels = list(dict.fromkeys(name for name in (title["name"], known.get("de") if german else None, known.get("en")) if name))
    names = {mas_releases._plain(name) for name in labels}
    # What the reviews' passes found already, then the indexers: under each name, with the year and with "German".
    data = await asyncio.to_thread(mas_releases.load)
    rows = [(row, True) for row in data["releases"].values()
            if row["kind"] == title["kind"] and (data["matches"].get(row.get("key") or "") or {}).get("tmdb_id") == title["tmdb_id"]]
    problems = []
    for label in labels[:2]:
        plain = f"{label} {part or title['year'] or ''}".strip()
        for query in (plain, f"{label} {part} German" if part else f"{label} German") if german else (plain,):
            candidates, problem = await direct._found(query, title["kind"])
            rows += [(mas_releases._row(candidate, title["kind"]), False) for candidate in candidates]
            problems += [problem] if problem and not candidates else []
    fits = []
    for row, matched in rows:
        guess = row["guess"]
        if (not matched and mas_releases._plain(guess["title"]) not in names) or (row["seeders"] or 0) < MIN_SEEDS:
            continue
        if title["kind"] == "movie" and (guess.get("season") is not None or (guess.get("year") and title["year"] and abs(int(guess["year"]) - int(title["year"])) > 1)):
            continue
        if part and mas_releases.release_episodes(row) != (int(part[1:]), None):
            continue
        if swarm.private(row) or not swarm.info_hash(row) or _CAM.search(row["title"]):
            continue
        # German audio, always, for a title the library has in German (the user, Dec 25 2026): named so, or found by
        # the review, which reads the descriptions too. "MULTi" alone does not say which languages. A title there in
        # English only may have its like, one with German before it.
        lacks = not (matched or german_audio_named(row["title"]))
        if lacks and german:
            continue
        if lacks and (set(direct.languages(row["title"])) - {"German", "Multi", "Dual audio"} or _FOREIGN.search(row["title"])):
            continue  # a Spanish or Italian one is nobody's stopgap here
        said = mas_owned.compare(title["kind"], {}, row, held)
        closeness = abs((said.get("rate") or 0) - ((said.get("owned") or {}).get("rate") or 0))
        fits.append(((lacks, said["verdict"] == "worse", said["verdict"] != "same", closeness, -row["seeders"]), row))
    if not fits and problems:
        raise RuntimeError(problems[0])
    if not fits:
        return None
    best = min(fits, key=lambda one: one[0])[1]
    return {
        "hash": swarm.info_hash(best), "kind": title["kind"], "title": title["name"], "year": title["year"], "tmdb_id": title["tmdb_id"],
        "covers": [f"{part}*"] if part else ["m"], "release": best["title"], "magnet": best.get("magnet_uri"), "size": best.get("size_bytes"),
        "info_url": best.get("info_url"), "source": "substitute",
    }


# The German dubs' review as last worked out: most of a minute's work, for one entry every quarter of an hour.
_DUBS_KEEP = 6 * 3600.0
_dubs_kept: tuple[float, list[dict[str, Any]]] | None = None


def _dub_releases() -> list[dict[str, Any]]:
    global _dubs_kept
    from bankai.web import anime_german

    if _dubs_kept is None or time.monotonic() - _dubs_kept[0] > _DUBS_KEEP:
        _dubs_kept = (time.monotonic(), [release for title in anime_german.review()["titles"] for release in title["releases"]])
    return _dubs_kept[1]


def _dubs(aid: int, wanted: set[tuple[int, int]]) -> list[dict[str, Any]]:
    """German-dubbed releases of an entry the German dubs' review knows, the fewest that hold the most of these episodes."""
    from bankai.torrent import swarm
    from bankai.web import anime_german

    offers = []
    for release in _dub_releases():
        pairs = {(int(a), int(b)) for name in ("replaces", "adds", "german_already") for a, b in release.get(name) or []}
        if pairs & wanted and release.get("german_by") != "unsure" and (release.get("seeders") or 0) >= 1 and (release.get("swarm") or {}).get("state") != "dead":
            offers.append((release, pairs))
    stored = anime_german.load()["releases"] if offers else {}
    out, left = [], set(wanted)
    while offers and left:
        release, pairs = max(offers, key=lambda one: (len(one[1] & left), one[0].get("seeders") or 0))
        if not pairs & left:
            break
        offers = [one for one in offers if one[0] is not release]
        row = stored.get(release["id"]) or {}
        found = swarm.info_hash(row)
        if not found or swarm.private(row):
            continue
        left -= pairs
        out.append({
            "hash": found, "kind": "anime", "anilist_id": aid, "covers": [f"{a}:{b}" for a, b in sorted(pairs)], "release": row["title"],
            "magnet": row.get("magnet_uri"), "size": row.get("size_bytes"), "info_url": row.get("info_url"), "source": "substitute",
        })
    return out


async def _anime_entry(aid: int, codes: set[str]) -> list[dict[str, Any]]:
    """Releases for an AniList entry's episodes: German-dubbed ones first, German subtitles for the rest."""
    from bankai.config import get_settings
    from bankai.metadata import anilist
    from bankai.web import anime_missing

    media = await anilist.anime(aid)
    if media is None:
        return []
    wanted = {(aid, int(code.partition(":")[2])) for code in codes if code.partition(":")[2].isdigit()}
    dubbed = await asyncio.to_thread(_dubs, aid, wanted)
    wanted -= {(int(a), int(b)) for row in dubbed for a, _, b in (code.partition(":") for code in row["covers"])}
    if not wanted:
        return dubbed
    picked = await anime_missing._find_releases({aid: media}, wanted, {"User-Agent": get_settings().scraper.user_agent})
    rows: dict[str, dict[str, Any]] = {}
    for (entry, number), found in picked.items():
        row = rows.setdefault(found["info_hash"], {
            "hash": found["info_hash"], "kind": "anime", "anilist_id": entry, "covers": [], "release": found["title"], "magnet": found["magnet_uri"],
            "size": found["size_bytes"], "info_url": found.get("detail_url"), "source": "substitute",
        })
        row["covers"].append(f"{entry}:{number}")
    return [*dubbed, *rows.values()]


async def substitutes(limit: int = TITLES_PER_PASS) -> dict[str, int]:
    """Look for a substitute for a few titles with no living torrent, films first; each asked again after a month."""
    import json

    def due() -> tuple[list[dict[str, Any]], int]:
        library = archive.Library()
        with archive._open() as db:
            rows = db.execute("SELECT * FROM entries").fetchall()
            asked = json.loads(archive._meta(db, "substitutes_asked") or "{}")
        order = {"movie": 0, "show": 1, "anime": 2}
        now = time.time()
        todo = [one for one in _uncovered(library, rows) if now - float(asked.get(one["key"]) or 0) >= AGAIN]
        todo.sort(key=lambda one: (order[one["title"]["kind"]], one["key"]))
        # One of each kind in turn: hundreds of films would hold the anime back for days.
        kinds = [[one for one in todo if one["title"]["kind"] == kind] for kind in order]
        mixed = [one for number in range(max(map(len, kinds), default=0)) for rows_ in kinds for one in rows_[number:number + 1]]
        turn = int(now // 60) % 3 if mixed else 0
        return (mixed[turn:] + mixed[:turn])[:limit], len(todo)

    todo, left = await asyncio.to_thread(due)
    found = 0
    for one in todo:
        try:
            if one["title"]["kind"] == "anime":
                rows = await _anime_entry(int(one["part"]), one["codes"])
            else:
                row = await _film_or_season(one["title"], one["part"], one["codes"])
                rows = [row] if row else []
            at = time.time()
        except Exception as exc:
            # Some indexer does not answer (three were down for hours at the first try): this title again in a few
            # days, the next one meanwhile.
            log.info("no substitute found, %s: %s", one["title"]["name"], exc)
            rows, at = [], time.time() - AGAIN + SOONER

        def keep(rows: list[dict[str, Any]] = rows, key: str = one["key"], at: float = at) -> int:
            with archive._open() as db:
                asked = json.loads(archive._meta(db, "substitutes_asked") or "{}")
                archive._set_meta(db, "substitutes_asked", json.dumps({**asked, key: int(at)}))
                return sum(archive._write(db, row) for row in rows)

        found += await asyncio.to_thread(keep)
    return {"looked": len(todo), "found": found, "remaining": max(0, left - len(todo))}


__all__ = ["fetch", "lost", "substitutes"]
