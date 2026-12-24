"""German-dubbed films and shows found on the indexers, waiting for a word: Movies & Shows' review.

The anime side has its automation and its review; Movies & Shows had only searching by hand and the
dub pipeline (a stream's German track synced onto an English release, often needing its delay set by
hand). This pass asks Prowlarr for releases that carry German audio themselves ("German DL",
"German AC3" -- `pipeline.german_audio_named`, never "German Subbed"), matches each to TMDB by the
title and year its name gives, and keeps it for review. Nothing is downloaded until the user says so
(Download: a direct download into the library's German folder). A release no TMDB title answers for
waits under Unmatched, to be linked by hand, downloaded or removed. What the library has already is offered
all the same, marked with what is there and how the release compares (``mas_owned``): a better copy is taken in
its place by Replace. One card per title, its releases best first; a title being downloaded says so, and another
release of it can be taken instead.

State: `mas_releases.json` -- releases by id (the info hash, else a hash of name and size), each with its
status (review, queued, discarded), and `matches`: the TMDB title each guessed name was matched to
(or none), so a name is looked up once.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import threading
import time
from pathlib import Path
from typing import Any

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.logging import get_logger

log = get_logger(__name__)

_LOCK = threading.Lock()
# Searches a pass asks Prowlarr, per kind: the indexers return their newest matches first.
# "GER": in a list of languages ("MULTi.LAT.FRE.GER.ITA"), which a search for German does not find.
QUERIES = ("German DL", "German", "GER")
# A release found once and not seen for this long, still waiting, is dropped (gone from the indexers).
_FORGET_SECONDS = 30 * 86400
# Fewer and it cannot download: German releases on public indexers are thinly seeded.
MIN_SEEDERS = 1
# AvistaZ's and CinemaZ's newest uploads read per site, kind and pass, 50 a page (one request every 6 s there).
AVISTAZ_PAGES = 3
# Below 1080p is not offered, nor a name that says no resolution (DVDRip, XviD: SD almost always).
MIN_HEIGHT = 1080


def sharp(title: str) -> bool:
    from bankai.web import direct

    found = direct.resolution(title) or ""
    return found[:-1].isdigit() and int(found[:-1]) >= MIN_HEIGHT
progress: dict[str, Any] = {}


def _store_path() -> Path:
    return bgjobs.jobs_root().parent / "mas_releases.json"


def _read() -> dict[str, Any]:
    try:
        raw = json.loads(_store_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    raw.setdefault("releases", {})
    raw.setdefault("matches", {})
    if not isinstance(raw.get("discarded_names"), list):
        # Names removed: one release however an indexer lists it (``plain_name``).
        raw["discarded_names"] = sorted({plain_name(row.get("title") or "") for row in raw["releases"].values()
                                         if row.get("status") == "discarded"})
    raw["releases"] = _fold(raw["releases"])
    return raw


def _write(data: dict[str, Any]) -> None:
    path = _store_path()
    write_json(path, data, ensure_ascii=False, separators=(",", ":"))


def load() -> dict[str, Any]:
    with _LOCK:
        return _read()


def _same(title: str, size: int | None = None) -> str:
    """One torrent, whichever indexer lists it and however: its name (``plain_name``). Not its size: 1337x gives
    another size on every search (Cold Hell at 1,660,004,859 bytes, then 1,658,931,118, ...), and each pass
    added the release again -- 22 times for Cold Hell, 17 for Antibodies (Dec 2026)."""
    return hashlib.sha1(plain_name(title).encode()).hexdigest()


def _ident(candidate: Any) -> str:
    # Not the link: LimeTorrents' carries a new token every search, and each pass added the
    # release again (one film 24 times, Nov 2026).
    return (candidate.info_hash or "").casefold() or _same(candidate.title, candidate.size_bytes)


# Which of two copies of one release decides what it is: a decision over waiting.
_STATUS_WEIGHT = {"queued": 3, "discarded": 2, "review": 1}


def _fold(releases: dict[str, Any]) -> dict[str, Any]:
    """One row per torrent: rows of one name (the same release from several indexers, or found again
    under a new link or size) made one, under its info hash when one of them has it."""
    groups: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for ident, row in releases.items():
        groups.setdefault(_same(row.get("title") or "", row.get("size_bytes")), []).append((ident, row))
    if len(groups) == len(releases):
        return releases
    folded: dict[str, Any] = {}
    for rows in groups.values():
        if len(rows) == 1:
            folded[rows[0][0]] = rows[0][1]
            continue
        keep = max(rows, key=lambda pair: (_STATUS_WEIGHT.get(pair[1].get("status") or "", 0), bool(pair[1].get("info_hash")),
                                           pair[1].get("seeders") or 0))
        row = dict(keep[1])
        row["seeders"] = max(other.get("seeders") or 0 for _, other in rows)
        row["found_at"] = min(other.get("found_at") or row.get("found_at") or 0 for _, other in rows)
        row["seen_at"] = max(other.get("seen_at") or 0 for _, other in rows)
        ident = next((other["info_hash"] for _, other in rows if other.get("info_hash")), None) or _same(row["title"], row.get("size_bytes"))
        row["id"] = ident
        folded[ident] = row
    return folded


def plain_name(title: str) -> str:
    """A release's name as its letters and digits. Two indexers list one torrent at two sizes (rounded),
    one without its info hash -- Piaffe at 1,012,924,416 bytes on The Pirate Bay and 1,012,950,630 on
    1337x -- so a removed release came back as the other's copy (Nov 2026): removing goes by this."""
    return " ".join(re.findall(r"[a-z0-9]+", title.casefold()))


def name_key(kind: str, title: str, year: int | None) -> str:
    """What a release is matched by: its kind and the title and year its name gives."""
    words = " ".join(re.findall(r"[a-z0-9]+", title.casefold()))
    return f"{kind}|{words}|{year or ''}"


# Where anime releases come from: a group in brackets, or a streaming site that streams anime.
_ANIME_SOURCES = re.compile(r"^\s*\[[^\]]+\]|\b(?:CR|ADN|Crunchyroll|HIDIVE|Tsundere-Raws)\b", re.I)


def _is_anime(title: str) -> bool:
    """A release the anime side files: from where anime comes, and named as an AniList entry (a special
    too -- "[Fuechslein] Mushoku Tensei - S00E02"). Left to the anime automation."""
    from bankai.metadata import anilist
    from bankai.web import anime

    if _ANIME_SOURCES.search(title) is None:
        return False
    table = anilist.cached_index()
    if table is None:
        return False
    try:
        if anime.anilist_match(title, table=table, mappings={}) is not None:
            return True
        # Several entries for the name (Kaguya-sama's seasons, its film) is anime all the same.
        for name, *_rest in anime.release_readings(title)[:2]:
            found = anilist.resolve_in(table, name)
            if found.anime is not None or found.candidates:
                return True
        return False
    except Exception:
        return False


def _german_in_tail(title: str, guessed: str) -> bool:
    """Whether the German marker is in the release's tags, not its title: "The Good German (2006)"."""
    from bankai.processor.pipeline import german_audio_named

    words = re.findall(r"[a-z0-9]+", title.casefold())
    # With a year, the tags come after it ("The Good German 2006 720p": the title's own word); else
    # after the words of the title the name gives.
    years = [at for at, word in enumerate(words) if re.fullmatch(r"(19|20)\d\d", word) and at > 0]
    own = years[0] + 1 if years else len(re.findall(r"[a-z0-9]+", guessed.casefold()))
    return german_audio_named(" ".join(words[own:]))


def _row(candidate: Any, kind: str) -> dict[str, Any]:
    from bankai.web import direct

    guess = direct.guess(candidate.title)
    return {
        "id": _ident(candidate),
        # Season 0 is a show's specials, a season all the same.
        "kind": "show" if guess.get("season") is not None or kind == "show" else "movie",
        "title": candidate.title,
        "indexer": candidate.indexer,
        "size_bytes": candidate.size_bytes,
        "seeders": candidate.seeders,
        "leechers": candidate.leechers,
        "published": candidate.publish_date,
        "resolution": direct.resolution(candidate.title),
        "info_url": candidate.info_url,
        "download_url": candidate.download_url or None,
        "magnet_uri": candidate.magnet_uri,
        "info_hash": (candidate.info_hash or "").casefold() or None,
        "guess": guess,
    }


_UMLAUTS = str.maketrans({"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss"})


def _plain(text: str) -> str:
    """A name compared without case, punctuation or umlauts: scene names write "Verrueckt" for "Verrückt"."""
    return " ".join(re.findall(r"[a-z0-9]+", text.casefold().translate(_UMLAUTS)))


async def _match(kind: str, title: str, year: int | None) -> dict[str, Any] | None:
    """The TMDB title a release's name is: one of TMDB's results whose name (or another of its names,
    the German one too) is the release's, in the year it gives (one either side); None when none is.

    German releases often write the title with its German subtitle ("Bridget Jones Verrueckt nach
    ihm", "Hellraiser Das Schloss zur Hoelle"), which TMDB's search finds nothing for: the name's
    first words are searched then, a result taken only if one of its names is the whole of it, and
    only in the year the release gives.
    """
    from bankai.metadata import tmdb_titles
    from bankai.web import mas_follow

    if not tmdb_titles.configured() or not title.strip():
        return None
    words = title.split()
    queries = [title] + ([" ".join(words[:n]) for n in range(len(words) - 1, 0, -1)][:3] if year and len(words) > 1 else [])
    whole = _plain(title)
    for at, query in enumerate(queries):
        found = await tmdb_titles.get_title_aliases(query, kind="movie" if kind == "movie" else "series", detailed=3)
        for alias in found[:5]:
            names = [name for name in (alias.name, alias.english_title, alias.german_title, *alias.aliases) if name]
            if not (mas_follow.same_title(title, names) or whole in {_plain(name) for name in names}):
                continue
            if year and alias.year and abs(alias.year - year) > 1:
                continue
            if at and not (year and alias.year):
                continue  # matched on part of the name: only with the year to go by
            return {"tmdb_id": alias.tmdb_id, "name": alias.name, "year": alias.year, "poster_url": alias.poster_url,
                    "german_title": alias.german_title}
    return None


def release_episodes(row: dict[str, Any]) -> tuple[int | None, set[int] | None]:
    """The season a show's release is of, and its episodes (None: the whole season). (None, None): several
    seasons, or its name says none."""
    from bankai.web import direct

    guess = row.get("guess") or {}
    season = guess.get("season")
    numbers = direct.file_episode(row["title"])
    if numbers is not None:
        return numbers[0], set(range(numbers[1], (numbers[2] or numbers[1]) + 1))
    if season is None or _SEVERAL_SEASONS.search(row["title"]):
        return None, None
    return int(season), {int(guess["episode"])} if guess.get("episode") is not None else None


# "S01-S08", "S01-08", "Seasons 1-5", "Staffel 1 bis 3".
_SEVERAL_SEASONS = re.compile(
    r"\bS\d{1,2}[ ._]?-[ ._]?S?\d{1,2}\b|\b(?:seasons?|staffeln?)[ ._]?\d{1,2}[ ._]?(?:-|to|bis)[ ._]?\d{1,2}\b", re.I)


def anime_show(record: dict) -> bool:
    """A show TMDB files as animation from Japan: anime, the anime library's (AniList's) to handle."""
    genres = {int(row["id"]) for row in record.get("genres") or [] if str(row.get("id") or "").isdigit()}
    japanese = record.get("original_language") == "ja" or "JP" in (record.get("origin_country") or [])
    return _ANIMATION in genres and japanese


_ANIMATION = 16  # TMDB's genre id


async def _show_facts(tmdb_id: int) -> dict[str, Any]:
    """Episodes per season, and whether the show is anime; nothing when TMDB did not answer."""
    from bankai.metadata import tmdb_titles

    try:
        record = await tmdb_titles.details("tv", tmdb_id) or {}
    except Exception:
        return {}
    if not record:
        return {}
    seasons = {str(row["season_number"]): int(row.get("episode_count") or 0)
               for row in record.get("seasons") or [] if isinstance(row.get("season_number"), int)}
    return {"seasons": seasons, "anime": anime_show(record)}


def _for_anime(row: dict[str, Any], match: dict[str, Any] | None) -> bool:
    """A show the anime library handles: its German releases are not offered here (films are)."""
    return row.get("kind") == "show" and bool((match or {}).get("anime"))


async def discover() -> dict[str, int]:
    """One pass: the newest German releases of both kinds, matched and kept for review."""
    from bankai.processor.pipeline import german_audio_named
    from bankai.torrent.prowlarr import ProwlarrClient
    from bankai.torrent.worker import _CAT_MOVIES, _CAT_TV

    seen: dict[str, dict[str, Any]] = {}
    prowlarr = ProwlarrClient()
    try:
        for kind, categories in (("movie", _CAT_MOVIES), ("show", _CAT_TV)):
            for query in QUERIES:
                progress.update(step=f"Searching {query} ({'films' if kind == 'movie' else 'shows'})")
                try:
                    candidates = await prowlarr.search(query, categories=categories)
                except Exception as exc:
                    log.warning("German release search %r failed: %r", query, exc)
                    continue
                for candidate in candidates:
                    if candidate.seeders < MIN_SEEDERS or not german_audio_named(candidate.title) or not sharp(candidate.title):
                        continue
                    row = _row(candidate, kind)
                    if not _german_in_tail(candidate.title, row["guess"]["title"]):
                        continue
                    # The same torrent from another indexer: the best seeded listing.
                    if row["id"] not in seen or (row["seeders"] or 0) > (seen[row["id"]]["seeders"] or 0):
                        seen[row["id"]] = row
        # AvistaZ and CinemaZ (not in Prowlarr), when set up: their newest films and shows whose audio, as the
        # tracker lists it, has German -- its names seldom say so.
        from bankai.web import avistaz

        for site, kind in [(site, kind) for site in avistaz.MAS_SITES if avistaz.configured(site) for kind in ("movie", "show")]:
            progress.update(step=f"Reading {avistaz.LABEL[site]}'s newest {'films' if kind == 'movie' else 'shows'}")
            try:
                candidates = await avistaz.mas_search("", kind, pages=AVISTAZ_PAGES, site=site)
            except Exception as exc:
                log.warning("%s's newest %ss could not be read: %r", avistaz.LABEL[site], kind, exc)
                continue
            for candidate in candidates:
                if candidate.seeders < MIN_SEEDERS or "de" not in candidate.audio_langs or not sharp(candidate.title):
                    continue
                row = {**_row(candidate, kind), "german_audio": True}
                if row["id"] not in seen or (row["seeders"] or 0) > (seen[row["id"]]["seeders"] or 0):
                    seen[row["id"]] = row
        # Uploaders followed (web.uploaders): their uploads whose MediaInfo has a German audio
        # track, read by its own pass -- names that say only "English", or nothing (QxR).
        from bankai.web import direct as direct_mod
        from bankai.web import uploaders

        for candidate in await asyncio.to_thread(uploaders.german_candidates):
            if candidate.seeders < MIN_SEEDERS or not sharp(candidate.title):
                continue
            guessed = direct_mod.guess(candidate.title)
            row = {**_row(candidate, "show" if guessed.get("season") is not None else "movie"), "german_audio": True}
            if row["id"] not in seen or (row["seeders"] or 0) > (seen[row["id"]]["seeders"] or 0):
                seen[row["id"]] = row
        # Releases whose description, or list of languages, has German (web.german_sweep), whoever uploaded them.
        from bankai.web import german_sweep

        for candidate in await asyncio.to_thread(german_sweep.german_candidates):
            if candidate.seeders < MIN_SEEDERS or not sharp(candidate.title):
                continue
            guessed = direct_mod.guess(candidate.title)
            if candidate.german_by == "name" and not _german_in_tail(candidate.title, guessed["title"]):
                continue
            kind = candidate.kind or ("show" if guessed.get("season") is not None else "movie")
            row = {**_row(candidate, kind), "german_audio": True}
            if row["id"] not in seen or (row["seeders"] or 0) > (seen[row["id"]]["seeders"] or 0):
                seen[row["id"]] = row
    finally:
        await prowlarr.aclose()
        progress.clear()

    # Anime is the anime automation's; read off the event loop (the title index).
    anime = set(await asyncio.to_thread(lambda: {ident for ident, row in seen.items() if _is_anime(row["title"])}))
    with _LOCK:
        data = _read()
    removed = set(data["discarded_names"])
    now = time.time()
    added = matched = 0
    for ident, row in seen.items():
        if ident in anime:
            continue
        kept = data["releases"].get(ident)
        if kept is not None:
            # Known: its seeders and the like brought up to date, its status left as it is.
            kept.update({key: row[key] for key in ("seeders", "leechers", "size_bytes", "info_url", "download_url", "magnet_uri")})
            kept["seen_at"] = now
            continue
        guess = row["guess"]
        key = name_key(row["kind"], guess["title"], guess.get("year"))
        if key not in data["matches"]:
            try:
                data["matches"][key] = await _match(row["kind"], guess["title"], guess.get("year"))
            except Exception as exc:
                log.info("TMDB match for %s failed: %r", guess["title"], exc)
                continue
        match = data["matches"][key]
        if match is not None and row["kind"] == "show" and ("seasons" not in match or "anime" not in match):
            # Episodes per season: how much of one the library lacks, and how large a pack's episodes are.
            match.update(await _show_facts(int(match["tmdb_id"])))
        matched += match is not None
        status = "discarded" if plain_name(row["title"]) in removed else "review"
        data["releases"][ident] = {**row, "key": key, "status": status, "found_at": now, "seen_at": now}
        added += 1
    # Shows matched before their seasons (or whether they are anime) were kept: asked once.
    for key, match in data["matches"].items():
        if key.startswith("show|") and match is not None and ("seasons" not in match or "anime" not in match):
            match.update(await _show_facts(int(match["tmdb_id"])))
    # Waiting releases the indexers no longer list go, and those a better reading no longer takes for German.
    for ident, row in list(data["releases"].items()):
        # A tracker's own word for German audio (AvistaZ, CinemaZ) stands where the name says nothing.
        named = row.get("german_audio") or german_audio_named(row["title"])
        if row.get("status") == "review" and (now - float(row.get("seen_at") or 0) > _FORGET_SECONDS
                                              or not named or not sharp(row["title"])):
            data["releases"].pop(ident)
    with _LOCK:
        fresh = _read()
        fresh["matches"].update(data["matches"])
        for ident in [ident for ident, row in fresh["releases"].items() if ident not in data["releases"] and row.get("status") == "review"]:
            fresh["releases"].pop(ident)
        for ident, row in data["releases"].items():
            old = fresh["releases"].get(ident)
            # A decision made meanwhile (downloaded, removed, linked) is kept.
            fresh["releases"][ident] = {**row, **({k: old[k] for k in ("status", "key", "job_id") if k in old} if old else {})}
        _write(fresh)
    return {"found": len(seen), "added": added, "matched": matched, "anime": len(anime)}


def _job_state(job_id: str | None) -> str | None:
    """What became of a queued release's job: "waiting", "running", "failed" -- None once done or gone."""
    from bankai.web import jobs as webjobs

    if not job_id:
        return None
    if any(job.id == job_id for job in webjobs.list_pending()):
        return "waiting"
    job = bgjobs.get_job(job_id)
    if job is None or job.status == "done":
        return None
    return "running" if job.status == "running" else "failed"


def review() -> dict[str, Any]:
    """What waits: a card per title (TMDB's), the releases of it under it; and the unmatched releases.

    Each release says how it compares with what the library has (``mas_owned.compare``); a card's ``place`` is
    its best release's: "new", "upgrade" or "owned". ``downloading``: the title's releases in the queue."""
    from bankai.torrent import swarm
    from bankai.web import mas_owned

    data = load()
    held = mas_owned.library()
    cards: dict[str, dict[str, Any]] = {}
    unmatched: list[dict[str, Any]] = []
    queued: dict[str, list[dict[str, Any]]] = {}
    removed = set(data["discarded_names"])
    for ident, row in data["releases"].items():
        match = data["matches"].get(row.get("key") or "")
        if row.get("status") == "queued" and match is not None:
            queued.setdefault(f"{row['kind']}:{match['tmdb_id']}", []).append({"id": ident, **row})
        # Downloaded ones are the queue's now; a removed one's copies stay removed.
        if row.get("status") != "review" or not sharp(row["title"]) or plain_name(row["title"]) in removed:
            continue
        if _for_anime(row, match):
            continue
        release = {key: row.get(key) for key in (
            "id", "title", "indexer", "size_bytes", "seeders", "leechers", "published", "resolution", "info_url",
            "status", "found_at",
        )}
        swarm.dress(release, row)
        release["season"] = (row.get("guess") or {}).get("season")
        release["guess"] = row.get("guess")
        if match is None:
            unmatched.append({**release, "kind": row["kind"]})
            continue
        found = mas_owned.compare(row["kind"], match, row, held.get((row["kind"], int(match["tmdb_id"]))) or [])
        # The files a Replace would take the place of are the server's business.
        release["compare"] = {**{key: value for key, value in found.items() if key != "replaces"}, "replace": bool(found["replaces"])}
        card = cards.setdefault(f"{row['kind']}:{match['tmdb_id']}", {
            "key": f"{row['kind']}:{match['tmdb_id']}", "kind": row["kind"], **match, "releases": [],
        })
        card["releases"].append(release)
    for key, card in cards.items():
        card["downloading"] = [
            {"id": row["id"], "title": row["title"], "state": state,
             "season": release_episodes(row)[0] if row["kind"] == "show" else None, "swarm": swarm.verdict(row)}
            for row in queued.get(key) or [] if (state := _job_state(row.get("job_id")))
        ]
        _passed_over(card, queued.get(key) or [])
        card["releases"].sort(key=mas_owned.order)
        card["found_at"] = max(release.get("found_at") or 0 for release in card["releases"])
        places = {release["compare"]["place"] for release in card["releases"]}
        card["place"] = next(place for place in ("new", "upgrade", "alternative", "owned") if place in places)
        card["owned"] = mas_owned.summary(held.get((card["kind"], int(card["tmdb_id"]))) or [])
    unmatched.sort(key=lambda release: -(release.get("found_at") or 0))
    return {
        "titles": sorted(cards.values(), key=lambda card: -card["found_at"]),
        "unmatched": unmatched,
    }


def _passed_over(card: dict[str, Any], queued: list[dict[str, Any]]) -> None:
    """Marks a card's releases "alternative": they were there to choose from when another of the title (of the same
    season) was taken. One found since is news again; so are all of them when the one taken failed, or nobody seeds it."""
    failing = {row["id"] for row in card["downloading"] if row["state"] == "failed" or row["swarm"]["state"] == "dead"}
    running = {row["id"] for row in card["downloading"]}
    for release in card["releases"]:
        season = release_episodes(release)[0] if card["kind"] == "show" else None
        for taken in queued:
            if taken["id"] in failing or (card["kind"] == "show" and release_episodes(taken)[0] != season):
                continue
            # Taken and there, or on its way: one taken whose film was deleted since is no choice any more.
            if taken["id"] not in running and release["compare"]["owned"] is None:
                continue
            if (release.get("found_at") or 0) <= float(taken.get("queued_at") or taken.get("found_at") or 0):
                release["compare"]["place"] = "alternative"
                break


def upgrades() -> dict[str, dict[str, Any]]:
    """Library titles with a better release waiting: "movie:603" -> {releases, title}, for the library's page."""
    out = {}
    for card in review()["titles"]:
        better = [release for release in card["releases"]
                  if release["compare"]["verdict"] == "better" and release["compare"]["place"] != "alternative" and release["swarm"]["state"] != "dead" and release["seeders"]]
        if better:
            out[card["key"]] = {"releases": len(better), "title": better[0]["title"]}
    return out


def review_count() -> int:
    """Releases waiting that are news: of titles the library lacks, or better than what it has."""
    from bankai.torrent import swarm
    from bankai.web import mas_owned

    data = load()
    held = mas_owned.library()
    removed = set(data["discarded_names"])
    titles = set()
    # When a release of a title was last taken: the ones there to choose from then are no news (``_passed_over``).
    taken: dict[tuple[str, int], float] = {}
    for row in data["releases"].values():
        match = data["matches"].get(row.get("key") or "")
        if row.get("status") == "queued" and match is not None:
            key = (row["kind"], int(match["tmdb_id"]))
            taken[key] = max(taken.get(key, 0.0), float(row.get("queued_at") or row.get("found_at") or 0))
    for ident, row in data["releases"].items():
        if row.get("status") != "review" or not sharp(row["title"]) or plain_name(row["title"]) in removed:
            continue
        match = data["matches"].get(row.get("key") or "")
        if _for_anime(row, match) or swarm.dead(row):
            continue
        if match is None:
            titles.add(ident)
            continue
        key = (row["kind"], int(match["tmdb_id"]))
        if held.get(key) and float(row.get("found_at") or 0) <= taken.get(key, 0.0):
            continue
        if key not in titles and mas_owned.compare(row["kind"], match, row, held.get(key) or [])["place"] != "owned":
            titles.add(key)
    return len(titles)


def _set(ids: list[str], **changes: Any) -> int:
    with _LOCK:
        data = _read()
        done = 0
        for ident in ids:
            if ident in data["releases"]:
                data["releases"][ident].update(changes)
                done += 1
        _write(data)
    return done


def discard(ids: list[str]) -> int:
    """Removed from the review: never offered again (the pass keeps it, as discarded) -- nor its copies
    from other indexers, whatever size they give it (its name is kept)."""
    with _LOCK:
        data = _read()
        names = set(data["discarded_names"])
        done = 0
        for ident in ids:
            row = data["releases"].get(ident)
            if row is None:
                continue
            row["status"] = "discarded"
            names.add(plain_name(row["title"]))
            done += 1
        for row in data["releases"].values():
            if row.get("status") == "review" and plain_name(row["title"]) in names:
                row["status"] = "discarded"
        data["discarded_names"] = sorted(names)
        _write(data)
    return done


def link(ids: list[str], kind: str, match: dict[str, Any]) -> int:
    """These releases are this TMDB title: their name is matched to it from now on."""
    with _LOCK:
        data = _read()
        done = 0
        for ident in ids:
            row = data["releases"].get(ident)
            if row is None:
                continue
            guess = row.get("guess") or {}
            key = name_key(kind, guess.get("title") or row["title"], guess.get("year"))
            row.update(kind=kind, key=key)
            data["matches"][key] = match
            done += 1
        _write(data)
    return done


def release(ident: str) -> dict[str, Any] | None:
    row = load()["releases"].get(ident)
    if row is None:
        return None
    return {**row, "match": load()["matches"].get(row.get("key") or "")}


def mark_queued(ident: str, job_id: str | None) -> None:
    _set([ident], status="queued", job_id=job_id, queued_at=time.time())


def compared(row: dict[str, Any]) -> dict[str, Any]:
    """How one release (``release``) compares with the library, with the files a Replace takes the place of."""
    from bankai.web import mas_owned

    match = row.get("match")
    held = mas_owned.library().get((row["kind"], int(match["tmdb_id"]))) if match else None
    return mas_owned.compare(row["kind"], match or {}, row, held or [])


def downloading(ident: str) -> list[dict[str, Any]]:
    """The other releases of this one's title whose jobs have not ended: [{id, job_id}]. A show's of the same season."""
    data = load()
    row = data["releases"].get(ident) or {}
    match = data["matches"].get(row.get("key") or "")
    if match is None:
        return []
    season = release_episodes(row)[0] if row["kind"] == "show" else None
    out = []
    for other_id, other in data["releases"].items():
        theirs = data["matches"].get(other.get("key") or "") or {}
        if other_id == ident or other.get("status") != "queued" or other["kind"] != row["kind"] or theirs.get("tmdb_id") != match["tmdb_id"]:
            continue
        if row["kind"] == "show" and release_episodes(other)[0] != season:
            continue
        if _job_state(other.get("job_id")):
            out.append({"id": other_id, "job_id": other["job_id"]})
    return out


def put_back(job_ids: list[str]) -> int:
    """The releases these jobs were downloading wait in the review again: their downloads were taken back."""
    wanted = {job_id for job_id in job_ids if job_id}
    if not wanted:
        return 0
    with _LOCK:
        data = _read()
        rows = [row for row in data["releases"].values() if row.get("status") == "queued" and row.get("job_id") in wanted]
        for row in rows:
            row.update(status="review", job_id=None, seen_at=time.time())
        if rows:
            _write(data)
    return len(rows)
