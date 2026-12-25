"""German-dubbed anime found on the anime sources, waiting for a word: Anime -> German dubs.

The Movies & Shows review (``mas_releases``) leaves anime out; this is its anime side. A pass reads
releases with German audio from every anime source there is, matches each to its AniList entry by
name (``anime.anilist_matches``), and keeps for review those that bring the library German it lacks:

- an anime not in the library at all;
- episodes the library has, but without German audio (they would be replaced);
- episodes of an anime the library has that it does not have yet.

Nothing is downloaded until the user says so. Download queues the release as the anime library's
own downloads are queued -- a Replace (``erai.replace_from_magnet``) for episodes on disk without
German, a plain download for an anime not in the library. A release no AniList entry answers for
waits under Unmatched, to be linked by hand or removed.

Where German audio is told from (``german_by``):
- ``listed``: the source names each release's audio languages (nekobt, AnimeZ) and German is one;
- ``name``: the release's name says German audio ("German Dub", "GerDub", "German DL", "Deutsch");
- ``unsure``: German is only a tag in the name ("[GER]") or one of a list of languages ("JAP.ENG.GER"), and no
  description says it is audio: shown, tagged Unsure (``name_evidence``; Erai-raws' "[GER]" is subtitles and left out);
- ``description``: the release's page says so -- a MediaInfo audio track in German, or an
  "Audio: Japanese, German" line. Descriptions are often clearer than names ("[GerSub]" names whose
  description lists a German dub too), so a release whose name mentions German without saying it is
  audio has its description read, a few a pass, and the answer is kept.

Sources, every pass (``discover``): nekobt (its own audio-language filter: the newest pages, then
back through the older ones a few pages a pass until its first; and a search for "German" whose
releases have their descriptions read), AnimeZ (when its login is set up; audio languages listed by
the tracker; the same reading back, one request every 6 s), Prowlarr (its public indexers, German
names alone -- Prowlarr gives no description), nyaa (German names, and descriptions) and AniRena (the same,
searched for German, Ger, GerDub and Deutsch: its search wants every word; its own language filter counts
German subtitles; each release's info hash read once from its magnet link).

Not offered: a release named as a Movies & Shows title its AniList match is not (the series Dark, not
the OVA), an anime film Movies & Shows has with German audio, and names the user said are not the entry
they were matched to ("Not this anime": ``rejected``).

State: ``anime_german.json`` -- releases by id (the info hash, else a hash of name and size), each with
its status (review, queued, discarded); ``cursors``: how far back each source has been read;
``descriptions``: what a release's description said, read once; ``links``: names matched by hand;
``rejected``: name -> AniList entries it is not; ``anirena_hashes``: AniRena torrent id -> info hash.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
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
progress: dict[str, Any] = {}
# Releases the review showed when last built: the sidebar's count (building it reads the library).
_shown: int | None = None
# The Movies & Shows library as the review was last handed it (``review(mas=...)``, from its snapshot): an
# anime film it has in German is no news here, and a release named as one of its titles is not anime.
_MAS: dict[str, Any] = {}

# Pages read back into a source's older releases each pass, past its newest page.
BACK_PAGES = {"nekobt": 4, "animez": 3}
# Searches a pass asks of the sources that have no audio filter (nyaa, Prowlarr).
QUERIES = ("German Dub", "GerDub", "German DL", "German", "Deutsch")
# Descriptions read a pass (one page each): the answer is kept, so each is read once.
DESCRIPTIONS_PER_PASS = 120
DESCRIPTION_SPACING = 1.0
# nyaa's releases with several audio languages: the name says "Multi-Audio", the page which. Half of those
# sampled had a German dub no pass had read (Dec 2026): the newest page of each search every pass, and one
# older one, to nyaa's last (it answers 14 pages).
MULTI_QUERIES = ("Multi Audio", "Multi-Audio", "MULTi", "Ger")
NYAA_PAGES = 14
# Fewer and it cannot download: German anime releases are thinly seeded.
MIN_SEEDERS = 1

SOURCE_LABEL = {"nekobt": "nekobt", "animez": "AnimeZ", "prowlarr": "Prowlarr", "nyaa": "nyaa", "anirena": "AniRena"}
# AniRena's search wants every word, so "German Dub" misses "Ger Dub": its names say German in these.
ANIRENA_QUERIES = ("German", "Ger", "GerDub", "Deutsch")
ANIRENA_PAGES = 3


# ---- telling German audio: the shared rules (``bankai.release_names``) --------------------------------

from bankai.release_names import german_audio_named as named_german
from bankai.release_names import german_in_description, mentions_german

# How sure each way of telling German audio is: a surer one found later replaces a less sure one.
_SURE = {None: 0, "unsure": 1, "name": 2, "description": 2, "listed": 3}
# Words that make a German in a name audio: "Ger Dub", "GerDub", "German DL", "Dual Audio [English + German]".
_AUDIO_WORDS = {"dub", "dubbed", "gerdub", "gerdubbed", "synchro", "audio", "dual", "dl"}
# An audio codec right after "German" is its track: "German AC3", "German DTS-HD".
_CODEC_WORDS = {"ac3", "eac3", "dts", "dd", "ddp", "dd5", "ddp5", "aac", "truehd", "flac", "opus", "mp3", "atmos"}
# Other languages beside German in a list: "JAP.ENG.GER", "Rus.Eng.Fre.Ger", "Japanese+German+Polish" -- audio
# or subtitles, the name does not say.
_LANGUAGE_WORDS = {
    "eng", "en", "english", "jap", "jpn", "ja", "japanese", "rus", "russian", "fre", "fra", "french", "ita", "italian",
    "spa", "spanish", "esp", "pol", "polish", "por", "pt", "portuguese", "kor", "korean", "chi", "chinese", "multi", "ara",
}
_GERMAN_WORDS = {"german", "ger", "deu", "deutsch"}


def name_evidence(title: str) -> str | None:
    """What a release's name says of German audio, as anime groups write names: ``"name"`` when it says so
    plainly ("Ger Dub", "GerDub", "German DL", "Dual Audio ... German", "German AC3", a scene name's bare
    "German"); ``"weak"`` when German is only a tag ("[GER]") or one of a list of languages ("JAP.ENG.GER"),
    which is subtitles as often as audio; None when it does not say German audio at all -- and Erai-raws' own
    "[GER]", their tag for German subtitles ("[Erai-raws] Made in Abyss - 01 ~ 13 [1080p][GER]" was offered
    as a dub, Dec 2026)."""
    if not named_german(title):
        return None
    words = re.findall(r"[a-z0-9]+", title.casefold())
    said = {word for at, word in enumerate(words) if not (word == "dl" and at and words[at - 1] == "web")}
    if said & _AUDIO_WORDS or "multiaudio" in title.casefold().replace(" ", "").replace("-", ""):
        return "name"
    german_at = [at for at, word in enumerate(words) if word in _GERMAN_WORDS]
    if any(at + 1 < len(words) and words[at + 1] in _CODEC_WORDS for at in german_at):
        return "name"
    listed = any(
        (at and words[at - 1] in _LANGUAGE_WORDS) or (at + 1 < len(words) and words[at + 1] in _LANGUAGE_WORDS)
        for at in german_at
    )
    tagged = re.search(r"[\[(]\s*(?:ger|german|deu)\s*[\])]", title, re.I) is not None
    if not listed and not tagged:
        return "name"  # a scene name: "Show S01 German 1080p WEB" is German audio, its subtitles would say Subbed
    if re.match(r"\s*\[erai-raws\]", title, re.I):
        return None
    return "weak"


# ---- the store --------------------------------------------------------------------------------------


def _store_path() -> Path:
    return bgjobs.jobs_root().parent / "anime_german.json"


def _read() -> dict[str, Any]:
    try:
        raw = json.loads(_store_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    for key in ("releases", "cursors", "pending", "descriptions", "links", "rejected", "anirena_hashes"):
        if not isinstance(raw.get(key), dict):
            raw[key] = {}
    if not isinstance(raw.get("discarded_names"), list):
        raw["discarded_names"] = []
    return raw


def plain_name(title: str) -> str:
    """A release's name as its letters and digits: one release however an indexer spells or sizes it.
    Two indexers list one torrent at two sizes (rounded), one without its info hash: removing one left
    the other in the review, and it "came back" (Movies & Shows, Nov 2026)."""
    return " ".join(re.findall(r"[a-z0-9]+", title.casefold()))


def _write(data: dict[str, Any]) -> None:
    path = _store_path()
    write_json(path, data, ensure_ascii=False, separators=(",", ":"))


def load() -> dict[str, Any]:
    with _LOCK:
        return _read()


def _ident(info_hash: str | None, title: str, size: int | None) -> str:
    """One torrent, whichever source lists it: its info hash, else its name and size."""
    return (info_hash or "").casefold() or hashlib.sha1(f"{title.casefold().strip()}|{size or 0}".encode()).hexdigest()


def name_key(title: str) -> str:
    """What a name is linked by: the anime its name reads as, words alone ("[Group] Show - 05 (1080p)" -> "show")."""
    from bankai.web import anime

    readings = anime.release_readings(title)
    name = readings[0][0] if readings else anime.clean_release_title(title)
    return " ".join(re.findall(r"[a-z0-9]+", name.casefold()))


# ---- reading the sources ----------------------------------------------------------------------------


def _row(source: str, **fields: Any) -> dict[str, Any]:
    from bankai.web import direct

    title = str(fields.get("title") or "")
    size = int(fields.get("size_bytes") or 0)
    info_hash = (str(fields.get("info_hash") or "")).casefold() or None
    return {
        "id": _ident(info_hash, title, size),
        "source": source,
        "title": title,
        "size_bytes": size,
        "seeders": int(fields.get("seeders") or 0),
        "leechers": int(fields.get("leechers") or 0),
        "published": fields.get("published"),
        "resolution": direct.resolution(title),
        "info_url": fields.get("info_url") or None,
        "torrent_url": fields.get("torrent_url") or None,
        "magnet_uri": fields.get("magnet_uri") or None,
        "info_hash": info_hash,
        "source_id": str(fields.get("source_id") or "") or None,
        "audio_langs": [str(code).casefold() for code in fields.get("audio_langs") or []],
        "german_by": fields.get("german_by"),
    }


def _listed_german(languages: list[str]) -> bool:
    from bankai.web import track_cleanup

    return any(track_cleanup.language(code) == "ger" for code in languages)


async def _nekobt(data: dict[str, Any], found: dict[str, dict[str, Any]], unsure: list[dict[str, Any]]) -> None:
    """nekobt's releases with German audio (its own filter), newest page and a few back; and its
    "German" search, whose releases' names or descriptions may say so."""
    from bankai.web import nekobt

    cursor = data["cursors"].setdefault("nekobt", {"page": 1, "done": False})
    pages = [0] + ([] if cursor.get("done") else list(range(cursor["page"], cursor["page"] + BACK_PAGES["nekobt"])))
    for page in pages:
        progress.update(step=f"Reading nekobt's German audio, page {page + 1}")
        try:
            answer = await nekobt.search("", page=page, audio=["de"])
        except Exception as exc:
            log.warning("nekobt's German audio could not be read (page %d): %r", page + 1, exc)
            break
        for item in answer["items"]:
            _keep(found, _nekobt_row(item, "listed"))
        if page:
            cursor["page"] = page + 1
            if not answer.get("has_next"):
                cursor["done"] = True
                break
    for query in ("German", "Deutsch"):
        progress.update(step=f"Searching nekobt for {query}")
        try:
            answer = await nekobt.search(query, page=0)
        except Exception as exc:
            log.warning("nekobt search %r failed: %r", query, exc)
            continue
        for item in answer["items"]:
            if _listed_german(item.get("audio_langs") or []):
                _keep(found, _nekobt_row(item, "listed"))
            elif name_evidence(item["title"]) == "name":
                _keep(found, _nekobt_row(item, "name"))
            else:
                unsure.append({**_nekobt_row(item, None), "weak": name_evidence(item["title"]) == "weak"})


def _nekobt_row(item: dict[str, Any], german_by: str | None) -> dict[str, Any]:
    from bankai.web import nekobt

    return _row(
        "nekobt", title=item["title"], size_bytes=item.get("size_bytes"), seeders=item.get("seeders"),
        leechers=item.get("leechers"), published=item.get("published_at"),
        info_url=nekobt.detail_url(str(item["id"])), magnet_uri=item.get("magnet_uri"),
        info_hash=item.get("info_hash"), source_id=item["id"], audio_langs=item.get("audio_langs"), german_by=german_by,
    )


async def _animez(data: dict[str, Any], found: dict[str, dict[str, Any]]) -> None:
    """AnimeZ's releases whose audio, as the tracker lists it, has German: newest and a few back."""
    from bankai.web import avistaz

    if not avistaz.configured("animez"):
        return
    cursor = data["cursors"].setdefault("animez", {"page": 1, "done": False})
    pages = [0] + ([] if cursor.get("done") else list(range(cursor["page"], cursor["page"] + BACK_PAGES["animez"])))
    for page in pages:
        progress.update(step=f"Reading AnimeZ's German audio, page {page + 1}")
        try:
            answer = await avistaz.anime_search("", page=page, audio=["de"])
        except Exception as exc:
            log.warning("AnimeZ's German audio could not be read (page %d): %r", page + 1, exc)
            break
        for item in answer["items"]:
            _keep(found, _row(
                "animez", title=item["title"], size_bytes=item.get("size_bytes"), seeders=item.get("seeders"),
                leechers=item.get("leechers"), published=item.get("published_at"), info_url=item.get("detail_url"),
                torrent_url=item.get("download_url"), info_hash=item.get("info_hash"), source_id=item.get("id"),
                audio_langs=item.get("audio_langs"), german_by="listed",
            ))
        if page:
            cursor["page"] = page + 1
            if not answer.get("has_next"):
                cursor["done"] = True
                break


async def _prowlarr(found: dict[str, dict[str, Any]]) -> None:
    """The public indexers' anime releases whose names say German audio (Prowlarr gives no descriptions)."""
    from bankai.torrent.prowlarr import ProwlarrClient
    from bankai.torrent.worker import _CAT_MOVIES, _CAT_TV

    client = ProwlarrClient()
    try:
        for query in QUERIES:
            progress.update(step=f"Searching the indexers for {query}")
            try:
                candidates = await client.search(query, categories=[*_CAT_TV, *_CAT_MOVIES])
            except Exception as exc:
                log.warning("Prowlarr search %r failed: %r", query, exc)
                continue
            for candidate in candidates:
                evidence = name_evidence(candidate.title)
                if evidence is None:
                    continue
                row = _row(
                    "prowlarr", title=candidate.title, size_bytes=candidate.size_bytes, seeders=candidate.seeders,
                    leechers=candidate.leechers, published=candidate.publish_date, info_url=candidate.info_url,
                    torrent_url=candidate.download_url, magnet_uri=candidate.magnet_uri, info_hash=candidate.info_hash,
                    # No description to read: a name that only lists German stays unsure.
                    german_by="name" if evidence == "name" else "unsure",
                )
                row["indexer"] = candidate.indexer
                _keep(found, row)
    finally:
        await client.aclose()


async def _nyaa(found: dict[str, dict[str, Any]], unsure: list[dict[str, Any]]) -> None:
    """nyaa's German releases: names that say German audio, and names that mention German (their
    descriptions read)."""
    from bankai.web import anime

    for query in QUERIES:
        progress.update(step=f"Searching nyaa for {query}")
        try:
            page = await anime.search(query, category="1_0", page=0)
        except Exception as exc:
            log.warning("nyaa search %r failed: %r", query, exc)
            continue
        for entry in page.items:
            if not mentions_german(entry.title):
                continue
            row = _row(
                "nyaa", title=entry.title, size_bytes=entry.size_bytes, seeders=entry.seeders, leechers=entry.leechers,
                published=entry.published_at, info_url=entry.detail_url, torrent_url=entry.download_url,
                magnet_uri=entry.magnet_uri, info_hash=entry.info_hash,
                german_by="name" if name_evidence(entry.title) == "name" else None,
            )
            row["weak"] = name_evidence(entry.title) == "weak"
            if row["german_by"]:
                _keep(found, row)
            else:
                unsure.append(row)


_MULTI_AUDIO = re.compile(r"multi(?:ple)?[\s._-]*(?:audio|dub)|\bmulti\b(?![\s._-]*(?:sub|ple))", re.I)


async def _nyaa_multi(data: dict[str, Any], found: dict[str, dict[str, Any]]) -> None:
    """nyaa's releases in several audio languages. They wait in ``pending`` until their description is read
    (``_read_descriptions``): an older page is listed once."""
    from bankai.web import anime

    for query in MULTI_QUERIES:
        cursor = data["cursors"].setdefault(f"nyaa {query}", {"page": 1, "done": False})
        for page in [0] + ([] if cursor.get("done") else [int(cursor["page"])]):
            progress.update(step=f"Searching nyaa for {query}, page {page + 1}")
            try:
                answer = await anime.search(query, category="1_0", page=page)
            except Exception as exc:
                log.warning("nyaa search %r failed (page %d): %r", query, page + 1, exc)
                break
            for entry in answer.items:
                evidence = name_evidence(entry.title)
                if not (_MULTI_AUDIO.search(entry.title) or evidence) or entry.seeders < MIN_SEEDERS:
                    continue
                row = _row(
                    "nyaa", title=entry.title, size_bytes=entry.size_bytes, seeders=entry.seeders,
                    leechers=entry.leechers, published=entry.published_at, info_url=entry.detail_url,
                    torrent_url=entry.download_url, magnet_uri=entry.magnet_uri, info_hash=entry.info_hash,
                    german_by="name" if evidence == "name" else None,
                )
                row["weak"] = evidence == "weak"
                if row["german_by"]:
                    _keep(found, row)
                elif row["id"] not in data["descriptions"] and row["id"] not in data["releases"]:
                    data["pending"][row["id"]] = row
                elif (data["descriptions"].get(row["id"]) or {}).get("german"):
                    _keep(found, {**row, "german_by": "description"})  # its seeders brought up to date
            if page:
                cursor["page"] = page + 1
                cursor["done"] = page + 1 >= NYAA_PAGES or not answer.items


async def _swept(found: dict[str, dict[str, Any]]) -> None:
    """Anime among The Pirate Bay's and kickasstorrents' German releases (``web.german_sweep``). Matched by
    name alone a film would be taken for an anime of its name (Obsession, Superman): one named as anime
    releases are, or whose AniList entry is of the year it gives."""
    from bankai.metadata import anilist
    from bankai.web import anime, direct, german_sweep, mas_releases

    table = await anilist.index()

    def pick() -> list[Any]:
        out = []
        for row in german_sweep.german_candidates():
            if not mas_releases._is_anime(row.title):
                year = direct.guess(row.title).get("year")
                match = anime.anilist_match(row.title, table=table, mappings={}) if year and table is not None else None
                if match is None or match.get("year") != year:
                    continue
            out.append(row)
        return out

    for candidate in await asyncio.to_thread(pick):
        row = _row(
            "prowlarr", title=candidate.title, size_bytes=candidate.size_bytes, seeders=candidate.seeders,
            leechers=candidate.leechers, info_url=candidate.info_url, magnet_uri=candidate.magnet_uri,
            info_hash=candidate.info_hash,
            german_by="description" if candidate.german_by == "description"
            else "name" if name_evidence(candidate.title) == "name" else "unsure",
        )
        row["indexer"] = candidate.indexer
        _keep(found, row)


async def _anirena(data: dict[str, Any], found: dict[str, dict[str, Any]], unsure: list[dict[str, Any]]) -> None:
    """AniRena's German releases: names that say German audio, and names that mention German (their
    descriptions read). Each one's info hash is asked once (its magnet link) and kept: one torrent, whichever
    site lists it."""
    from bankai.web import anirena

    hashes: dict[str, str] = data["anirena_hashes"]
    async with anirena._client() as client:
        for query in ANIRENA_QUERIES:
            progress.update(step=f"Searching AniRena for {query}")
            for page in range(ANIRENA_PAGES):
                try:
                    entries, more, _url = await anirena.listing(query, page=page, client=client)
                except Exception as exc:
                    log.warning("AniRena search %r failed: %r", query, exc)
                    break
                for entry in entries:
                    if not mentions_german(entry["title"]) or entry["seeders"] < MIN_SEEDERS:
                        continue
                    if entry["id"] not in hashes:
                        try:
                            _magnet, info_hash = await anirena.magnet(entry["id"], client=client)
                        except Exception as exc:
                            log.info("AniRena magnet of %s not read: %r", entry["title"][:80], exc)
                            continue
                        hashes[entry["id"]] = info_hash
                    info_hash = hashes[entry["id"]]
                    row = _row(
                        "anirena", title=entry["title"], size_bytes=entry["size_bytes"], seeders=entry["seeders"],
                        leechers=entry["leechers"], published=entry["published_at"], info_url=entry["detail_url"],
                        torrent_url=entry["download_url"], info_hash=info_hash, source_id=entry["id"],
                        magnet_uri=f"magnet:?xt=urn:btih:{info_hash}&tr=https%3A%2F%2Ftracker.anirena.com%2Fannounce"
                                   "&tr=udp%3A%2F%2Ftracker-udp.anirena.com%3A80%2Fannounce",
                        german_by="name" if name_evidence(entry["title"]) == "name" else None,
                    )
                    row["weak"] = name_evidence(entry["title"]) == "weak"
                    if row["german_by"]:
                        _keep(found, row)
                    else:
                        unsure.append(row)
                if not more:
                    break


def _keep(found: dict[str, dict[str, Any]], row: dict[str, Any]) -> None:
    """The same torrent from another source: the best seeded listing, the surest German."""
    if row["seeders"] < MIN_SEEDERS:
        return
    old = found.get(row["id"])
    if old is None or row["seeders"] > old["seeders"]:
        if old is not None and _SURE.get(old.get("german_by"), 0) > _SURE.get(row.get("german_by"), 0):
            row["german_by"] = old["german_by"]
        found[row["id"]] = row
    elif _SURE.get(row.get("german_by"), 0) > _SURE.get(old.get("german_by"), 0):
        old["german_by"] = row["german_by"]


async def _description(row: dict[str, Any]) -> str | None:
    """A release's description, as its source gives it; None when it cannot be read."""
    from bankai.web import anime, anirena, nekobt

    try:
        if row["source"] == "anirena" and row.get("source_id"):
            return (await anirena.detail(str(row["source_id"])))["description"]
        if row["source"] == "nekobt" and row.get("source_id"):
            return await nekobt.description(str(row["source_id"]))
        if row["source"] == "nyaa" and row.get("info_url"):
            text, _magnet, _uploader = await anime.detail(row["info_url"])
            return text
    except Exception as exc:
        log.info("description of %s not read: %r", row["title"][:80], exc)
    return None


async def _read_descriptions(data: dict[str, Any], found: dict[str, dict[str, Any]], unsure: list[dict[str, Any]]) -> int:
    """Releases whose names mention German without saying audio: their descriptions say, read once."""
    read = failed = 0
    waiting = sorted(data["pending"].values(), key=lambda row: -int(row.get("seeders") or 0))
    for row in [*unsure, *waiting]:
        if row["seeders"] < MIN_SEEDERS or row["id"] in found:
            continue
        known = data["descriptions"].get(row["id"])
        if known is None:
            if read >= DESCRIPTIONS_PER_PASS:
                continue
            progress.update(step=f"Reading descriptions ({read + 1})")
            if failed >= 5:
                break  # the site does not answer: the rest next pass
            await asyncio.sleep(DESCRIPTION_SPACING)
            text = await _description(row)
            if text is None:
                failed += 1
                if row["id"] in data["pending"]:
                    # Asked a few times, then given up (a page taken down).
                    row["tries"] = int(row.get("tries") or 0) + 1
                    if row["tries"] >= 5:
                        data["pending"].pop(row["id"])
                continue
            failed = 0
            read += 1
            known = {"german": german_in_description(text), "at": time.time()}
            data["descriptions"][row["id"]] = known
        data["pending"].pop(row["id"], None)
        if known.get("german"):
            _keep(found, {**row, "german_by": "description"})
        elif row.get("weak"):
            # The name lists German, the description does not say it is audio: shown, said to be unsure.
            _keep(found, {**row, "german_by": "unsure"})
    return read


# ---- the pass ---------------------------------------------------------------------------------------


async def discover() -> dict[str, int]:
    """One pass: every source's German anime releases, matched to AniList and kept for review."""
    from bankai.web import anime

    with _LOCK:
        data = _read()
    found: dict[str, dict[str, Any]] = {}
    unsure: list[dict[str, Any]] = []
    try:
        await _nekobt(data, found, unsure)
        await _animez(data, found)
        await _prowlarr(found)
        await _nyaa(found, unsure)
        await _nyaa_multi(data, found)
        await _swept(found)
        await _anirena(data, found, unsure)
        described = await _read_descriptions(data, found, unsure)
        progress.update(step="Matching names to AniList")
        rows = list(found.values())
        # Every release still waiting is matched again, not only those found again: a source read back
        # past its older pages lists them no more, and the matcher may know them now (TANK CHAIR, new
        # on AniList; Dr. STONE's fourth season, walked past a special: Nov 2026).
        found_ids = {row["id"] for row in rows}
        rows += [
            {key: row.get(key) for key in ("id", "title", "seeders", "leechers", "size_bytes", "info_url",
                                            "torrent_url", "magnet_uri", "source", "german_by")}
            for row in data["releases"].values()
            if row.get("status") == "review" and not row.get("linked") and row["id"] not in found_ids
        ]
        matches = await anime.anilist_matches([row["title"] for row in rows]) if rows else []
    finally:
        progress.clear()
    now = time.time()
    added = matched = 0
    for row, match in zip(rows, matches):
        linked = data["links"].get(name_key(row["title"]))
        anilist_id = int(linked) if linked else (match or {}).get("anilist_id")
        episode = (match or {}).get("episode") if not linked or (match or {}).get("anilist_id") == anilist_id else None
        if not linked and _rejected(data, row["title"], anilist_id):
            # "Not this anime", said of a release of the same name: new ones of it are not that entry either.
            anilist_id = episode = None
        # A release Prowlarr found whose name is no anime is the Movies & Shows review's.
        if row["source"] == "prowlarr" and anilist_id is None:
            continue
        kept = data["releases"].get(row["id"])
        if kept is not None:
            kept.update({key: row[key] for key in ("seeders", "leechers", "size_bytes", "info_url", "torrent_url", "magnet_uri")})
            if not kept.get("linked"):
                # Matched again: a better reading (the shared matcher's) reaches releases found before it.
                kept.update(anilist_id=anilist_id, episode=episode)
            if _SURE.get(row.get("german_by"), 0) >= _SURE.get(kept.get("german_by"), 0) or kept.get("german_by") == "name":
                # "name" as an earlier pass read it: read again by today's rule (Erai-raws' "[GER]" is no dub).
                kept["german_by"] = row.get("german_by")
            kept["seen_at"] = now
            continue
        if anilist_id is not None:
            matched += 1
        removed = plain_name(row["title"]) in set(data["discarded_names"])
        data["releases"][row["id"]] = {
            **row, "anilist_id": anilist_id, "episode": episode, "status": "discarded" if removed else "review",
            "found_at": now, "seen_at": now,
        }
        added += 1
    await asyncio.to_thread(settle)
    # Packs of several seasons, ranges past an entry's end: their later seasons' facts.
    await fetch_seasons([row for row in data["releases"].values() if row.get("anilist_id") and row.get("status") in {"review", "queued"}])
    with _LOCK:
        fresh = _read()
        fresh["cursors"] = data["cursors"]
        fresh["pending"] = data["pending"]
        fresh["descriptions"].update(data["descriptions"])
        fresh["anirena_hashes"].update(data["anirena_hashes"])
        for ident, row in data["releases"].items():
            old = fresh["releases"].get(ident)
            # A decision made meanwhile (downloaded, removed, linked) is kept.
            fields = ("status", "job_id", "anilist_id", "episode", "linked") if old and old.get("linked") else ("status", "job_id")
            keep = {key: old[key] for key in fields if key in old} if old else {}
            fresh["releases"][ident] = {**row, **keep}
        _write(fresh)
    try:
        await asyncio.to_thread(review)  # the sidebar's count
    except Exception as exc:
        log.info("German dub review not built: %r", exc)
    # The files of the releases waiting, read ahead (web.torrent_files): the Replace check then answers at once.
    from bankai.web import torrent_files

    waiting = [row for row in data["releases"].values() if row.get("status") == "review" and row.get("anilist_id")]
    progress.update(step="Reading the releases' files")
    try:
        files = await torrent_files.prefetch(waiting)
    except Exception as exc:
        log.warning("German review: files not read ahead: %r", exc)
        files = {}
    finally:
        progress.clear()
    return {"found": len(found), "added": added, "matched": matched, "descriptions": described, **files}


# ---- what the library has -----------------------------------------------------------------------------


def library_german(anilist_ids: list[int]) -> dict[int, dict[int, dict[str, Any]]]:
    """Each entry's episodes in the library: their files and whether they have German audio
    (None while their tracks are not read yet), from the held library tree."""
    from bankai.web import anime, anime_files, track_cleanup

    found, listed = anime_files.library_episodes(anilist_ids, from_tree=True)
    inventory = track_cleanup.load_inventory()
    out: dict[int, dict[int, dict[str, Any]]] = {}
    for aid, episodes in found.items():
        out[aid] = {}
        for episode, paths in episodes.items():
            languages = anime._episode_languages(paths, listed, inventory)
            out[aid][episode] = {
                "paths": [str(path) for path in paths],
                "german": None if languages is None else "ger" in languages[0],
            }
    return out


# "01-12", "01 ~ 13", "E02-E04" -- not "S2 - 14" (a season, then an episode).
_RANGE = re.compile(r"(?<![\d.sS])0*(\d{1,4})\s*(?:-|~|to)\s*E?0*(\d{1,4})(?![\d.]|p\b)", re.I)
# A name that names a part of a season ("Part 2", "Cour 2"): its batch is that part alone.
_NAMES_PART = re.compile(r"\b(?:part|cour)\s*\d|\b(?:2nd|second|3rd|third)\s+(?:part|cour)\b", re.I)

Pair = tuple[int, int]  # (AniList entry, its episode)


def season_parts(anilist_id: int) -> list[int]:
    """An entry and the later parts of its season that follow it (AniList's "Season 2" and "Season 2
    Part 2"): one season to the library and to a release numbering it on, S02E01-E25 (Re:Zero)."""
    from bankai.metadata import anilist

    table = anilist.cached_index()
    parts, current = [int(anilist_id)], int(anilist_id)
    for _ in range(8):
        after = anilist._next_season(current)
        if after is None or table is None or after not in table.anime or not anilist._is_later_part(table, after):
            break
        parts.append(after)
        current = after
    return parts


# Seasons a pack names: "S01-S04", "Season 1-2", "Seasons 1 ~ 3"; and "S01+S02+S03" (any order, the span).
_SEASON_SPAN = re.compile(r"\bS(?:easons?)?\s*0*(\d{1,2})(?![\dE])\s*(?:-|~|to)\s*S?(?:eason)?\s*0*(\d{1,2})\b(?![\dE])", re.I)
_SEASON_PLUS = re.compile(r"\bS(?:eason)?\s*0*\d{1,2}(?![\dE])(?:\s*[+&]\s*S(?:eason)?\s*0*\d{1,2}(?![\dE]))+", re.I)


def season_span(title: str) -> tuple[int, int] | None:
    """The seasons a pack holds by its name -- "S01+S02+S03+S04" (Overlord), "S01-S02" (The Seven Deadly
    Sins), "Season 1-2" -- as (first, last); None when it names one season or none."""
    found = _SEASON_SPAN.search(title)
    if found and 1 <= int(found.group(1)) < int(found.group(2)) <= 40:
        return int(found.group(1)), int(found.group(2))
    plus = _SEASON_PLUS.search(title)
    if plus:
        numbers = sorted({int(n) for n in re.findall(r"(\d{1,2})(?![\dE])", plus.group(0))})
        if len(numbers) > 1:
            return numbers[0], numbers[-1]
    return None


def release_episode(title: str, episode: int | None) -> int | None:
    """A release's one episode, or None for a pack: a name with a range from that episode ("01-12" read as
    episode 1 by the shared matcher) or naming several seasons is a pack."""
    if episode is None or season_span(title):
        return None
    for match in _RANGE.finditer(re.sub(r"\b(?:19|20)\d\d\b", " ", title)):
        if int(match.group(1)) == int(episode) and int(match.group(2)) > int(episode):
            return None
    return int(episode)


def _next_pack_season(anilist_id: int) -> int | None:
    """The season after this one as release groups count them: AniList's next season, past a short TV
    in-between (six episodes or fewer after a longer season -- The Seven Deadly Sins' "Signs of Holy War",
    four episodes between its first and second seasons)."""
    from bankai.metadata import anilist

    after = anilist._next_season(anilist_id)
    for _ in range(3):
        if after is None:
            return None
        count = anilist.episode_count(after) or 0
        if not (0 < count <= 6 < (anilist.episode_count(anilist_id) or 0)):
            return after
        after = anilist._next_season(after)
    return after


def seasons_of(anilist_id: int, title: str) -> list[list[int]]:
    """The library seasons a release holds, each as its entries (``season_parts``): the entry's own, and the
    ones after it along AniList's sequels when the name names several seasons (Overlord S01-S04: four) or
    its range runs past the entry's end ("Bye Bye, Earth 01-20": two seasons of ten)."""
    from bankai.metadata import anilist

    span = season_span(title)
    wanted = (span[1] - span[0] + 1) if span else 1
    last = max((int(m.group(2)) for m in _RANGE.finditer(re.sub(r"\b(?:19|20)\d\d\b", " ", title))), default=0)
    seasons = [season_parts(anilist_id)]

    def length() -> int:
        return sum(anilist.episode_count(part) or 0 for parts in seasons for part in parts)

    for _ in range(12):
        if len(seasons) >= wanted and (span or not last or last <= length() or last > 2000):
            break
        after = _next_pack_season(seasons[-1][-1])
        if after is None:
            break
        seasons.append(season_parts(after))
    return seasons


async def fetch_seasons(rows: list[dict[str, Any]]) -> None:
    """AniList's facts (episode counts, sequels) for every season the releases may hold, fetched where not
    kept: an anime not in the library has none kept, and its pack's later seasons were not followed."""
    from bankai.metadata import anilist

    asked: set[int] = set()
    for _ in range(12):
        wanted = {part for row in rows for part in entries_of(row)} - asked
        # The entries a walk would go to next: their sequels.
        wanted |= {other for aid in wanted for other, link, _form in anilist.relations(aid) if link == "SEQUEL"} - asked
        if not wanted:
            return
        asked |= wanted
        try:
            await anilist.ensure(sorted(wanted), refresh=False, max_batches=4)
        except Exception as exc:
            log.info("AniList not asked about German releases' seasons: %r", exc)
            return


def entries_of(row: dict[str, Any]) -> list[int]:
    """Every AniList entry a release may hold episodes of: its seasons' entries."""
    if not row.get("anilist_id"):
        return []
    return [part for season in seasons_of(int(row["anilist_id"]), row["title"]) for part in season]


def covered(title: str, anilist_id: int, episode: int | None) -> list[Pair] | None:
    """The episodes a release holds, as (entry, episode): its one episode; else a batch -- of the whole
    season, the entry and its later parts numbered on ("Re:ZERO S02", 25 episodes over two entries),
    unless its name names a part -- or its range of that ("01-12", "01 ~ 13"). None when the entry's
    episode count is not known."""
    from bankai.metadata import anilist

    episode = release_episode(title, episode)
    if episode is not None:
        return [(int(anilist_id), int(episode))]
    seasons = seasons_of(anilist_id, title)
    if len(seasons) == 1 and _NAMES_PART.search(title):
        seasons = [[int(anilist_id)]]
    sequence: list[Pair] = []
    for parts in seasons:
        for part in parts:
            count = anilist.episode_count(part)
            if not count:
                if part == int(anilist_id):
                    return None
                break
            sequence += [(part, number) for number in range(1, count + 1)]
    for match in _RANGE.finditer(re.sub(r"\b(?:19|20)\d\d\b", " ", title)):
        first, last = int(match.group(1)), int(match.group(2))
        if 1 <= first <= last <= len(sequence) + 1 and last - first < 2000:
            return sequence[first - 1 : last]
    return sequence


def is_batch(title: str, episode: int | None) -> bool:
    """More than one episode: a season's pack or a range ("01-12"), not a single episode."""
    return release_episode(title, episode) is None


def assignments(files: list[dict[str, Any]], row: dict[str, Any]) -> list[dict[str, Any]]:
    """Which episode each of a pack's video files is, as the Replace dialog's picks ({file, anilist_id,
    anilist_episode}): "S03E05" by its season and episode over the pack's seasons, a bare number over the
    whole run ("Overlord 01-52"). Files that say neither, or a season the pack does not hold, are left out."""
    from bankai.metadata import anilist
    from bankai.processor.anime import episode_number, season_episode

    aid = int(row["anilist_id"])
    seasons = seasons_of(aid, row["title"])
    first_season = (season_span(row["title"]) or (1, 1))[0]
    runs = [[(part, n) for part in parts for n in range(1, (anilist.episode_count(part) or 0) + 1)] for parts in seasons]
    whole = [pair for run in runs for pair in run]
    picks: list[dict[str, Any]] = []
    taken: set[Pair] = set()
    for file in files:
        path = str(file["path"])
        if Path(path).suffix.casefold() not in {".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm"}:
            continue
        pair: Pair | None = None
        marked = season_episode(Path(path).name)
        if marked is not None and len(runs) > 1:
            index = marked[0] - first_season
            if 0 <= index < len(runs) and 1 <= marked[1] <= len(runs[index]):
                pair = runs[index][marked[1] - 1]
        else:
            number = marked[1] if marked else episode_number(Path(path).name)
            if number is not None and 1 <= number <= len(whole):
                pair = whole[number - 1]
        if pair is not None and pair not in taken:
            taken.add(pair)
            picks.append({"file": path, "anilist_id": pair[0], "anilist_episode": pair[1]})
    return picks


def _plan(row: dict[str, Any], held: dict[int, dict[int, dict[str, Any]]], anilist_id: int) -> dict[str, Any]:
    """What a release would do: the episodes (entry, episode) it would replace -- on disk without
    German --, the ones it would add -- not on disk --, and the ones the library has in German."""
    episodes = covered(row["title"], anilist_id, row.get("episode"))
    if episodes is None:
        # A batch of an entry whose count AniList does not give: everything it may hold.
        have = held.get(anilist_id, {})
        replaces = [(anilist_id, number) for number, facts in sorted(have.items()) if facts["german"] is False]
        return {"episodes": None, "replaces": replaces, "adds": None, "german_already": [], "batch": True, "seasons": None}

    def facts(pair: Pair) -> dict[str, Any] | None:
        return held.get(pair[0], {}).get(pair[1])

    return {
        # Where in the season it runs, as the release numbers it (1-25 over Re:Zero's two entries).
        "episodes": _span(episodes, anilist_id, row["title"]) if episodes else None,
        # A pack of several seasons, as its name numbers them: [first, last].
        "seasons": list(span) if (span := season_span(row["title"])) else None,
        "replaces": [pair for pair in episodes if (found := facts(pair)) and found["german"] is False],
        "adds": [pair for pair in episodes if facts(pair) is None],
        "german_already": [pair for pair in episodes if (found := facts(pair)) and found["german"]],
        "batch": is_batch(row["title"], row.get("episode")),
    }


def _span(episodes: list[Pair], anilist_id: int, title: str = "") -> list[int]:
    """The first and last episode of a run, numbered on through the season's parts from the entry (and
    through the seasons after it, for a pack of several: Overlord 01-52)."""
    from bankai.metadata import anilist

    offsets, total = {}, 0
    for part in (part for parts in seasons_of(anilist_id, title) for part in parts):
        offsets[part] = total
        total += anilist.episode_count(part) or 0
    numbered = [offsets.get(part, 0) + number for part, number in episodes]
    return [min(numbered), max(numbered)]


def _rejected(data: dict[str, Any], title: str, anilist_id: object) -> bool:
    """Whether the user said releases of this name are not this AniList entry."""
    if not anilist_id:
        return False
    return int(anilist_id) in (data["rejected"].get(name_key(title)) or [])


def _compact(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", name.casefold())


def mas_index(library: dict[str, Any] | None) -> dict[str, Any]:
    """The Movies & Shows library (its snapshot's payload) by TMDB id, and its titles by name."""
    films: dict[int, dict[str, Any]] = {}
    names: dict[str, list[dict[str, Any]]] = {}
    for kind, key in (("movie", "movies"), ("show", "shows")):
        for item in (library or {}).get(key) or []:
            entry = {
                "kind": kind, "tmdb_id": item.get("tmdb_id"), "title": item.get("title") or item.get("key"),
                "year": item.get("year"), "german": bool(item.get("german")), "key": item.get("key"),
            }
            if kind == "movie" and item.get("tmdb_id"):
                films[int(item["tmdb_id"])] = entry
            for name in {item.get("title"), re.sub(r"\s*\((19|20)\d\d\)\s*$", "", str(item.get("key") or ""))}:
                if name and _compact(name):
                    names.setdefault(_compact(name), []).append(entry)
    return {"films": films, "names": names}


def mas_film(anilist_id: int, index: dict[str, Any]) -> dict[str, Any] | None:
    """The Movies & Shows film an AniList film is: by the TMDB id the anime lists give it, else by one of
    its names and its year (A Silent Voice, Scarlet: downloaded as films, Dec 2026)."""
    from bankai.metadata import anilist, animelists

    tmdb = animelists.ids(anilist_id).get("tmdb_movie")
    if tmdb and int(tmdb) in index["films"]:
        return index["films"][int(tmdb)]
    if anilist.kind(anilist_id) != "MOVIE":
        return None
    media = anilist.media(anilist_id)
    year = anilist.year(anilist_id)
    for name in (anilist.name(anilist_id), media.get("english"), media.get("romaji")):
        for entry in index["names"].get(_compact(name or ""), []) if name else []:
            if entry["kind"] == "movie" and (not year or not entry["year"] or abs(int(entry["year"]) - int(year)) <= 1):
                return entry
    return None


def mas_title(title: str, anilist_id: int, index: dict[str, Any]) -> dict[str, Any] | None:
    """The Movies & Shows title a release is named as, when that is not the AniList entry it was matched to:
    "Dark S01 GERMAN" is the series Dark (2017) the library has, not the OVA Dark (2000) -- removed by hand
    again and again, each new release of it came back (Dec 2026)."""
    from bankai.metadata import anilist, animelists
    from bankai.web import anime

    found = index["names"].get(_compact(name_key(title)))
    readings = anime.release_readings(title)
    said = readings[0][3] if readings else None
    # A year in the name tells a remake or a namesake apart: "Iron Man (2010) S01" is the anime, not the film of 2008.
    found = [entry for entry in found or [] if not (said and entry["year"] and abs(int(said) - int(entry["year"])) > 1)]
    if not found:
        return None
    ids = animelists.ids(anilist_id)
    mine = {ids.get("tmdb_movie"), ids.get("tmdb_tv")} - {None}
    year = anilist.year(anilist_id)
    for entry in found:
        if entry["tmdb_id"] in mine:
            return None
        # The same work (kept in Movies & Shows) though the lists do not say so: its year agrees.
        if year and entry["year"] and abs(int(entry["year"]) - int(year)) <= 1:
            return None
    return found[0]


def review(mas: dict[str, Any] | None = None) -> dict[str, Any]:
    """What waits: a card per AniList entry -- in the library or not, how much of it has German -- with
    its releases that would bring German; and the releases no entry answered for. ``mas``: the Movies &
    Shows library (kept from the last call when not given): its films in German and its titles are left out."""
    from bankai.metadata import anilist
    from bankai.torrent import swarm
    from bankai.web import erai

    if mas is not None:
        _MAS["index"] = mas_index(mas)
    index = _MAS.get("index") or mas_index(None)
    data = load()
    gone = set(data["discarded_names"])
    waiting = [
        row for row in data["releases"].values()
        if row.get("status") in {"review", "queued"} and not (row["status"] == "review" and plain_name(row["title"]) in gone)
    ]
    aids = sorted({part for row in waiting for part in entries_of(row)})
    try:
        held = library_german(aids)
    except Exception:
        held = {}
    blacklisted = {key for key, policy in erai._load_policies().items() if policy.get("mode") == "blacklisted"}
    cards: dict[int, dict[str, Any]] = {}
    unmatched: list[dict[str, Any]] = []
    # The episodes the queued releases bring, as (entry, episode).
    coming: set[Pair] = set()
    for row in waiting:
        if row["status"] == "queued" and row.get("anilist_id"):
            coming.update(covered(row["title"], int(row["anilist_id"]), row.get("episode")) or [])
    for row in waiting:
        release = {key: row.get(key) for key in (
            "id", "source", "title", "size_bytes", "seeders", "leechers", "published", "resolution", "info_url",
            "status", "found_at", "german_by", "episode", "indexer", "failed",
        )}
        release["source_label"] = SOURCE_LABEL.get(row["source"], row["source"])
        swarm.dress(release, row)
        if release["german_by"] == "name" and (evidence := name_evidence(row["title"])) != "name":
            # Kept by an earlier, looser reading of names: a German tag alone is unsure, Erai-raws' is subtitles.
            if evidence is None:
                continue
            release["german_by"] = "unsure"
        aid = row.get("anilist_id")
        if not aid:
            unmatched.append(release)
            continue
        aid = int(aid)
        if _rejected(data, row["title"], aid):
            if row["source"] != "prowlarr":
                unmatched.append(release)
            continue
        if mas_title(row["title"], aid, index) is not None:
            continue  # a Movies & Shows title, its German releases that review's
        film = mas_film(aid, index)
        if film is not None and film["german"]:
            continue  # the film is in Movies & Shows with German audio
        have = held.get(aid, {})
        count = anilist.episode_count(aid)
        plan = _plan(row, held, aid)
        if row.get("status") == "review" and coming:
            # Episodes a release queued already brings are no reason to take this one too: once one
            # Frieren batch is downloading, the other Frieren releases bring nothing it does not.
            plan["replaces"] = [pair for pair in plan["replaces"] if pair not in coming]
            if plan["adds"] is not None:
                plan["adds"] = [pair for pair in plan["adds"] if pair not in coming]
        # Nothing it brings: every episode it holds is in the library in German already (or on its
        # way). A queued one too, once done: its episodes are the library's in German now.
        if not plan["replaces"] and plan["adds"] == []:
            continue
        release.update(plan)
        card = cards.get(aid)
        if card is None:
            german = sum(1 for facts in have.values() if facts["german"])
            card = cards[aid] = {
                "anilist_id": aid,
                "name": anilist.name(aid),
                "romaji": anilist.media(aid).get("romaji"),
                "cover": anilist.cover(aid),
                "format": anilist.kind(aid),
                "year": anilist.year(aid),
                "episodes": count,
                "owned": len(have),
                "owned_german": german,
                "owned_unread": sum(1 for facts in have.values() if facts["german"] is None),
                "state": "missing" if not have else "german" if german == len(have) else "no_german",
                # Shown all the same, tagged: a German dub may be the reason to want it after all. Its
                # downloads stay refused while it is blacklisted (anime-download).
                "blacklisted": f"anilist:{aid}" in blacklisted,
                "releases": [],
            }
        card["releases"].append(release)
    for card in cards.values():
        card["releases"].sort(key=lambda release: (release["status"] != "review", -(release.get("seeders") or 0), release["title"]))
        card["found_at"] = max(release.get("found_at") or 0 for release in card["releases"])
    unmatched.sort(key=lambda release: -(release.get("found_at") or 0))
    global _shown
    # Dead ones stay behind the page's own switch: not waiting for a word.
    _shown = sum(
        1 for release in [*unmatched, *(release for card in cards.values() for release in card["releases"])]
        if release["status"] == "review" and release["swarm"]["state"] != "dead"
    )
    return {"titles": sorted(cards.values(), key=lambda card: -card["found_at"]), "unmatched": unmatched}


def review_count() -> int:
    """Releases waiting, as the review showed them when last built (after each pass, and each look at
    the page); before that, every release waiting."""
    if _shown is not None:
        return _shown
    return sum(1 for row in load()["releases"].values() if row.get("status") == "review")


# ---- what the user decides ------------------------------------------------------------------------------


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
    """Removed from the review: never offered again, by any source or under any size (its name is kept)."""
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


def reject(ids: list[str]) -> int:
    """These releases are not the AniList entry they were matched to, nor are others of their name: an
    indexer's release then leaves the review (it is no anime), another source's waits under Unmatched."""
    with _LOCK:
        data = _read()
        pairs: set[tuple[str, int]] = set()
        for ident in ids:
            row = data["releases"].get(ident)
            if row is None or not row.get("anilist_id"):
                continue
            pairs.add((name_key(row["title"]), int(row["anilist_id"])))
        for key, aid in pairs:
            known = data["rejected"].setdefault(key, [])
            if aid not in known:
                known.append(aid)
            if data["links"].get(key) == aid:
                del data["links"][key]
        done = 0
        for row in data["releases"].values():
            if row.get("status") != "review" or not row.get("anilist_id"):
                continue
            if (name_key(row["title"]), int(row["anilist_id"])) in pairs:
                row.update(anilist_id=None, episode=None, linked=False)
                if row.get("source") == "prowlarr":
                    row["status"] = "discarded"
                done += 1
        _write(data)
    return done


def link(ids: list[str], anilist_id: int) -> int:
    """These releases are this AniList entry: their names are matched to it from now on."""
    with _LOCK:
        data = _read()
        done = 0
        for ident in ids:
            row = data["releases"].get(ident)
            if row is None:
                continue
            data["links"][name_key(row["title"])] = int(anilist_id)
            said = data["rejected"].get(name_key(row["title"])) or []
            if int(anilist_id) in said:
                said.remove(int(anilist_id))
            if row.get("anilist_id") != int(anilist_id):
                row["episode"] = None
            row.update(anilist_id=int(anilist_id), linked=True)
            done += 1
        # Other releases of the same name follow.
        keys = {name_key(data["releases"][ident]["title"]) for ident in ids if ident in data["releases"]}
        for row in data["releases"].values():
            if row.get("status") == "review" and not row.get("linked") and name_key(row["title"]) in keys:
                row.update(anilist_id=int(anilist_id), episode=None)
        _write(data)
    return done


def release(ident: str) -> dict[str, Any] | None:
    return load()["releases"].get(ident)


def _jobs_by_hash() -> dict[str, Any]:
    """Every anime download job, archived ones too, by the info hash it downloaded: the newest one each."""
    from bankai.cli import bgjobs

    found: dict[str, Any] = {}
    for root in (bgjobs.jobs_root(), bgjobs.jobs_root().parent / "jobs_archive"):
        try:
            names = [entry.name for entry in os.scandir(root) if entry.is_dir()]
        except OSError:
            continue
        for name in names:
            job = bgjobs._read_job(root / name)
            if job is None or not job.args or job.args[0] != "anime-download":
                continue
            value = bgjobs.argument_value(job.args, "--info-hash")
            if not value:
                continue
            kept = found.get(value.casefold())
            if kept is None or (job.started_at or 0) > (kept.started_at or 0):
                found[value.casefold()] = job
    return found


def _outcome(row: dict[str, Any], jobs_by_hash: dict[str, Any] | None = None,
             erai_releases: dict[str, Any] | None = None) -> tuple[str, str | None] | None:
    """How a queued release's download ended: ("done", None), ("failed", why), or None while it runs (or nothing
    says yet). Its job, by the id kept when it was queued -- archived jobs too --, else the Replace download the
    release reconciler drives for its torrent (``erai`` state, by info hash)."""
    from bankai.cli import bgjobs
    from bankai.web import erai

    job = None
    if row.get("job_id"):
        job = bgjobs.get_job(str(row["job_id"])) or bgjobs._read_job(bgjobs.jobs_root().parent / "jobs_archive" / str(row["job_id"]))
    if job is None:
        # The id kept is the queue entry's; the job that ran has its own: found by the torrent it downloaded.
        job = (jobs_by_hash or {}).get(str(row.get("info_hash") or row["id"]).casefold())
    if job is not None:
        if job.status == "done":
            return "done", None
        if job.status in {"failed", "cancelled"}:
            return "failed", bgjobs.failure_reason(job) or job.status
        return None
    # Read once per settle by the caller: the reconciler's state is 20 MB, 0.8 s a read.
    releases = erai_releases if erai_releases is not None else erai.state_for_reading()["releases"]
    release = releases.get(str(row.get("info_hash") or row["id"]).casefold())
    status = (release or {}).get("status")
    # Filed, or its episodes were in the library already / taken by another release since.
    if status in {"done", "existing", "duplicate", "replaced"}:
        return "done", None
    if status in {"failed", "removed"}:
        return "failed", str(release.get("error") or release.get("reason") or f"the download {status}")
    return None


def settle(*, deep: bool = True) -> int:
    """Queued releases whose download has ended leave the review (done) or come back to it with why (failed);
    before, a release stayed "queued" on the page after its episodes were in the library. Returns how many
    changed."""
    with _LOCK:
        data = _read()
        queued = [row for row in data["releases"].values() if row.get("status") == "queued"]
    ended = {}
    # ``deep``: every job read for its torrent (seconds; the pass) -- a page load asks the quick ways only.
    jobs = _jobs_by_hash() if queued and deep else {}
    if not queued:
        return 0
    from bankai.web import erai

    erai_releases = erai.state_for_reading()["releases"]
    for row in queued:
        try:
            outcome = _outcome(row, jobs, erai_releases)
        except Exception as exc:
            log.info("German release %s not settled: %r", row["id"], exc)
            continue
        if outcome is not None:
            ended[row["id"]] = outcome
    if not ended:
        return 0
    with _LOCK:
        data = _read()
        for ident, (status, why) in ended.items():
            row = data["releases"].get(ident)
            if row is None or row.get("status") != "queued":
                continue
            if status == "done":
                row.update(status="done", done_at=time.time())
            else:
                row.update(status="review", failed=why, failed_at=time.time())
        _write(data)
    return len(ended)


def mark_queued(ident: str, job_id: str | None) -> None:
    _set([ident], status="queued", job_id=job_id, failed=None)
