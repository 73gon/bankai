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
- ``description``: the release's page says so -- a MediaInfo audio track in German, or an
  "Audio: Japanese, German" line. Descriptions are often clearer than names ("[GerSub]" names whose
  description lists a German dub too), so a release whose name mentions German without saying it is
  audio has its description read, a few a pass, and the answer is kept.

Sources, every pass (``discover``): nekobt (its own audio-language filter: the newest pages, then
back through the older ones a few pages a pass until its first; and a search for "German" whose
releases have their descriptions read), AnimeZ (when its login is set up; audio languages listed by
the tracker; the same reading back, one request every 6 s), Prowlarr (its public indexers, German
names alone -- Prowlarr gives no description) and nyaa (German names, and descriptions).

State: ``anime_german.json`` -- releases by id (the info hash, else a hash of name and size), each with
its status (review, queued, discarded); ``cursors``: how far back each source has been read;
``descriptions``: what a release's description said, read once; ``links``: names matched by hand.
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

from bankai.cli import bgjobs
from bankai.logging import get_logger

log = get_logger(__name__)

_LOCK = threading.Lock()
progress: dict[str, Any] = {}
# Releases the review showed when last built: the sidebar's count (building it reads the library).
_shown: int | None = None

# Pages read back into a source's older releases each pass, past its newest page.
BACK_PAGES = {"nekobt": 4, "animez": 3}
# Searches a pass asks of the sources that have no audio filter (nyaa, Prowlarr).
QUERIES = ("German Dub", "GerDub", "German DL", "German", "Deutsch")
# Descriptions read a pass (one page each): the answer is kept, so each is read once.
DESCRIPTIONS_PER_PASS = 30
# Fewer and it cannot download: German anime releases are thinly seeded.
MIN_SEEDERS = 1

SOURCE_LABEL = {"nekobt": "nekobt", "animez": "AnimeZ", "prowlarr": "Prowlarr", "nyaa": "nyaa"}


# ---- telling German audio --------------------------------------------------------------------------

_GERDUB = re.compile(r"\bger(?:man)?[\s._-]?dub(?:bed)?\b", re.I)
# A name that mentions German at all: worth reading its description when the name does not say audio.
_MENTIONS_GERMAN = re.compile(r"\b(?:ger(?:man)?|deu(?:tsch)?)\b|gersub|gerdub", re.I)
# Where a description names audio languages, and where that part ends (the subtitles named after it).
_AUDIO_WORD = re.compile(r"\b(?:audio|tonspur(?:en)?|sprachen?|languages|dub(?:bing)?)\b", re.I)
# MediaInfo's own lines ("Language     : German"): their section says what they are (``audio_languages``).
_MEDIAINFO_LINE = re.compile(r"^\s*(?:language|sprache)\s+:", re.I)
# "German subtitles", "German subs", "Deutsch UT": German named as the subtitles, not the audio.
_AS_SUBTITLES = re.compile(r"\W{0,3}(?:sub(?:s|titles?|bed)?|untertitel|ut)\b", re.I)
_SUBTITLE_WORD = re.compile(r"\b(?:sub(?:s|titles?)?|untertitel|ut)\b", re.I)
_GERMAN_WORD = re.compile(r"\b(?:german|deutsch|ger|deu)\b", re.I)
_GERMAN_DUB_WORDS = re.compile(
    r"\b(?:german|deutsch(?:e|er)?)[\s._-]*(?:dub(?:bed)?|synchro(?:nisation|nfassung)?|tonspur|audio|fassung)\b"
    r"|\bdual[\s._-]*audio\b[^\n]{0,40}\b(?:german|deutsch)\b",
    re.I,
)


def named_german(title: str) -> bool:
    """A release whose name says German audio: "German Dub", "GerDub", "German DL", "Deutsch" -- never
    "German Subbed" or "GerSub" alone."""
    from bankai.processor.pipeline import german_audio_named

    return german_audio_named(title) or bool(_GERDUB.search(title))


def german_in_description(text: str) -> bool:
    """Whether a description says the release has German audio: a MediaInfo audio track in German, a
    "German Dub" / "German audio" phrase, or a line naming audio languages with German among them
    before it names the subtitles ("Audio: Japanese, German | Subtitles: English" -- not "Audio:
    Japanese | Subtitles: German")."""
    from bankai.web import uploaders

    if not text:
        return False
    if "German" in uploaders.audio_languages(text):
        return True
    if _GERMAN_DUB_WORDS.search(text):
        return True
    for line in text.splitlines():
        if _MEDIAINFO_LINE.match(line):
            continue
        for found in _AUDIO_WORD.finditer(line):
            rest = line[found.end():]
            stop = _SUBTITLE_WORD.search(rest)
            end = stop.start() if stop else len(rest)
            for german in _GERMAN_WORD.finditer(rest, 0, end):
                # Read on past the cut: "German subtitles" names the subtitles.
                if not _AS_SUBTITLES.match(rest, german.end()):
                    return True
    return False


# ---- the store --------------------------------------------------------------------------------------


def _store_path() -> Path:
    return bgjobs.jobs_root().parent / "anime_german.json"


def _read() -> dict[str, Any]:
    try:
        raw = json.loads(_store_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    for key in ("releases", "cursors", "descriptions", "links"):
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
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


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
        except Exception as exc:  # noqa: BLE001 -- the other sources go on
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
        except Exception as exc:  # noqa: BLE001
            log.warning("nekobt search %r failed: %r", query, exc)
            continue
        for item in answer["items"]:
            if _listed_german(item.get("audio_langs") or []):
                _keep(found, _nekobt_row(item, "listed"))
            elif named_german(item["title"]):
                _keep(found, _nekobt_row(item, "name"))
            else:
                unsure.append(_nekobt_row(item, None))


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
        except Exception as exc:  # noqa: BLE001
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
            except Exception as exc:  # noqa: BLE001
                log.warning("Prowlarr search %r failed: %r", query, exc)
                continue
            for candidate in candidates:
                if not named_german(candidate.title):
                    continue
                row = _row(
                    "prowlarr", title=candidate.title, size_bytes=candidate.size_bytes, seeders=candidate.seeders,
                    leechers=candidate.leechers, published=candidate.publish_date, info_url=candidate.info_url,
                    torrent_url=candidate.download_url, magnet_uri=candidate.magnet_uri, info_hash=candidate.info_hash,
                    german_by="name",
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
        except Exception as exc:  # noqa: BLE001
            log.warning("nyaa search %r failed: %r", query, exc)
            continue
        for entry in page.items:
            if not _MENTIONS_GERMAN.search(entry.title):
                continue
            row = _row(
                "nyaa", title=entry.title, size_bytes=entry.size_bytes, seeders=entry.seeders, leechers=entry.leechers,
                published=entry.published_at, info_url=entry.detail_url, torrent_url=entry.download_url,
                magnet_uri=entry.magnet_uri, info_hash=entry.info_hash, german_by="name" if named_german(entry.title) else None,
            )
            if row["german_by"]:
                _keep(found, row)
            else:
                unsure.append(row)


def _keep(found: dict[str, dict[str, Any]], row: dict[str, Any]) -> None:
    """The same torrent from another source: the best seeded listing, the surest German."""
    if row["seeders"] < MIN_SEEDERS:
        return
    old = found.get(row["id"])
    if old is None or row["seeders"] > old["seeders"]:
        if old is not None and old.get("german_by") == "listed":
            row["german_by"] = "listed"
        found[row["id"]] = row


async def _description(row: dict[str, Any]) -> str | None:
    """A release's description, as its source gives it; None when it cannot be read."""
    from bankai.web import anime, nekobt

    try:
        if row["source"] == "nekobt" and row.get("source_id"):
            return await nekobt.description(str(row["source_id"]))
        if row["source"] == "nyaa" and row.get("info_url"):
            text, _magnet, _uploader = await anime.detail(row["info_url"])
            return text
    except Exception as exc:  # noqa: BLE001 -- read again on a later pass
        log.info("description of %s not read: %r", row["title"][:80], exc)
    return None


async def _read_descriptions(data: dict[str, Any], found: dict[str, dict[str, Any]], unsure: list[dict[str, Any]]) -> int:
    """Releases whose names mention German without saying audio: their descriptions say, read once."""
    read = 0
    for row in unsure:
        if row["seeders"] < MIN_SEEDERS or row["id"] in found:
            continue
        known = data["descriptions"].get(row["id"])
        if known is None:
            if read >= DESCRIPTIONS_PER_PASS:
                continue
            progress.update(step=f"Reading descriptions ({read + 1})")
            text = await _description(row)
            if text is None:
                continue
            read += 1
            known = {"german": german_in_description(text), "at": time.time()}
            data["descriptions"][row["id"]] = known
        if known.get("german"):
            _keep(found, {**row, "german_by": "description"})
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
        described = await _read_descriptions(data, found, unsure)
        progress.update(step="Matching names to AniList")
        rows = list(found.values())
        matches = await anime.anilist_matches([row["title"] for row in rows]) if rows else []
    finally:
        progress.clear()
    now = time.time()
    added = matched = 0
    for row, match in zip(rows, matches):
        linked = data["links"].get(name_key(row["title"]))
        anilist_id = int(linked) if linked else (match or {}).get("anilist_id")
        episode = (match or {}).get("episode") if not linked or (match or {}).get("anilist_id") == anilist_id else None
        if season_pack(row["title"]):
            episode = None
        # A release Prowlarr found whose name is no anime is the Movies & Shows review's.
        if row["source"] == "prowlarr" and anilist_id is None:
            continue
        kept = data["releases"].get(row["id"])
        if kept is not None:
            kept.update({key: row[key] for key in ("seeders", "leechers", "size_bytes", "info_url", "torrent_url", "magnet_uri")})
            if row.get("german_by") == "listed" or not kept.get("german_by"):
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
    with _LOCK:
        fresh = _read()
        fresh["cursors"] = data["cursors"]
        fresh["descriptions"].update(data["descriptions"])
        for ident, row in data["releases"].items():
            old = fresh["releases"].get(ident)
            # A decision made meanwhile (downloaded, removed, linked) is kept.
            keep = {key: old[key] for key in ("status", "job_id", "anilist_id", "episode", "linked") if key in old} if old else {}
            fresh["releases"][ident] = {**row, **keep}
        _write(fresh)
    try:
        await asyncio.to_thread(review)  # the sidebar's count
    except Exception as exc:  # noqa: BLE001 -- counted again on the page's next look
        log.info("German dub review not built: %r", exc)
    return {"found": len(found), "added": added, "matched": matched, "descriptions": described}


# ---- what the library has -----------------------------------------------------------------------------


def library_german(anilist_ids: list[int]) -> dict[int, dict[int, dict[str, Any]]]:
    """Each entry's episodes in the library: their files and whether they have German audio
    (None while their tracks are not read yet). Reads folders: never on the event loop."""
    from bankai.web import anime, anime_files, track_cleanup

    found, listed = anime_files.library_episodes(anilist_ids)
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


_SEASON_ONLY = re.compile(r"\bS(?:eason\s*)?\d{1,2}\b", re.I)
_EPISODE_MARK = re.compile(r"\bS\d{1,2}\s*E\d|\s-\s\d{1,4}(?:v\d)?(?:\s|$|[\[(])|\b(?:ep|episode)\s*\d", re.I)


def season_pack(title: str) -> bool:
    """A name that gives a season and no episode: a batch ("Show - S01 [BD 1080p]"), which the name
    matcher reads as the season's episode 1."""
    return bool(_SEASON_ONLY.search(title)) and not _EPISODE_MARK.search(title)


_RANGE = re.compile(r"(?<![\d.])0*(\d{1,4})\s*(?:-|~|to)\s*0*(\d{1,4})(?![\d.]|p\b)", re.I)


def covered(title: str, episode: int | None, count: int | None) -> list[int] | None:
    """The entry's episodes a release holds: its one episode, a batch's range ("01-12", "01 ~ 13"),
    else every episode the entry has; None when the entry's count is not known."""
    if episode is not None and not season_pack(title):
        return [int(episode)]
    for match in _RANGE.finditer(re.sub(r"\b(?:19|20)\d\d\b", " ", title)):
        first, last = int(match.group(1)), int(match.group(2))
        if 1 <= first <= last and (count is None or last <= count + 1) and last - first < 2000:
            return list(range(first, last + 1))
    return list(range(1, count + 1)) if count else None


def _plan(row: dict[str, Any], have: dict[int, dict[str, Any]], count: int | None) -> dict[str, Any]:
    """What a release would do: the episodes it would replace (on disk without German), the ones it
    would add (not on disk), and the ones the library has in German already."""
    episodes = covered(row["title"], row.get("episode"), count)
    if episodes is None:
        # A batch of an entry whose count AniList does not give: everything it may hold.
        replaces = sorted(number for number, facts in have.items() if facts["german"] is False)
        return {"episodes": None, "replaces": replaces, "adds": None, "german_already": []}
    return {
        "episodes": [episodes[0], episodes[-1]] if episodes else None,
        "replaces": [number for number in episodes if number in have and have[number]["german"] is False],
        "adds": [number for number in episodes if number not in have],
        "german_already": [number for number in episodes if number in have and have[number]["german"]],
    }


def review() -> dict[str, Any]:
    """What waits: a card per AniList entry -- in the library or not, how much of it has German -- with
    its releases that would bring German; and the releases no entry answered for."""
    from bankai.metadata import anilist
    from bankai.web import erai

    data = load()
    gone = set(data["discarded_names"])
    waiting = [
        row for row in data["releases"].values()
        if row.get("status") in {"review", "queued"} and not (row["status"] == "review" and plain_name(row["title"]) in gone)
    ]
    aids = sorted({int(row["anilist_id"]) for row in waiting if row.get("anilist_id")})
    try:
        held = library_german(aids)
    except Exception:  # noqa: BLE001 -- the library not reachable: shown without it
        held = {}
    blacklisted = {key for key, policy in erai._load_policies().items() if policy.get("mode") == "blacklisted"}
    cards: dict[int, dict[str, Any]] = {}
    unmatched: list[dict[str, Any]] = []
    # The episodes each anime's queued releases bring.
    coming: dict[int, set[int]] = {}
    for row in waiting:
        if row["status"] == "queued" and row.get("anilist_id"):
            aid = int(row["anilist_id"])
            coming.setdefault(aid, set()).update(covered(row["title"], row.get("episode"), anilist.episode_count(aid)) or [])
    for row in waiting:
        release = {key: row.get(key) for key in (
            "id", "source", "title", "size_bytes", "seeders", "leechers", "published", "resolution", "info_url",
            "status", "found_at", "german_by", "episode", "indexer",
        )}
        release["source_label"] = SOURCE_LABEL.get(row["source"], row["source"])
        aid = row.get("anilist_id")
        if not aid:
            unmatched.append(release)
            continue
        aid = int(aid)
        if f"anilist:{aid}" in blacklisted:
            continue
        have = held.get(aid, {})
        count = anilist.episode_count(aid)
        plan = _plan(row, have, count)
        if row.get("status") == "review" and coming.get(aid):
            # Episodes a release queued already brings are no reason to take this one too: once one
            # Frieren batch is downloading, the other Frieren releases bring nothing it does not.
            plan["replaces"] = [number for number in plan["replaces"] if number not in coming[aid]]
            if plan["adds"] is not None:
                plan["adds"] = [number for number in plan["adds"] if number not in coming[aid]]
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
                "releases": [],
            }
        card["releases"].append(release)
    for card in cards.values():
        card["releases"].sort(key=lambda release: (release["status"] != "review", -(release.get("seeders") or 0), release["title"]))
        card["found_at"] = max(release.get("found_at") or 0 for release in card["releases"])
    unmatched.sort(key=lambda release: -(release.get("found_at") or 0))
    global _shown
    _shown = sum(1 for card in cards.values() for release in card["releases"] if release["status"] == "review") + len(unmatched)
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


def mark_queued(ident: str, job_id: str | None) -> None:
    _set([ident], status="queued", job_id=job_id)
