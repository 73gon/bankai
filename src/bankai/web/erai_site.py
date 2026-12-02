"""What erai-raws.info itself says about each release, from its RSS feeds.

Nyaa's description is the only subtitle evidence bankai had, and Erai does not
always write the languages there: 165 review cards were held only because the
description did not say "German". The Erai-raws site lists every release's
subtitle languages, and its feeds -- signed with the member's own token, no
login session -- carry them per item, with the torrent's info hash:

    <erai:infohash>84b20ca2...</erai:infohash>
    <erai:subtitles>[us][br][mx][es][sa][de][it][ru]</erai:subtitles>

That hash is the Nyaa torrent's, so each release is matched exactly. The
site-wide feed is read newest first and then, a few pages a pass, back through
its history; a show's own feed fills in a show on demand. What was read is
kept in ``erai_site.json``: info hash -> name, subtitles, resolution, size,
date and page.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from contextlib import suppress
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import httpx

from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.loop_lock import LoopLock

log = get_logger(__name__)

BASE_URL = "https://www.erai-raws.info"
_NS = {"erai": "https://www.erai-raws.info/rss-page/"}
# Per pass: newest pages until one brings nothing new, then this many older.
_NEWEST_PAGES = 5
# The site-wide feed reaches back about eighteen months, some 100 pages:
# read in a few passes. Older releases come from each show's own feed.
_BACKFILL_PAGES = 20
_PAGE_DELAY_SECONDS = 2.0
# A show's own feed is read again at most this often.
_SHOW_FEED_SECONDS = 12 * 3600
# A search is asked again at most this often.
_SEARCH_SECONDS = 3600
# Whether a show has a page on the site, asked again after a day.
_PAGE_SECONDS = 24 * 3600
GERMAN = "de"

# Erai's subtitle codes are the flags it shows.
LANGUAGES = {
    "us": "English", "br": "Portuguese (Brazil)", "pt": "Portuguese", "mx": "Spanish (Latin America)",
    "es": "Spanish", "sa": "Arabic", "de": "German", "it": "Italian", "ru": "Russian", "fr": "French",
    "jp": "Japanese", "pl": "Polish", "nl": "Dutch", "no": "Norwegian", "fi": "Finnish", "tr": "Turkish",
    "se": "Swedish", "gr": "Greek", "il": "Hebrew", "ro": "Romanian", "id": "Indonesian", "th": "Thai",
    "kr": "Korean", "dk": "Danish", "cn": "Chinese", "tw": "Chinese (Taiwan)", "vn": "Vietnamese",
    "ua": "Ukrainian", "hu": "Hungarian", "cz": "Czech", "hr": "Croatian", "my": "Malay",
    "ph": "Filipino", "in": "Hindi",
}

# What a release is, from Erai's category ("Airing", "Batch][Encoded", ...): the
# listing's filter. A finale is the last airing episode; a batch of encodes is both.
KINDS = ("airing", "encoded", "batch", "special")


def kinds(category: str) -> set[str]:
    """The kinds a release's category names: ``"Batch][Encoded"`` -> ``{"batch", "encoded"}``."""
    parts = {part.strip().casefold() for part in category.strip("[]").split("][") if part.strip()}
    found = set()
    if "encoded" in parts:
        found.add("encoded")
    if "batch" in parts:
        found.add("batch")
    if "movie or special episode" in parts:
        found.add("special")
    # A weekly single: not a batch, not an encode.
    if parts & {"airing", "finale"} and not found & {"encoded", "batch"}:
        found.add("airing")
    return found

_LOADED: tuple[float, dict] | None = None
_LOCK = LoopLock()  # one per event loop (bankai.loop_lock)


def _store() -> Path:
    return bgjobs.jobs_root().parent / "erai_site.json"


def configured() -> bool:
    return bool(get_settings().anime.erai_feed_token.strip())


def _empty() -> dict[str, Any]:
    return {"releases": {}, "backfill_next": 2, "complete": False, "shows": {}, "updated_at": 0.0}


def load() -> dict[str, Any]:
    """The index as last saved; re-read when the file changes (another process wrote it)."""
    global _LOADED
    path = _store()
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return _empty()
    if _LOADED is None or _LOADED[0] != mtime:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return _empty()
        _LOADED = (mtime, {**_empty(), **(data if isinstance(data, dict) else {})})
    return _LOADED[1]


def _save(index: dict[str, Any]) -> None:
    global _LOADED
    path = _store()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)
    _LOADED = None


def lookup(info_hash: str) -> dict[str, Any] | None:
    return load()["releases"].get(str(info_hash or "").casefold())


def german(info_hash: str) -> bool | None:
    """Does Erai-raws list German subtitles for this torrent? None when it has not said."""
    row = lookup(info_hash)
    if row is None:
        return None
    return GERMAN in (row.get("subs") or [])


def episode_stem(name: str) -> str:
    """Show and episode of a release file name, the part every encode shares.

    "[Erai-raws] Show Season 2 - 01 [1080p CR WEBRip HEVC AAC][MultiSub].mkv"
    -> "show season 2 - 01". A v2 is a different file of the episode, so it
    stays part of it.
    """
    value = re.sub(r"^(?:\s*\[[^]]+\])+\s*", "", name).split(" [", 1)[0]
    return " ".join(value.casefold().split())


def german_sibling(info_hash: str) -> tuple[str, dict[str, Any]] | None:
    """Another encode of the same episode and resolution that Erai-raws lists with German.

    Erai-raws does not give every encode the same subtitles: Sono Bisque Doll
    Season 2 episode 01 has German in its AVC encode and not in its HEVC one.
    """
    releases = load()["releases"]
    row = releases.get(str(info_hash or "").casefold())
    if row is None:
        return None
    stem, resolution = episode_stem(row.get("name") or ""), row.get("res")
    if not stem:
        return None
    for other_hash, other in releases.items():
        if (
            other_hash != str(info_hash).casefold()
            and GERMAN in (other.get("subs") or [])
            and other.get("res") == resolution
            and episode_stem(other.get("name") or "") == stem
        ):
            return other_hash, other
    return None


# -- reading feeds -----------------------------------------------------------


def _text(item: ET.Element, tag: str) -> str:
    node = item.find(tag, _NS)
    return (node.text or "").strip() if node is not None else ""


def parse_feed(xml: str) -> list[dict[str, Any]]:
    """The releases in one feed page; pure."""
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return []
    out = []
    for item in root.iter("item"):
        info_hash = _text(item, "erai:infohash").casefold()
        if not re.fullmatch(r"[0-9a-f]{40}", info_hash):
            continue
        description = _text(item, "description")
        page = re.search(r'href="([^"]+)"', description)
        name = re.search(r">([^<]+)</a>", description)
        published = 0.0
        with suppress(TypeError, ValueError):
            published = parsedate_to_datetime(_text(item, "pubDate")).timestamp()
        title = re.sub(r"^\[[^]]*\]\s*", "", _text(item, "title"))
        out.append(
            {
                "hash": info_hash,
                "name": (name[1].strip() if name else "") or title,
                "title": title.split(" [", 1)[0].strip(),
                "subs": re.findall(r"\[(\w+)\]", _text(item, "erai:subtitles")),
                "res": _text(item, "erai:resolution"),
                "size": _text(item, "erai:size"),
                "category": _text(item, "erai:category").strip("[]"),
                "published": published,
                "page": page[1] if page else "",
            }
        )
    return out


def _merge(rows: list[dict[str, Any]], **changes: Any) -> int:
    """Add releases to the saved index, and apply ``changes``; how many were new.

    The web process and the automation worker both write the index, so it
    is re-read and written under the release state's lock, which holds
    across processes -- and only for the merge, never while a feed loads.
    """
    from bankai.web import erai

    with erai._STATE_LOCK:
        global _LOADED
        _LOADED = None
        index = load()
        known = index["releases"]
        new = 0
        changed = False
        for row in rows:
            row = dict(row)
            info_hash = row.pop("hash")
            new += info_hash not in known
            if known.get(info_hash) != row:
                known[info_hash] = row
                changed = True
        for key, value in changes.items():
            if key in {"shows", "searches", "pages"}:
                section = index.setdefault(key, {})
                if any(section.get(name) != item for name, item in value.items()):
                    section.update(value)
                    changed = True
            elif index.get(key) != value:
                index[key] = value
                changed = True
        # The index is 20 MB: written only when something in it changed (a feed page of releases it knew,
        # most pages, wrote it all again).
        if changed:
            _save(index)
    return new


# The site sits behind DDoS-Guard, which turns an address away for a while
# once it has asked too much -- feeds and pages alike, with a 403 that is not
# about the token at all. bankai then leaves the site alone for this long,
# the web process and the worker both: asking on only prolongs it.
_BLOCK_SECONDS = 30 * 60
BLOCKED_MESSAGE = "Erai-raws' bot protection is turning bankai away for now; it is asked again in half an hour"


def _guarded(response: httpx.Response) -> bool:
    """Is this the bot protection answering, rather than the site?"""
    return response.status_code == 403 and "ddos-guard" in response.headers.get("server", "").casefold()


def _not_a_feed(response: httpx.Response) -> bool:
    """A 200 that is a page, not a feed: the bot protection's own.

    Read as a feed, that page was an empty one, and the show was remembered
    as having no releases -- Kaguya-sama's third season, whose feed lists two
    batches.
    """
    return response.status_code == 200 and "<rss" not in response.text[:4096]


def blocked() -> bool:
    return time.time() < float(load().get("blocked_until") or 0)


def _block() -> None:
    log.warning("Erai-raws' bot protection refused bankai; pausing for %d min", _BLOCK_SECONDS // 60)
    _merge([], blocked_until=time.time() + _BLOCK_SECONDS)


async def _page(client: httpx.AsyncClient, path: str, **params: Any) -> list[dict[str, Any]]:
    if blocked():
        raise FeedError(BLOCKED_MESSAGE)
    token = get_settings().anime.erai_feed_token.strip()
    response = await client.get(path, params={"token": token, "type": "torrent", **params})
    if _guarded(response) or _not_a_feed(response):
        _block()
        raise FeedError(BLOCKED_MESSAGE)
    if response.status_code == 404:
        raise FeedMissing(f"Erai-raws has no page {path}")
    if response.status_code >= 400:
        # Not raise_for_status: its message is the URL, token and all, and
        # that ends up in the service log.
        raise FeedError(
            "Erai-raws refused the feed token -- check it in Anime Settings"
            if response.status_code in {401, 403}
            else f"Erai-raws answered {response.status_code} for {path}"
        )
    return parse_feed(response.text)


class FeedError(RuntimeError):
    """A feed that could not be read; the message never carries the token."""


class FeedMissing(FeedError):
    """A 404. Never asked again: WP Defender locks out an address that asks for missing pages."""


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=BASE_URL,
        timeout=httpx.Timeout(60, connect=15),
        follow_redirects=True,
        headers={"User-Agent": get_settings().scraper.user_agent},
    )


async def refresh() -> dict[str, Any]:
    """One pass: the newest releases, then a few pages further back in history."""
    if not configured():
        return {"configured": False}
    try:
        return await _refresh()
    except (FeedError, httpx.HTTPError) as exc:
        message = str(exc) if isinstance(exc, FeedError) else f"Erai-raws could not be reached: {type(exc).__name__}"
        _merge([], last_error=message, updated_at=time.time())
        log.warning("%s", message)
        return {"configured": True, "error": message}


async def _refresh() -> dict[str, Any]:
    async with _LOCK:
        added = 0
        async with _client() as client:
            for number in range(1, _NEWEST_PAGES + 1):
                rows = await _page(client, "/feed/", **({"paged": number} if number > 1 else {}))
                # In a thread: reading and writing the 20 MB index held the event loop a second each time.
                new = await asyncio.to_thread(_merge, rows)
                added += new
                if not rows or not new:
                    break
                await asyncio.sleep(_PAGE_DELAY_SECONDS)
            state = load()
            page, complete = int(state.get("backfill_next") or 2), bool(state.get("complete"))
            for _ in range(0 if complete else _BACKFILL_PAGES):
                await asyncio.sleep(_PAGE_DELAY_SECONDS)
                try:
                    rows = await _page(client, "/feed/", paged=page)
                except FeedMissing:
                    rows = []  # past the last page: the history is read
                if not rows:
                    complete = True
                    break
                added += await asyncio.to_thread(_merge, rows)
                page += 1
        await asyncio.to_thread(
            lambda: _merge([], backfill_next=page, complete=complete, updated_at=time.time(), last_error=None)
        )
    known = len(load()["releases"])
    if added:
        log.info("Erai-raws: %d releases added (%d known)", added, known)
    return {"configured": True, "added": added, "known": known}


def show_slug(name: str) -> str:
    """The site's address for a show: "Meitantei Precure" -> "meitantei-precure"."""
    value = re.sub(r"[^\w\s-]", "", name.casefold().replace("&", " "))
    return re.sub(r"[\s_-]+", "-", value).strip("-")


def show_slugs(name: str) -> list[str]:
    """Addresses a show might be under, likeliest first.

    Erai names some releases "Romaji | English" and keeps the show under the
    romaji half: "Ao no Miburo | Blue Miburo" is at ao-no-miburo. A language
    tag -- "(CA)" -- is not part of the address either.
    """
    cleaned = re.sub(r"\s*\((?:[A-Z]{2})\)\s*$", "", name.strip())
    parts = [cleaned, *(part.strip() for part in cleaned.split("|"))] if "|" in cleaned else [cleaned]
    slugs = [show_slug(part) for part in (parts[1:] + parts[:1] if "|" in cleaned else parts)]
    return [slug for slug in dict.fromkeys(slugs) if slug]


async def fill_show(name: str) -> int:
    """Bring one show's releases into the index, by the site's search for its name.

    It used to read the show's own feed under addresses guessed from the
    name, up to three per show. A wrong guess is a 404, and Erai-raws' WP
    Defender locks out an address that asks for missing pages: seireitei was
    locked out again and again. The search feed is an address that always
    exists, whatever the name.
    """
    if not configured() or not name.strip():
        return 0
    return await search(name)


def _search_key(term: str) -> str:
    return " ".join(term.casefold().split())


async def search(term: str) -> int:
    """The site's search, as a feed, into the index: every season of a show.

    The site-wide feed reaches back about eighteen months, so a show's older
    seasons were missing from the tab. The search feed has them all -- "oshi
    no ko" brings its three seasons -- at every resolution.
    """
    key = _search_key(term)
    if not configured() or len(key) < 3:
        return 0
    if time.time() - float((load().get("searches") or {}).get(key) or 0) < _SEARCH_SECONDS:
        return 0
    try:
        async with _client() as client:
            rows = await _page(client, "/", s=key, feed="rss2")
    except (FeedError, httpx.HTTPError) as exc:
        # Not remembered: asked again next time, not an hour from now.
        log.debug("Erai-raws search for %r failed: %s", key, type(exc).__name__)
        return 0
    return await asyncio.to_thread(lambda: _merge(rows, searches={key: time.time()}))


async def empty_show(name: str) -> str | None:
    """The show's page, when it is known that Erai-raws has one but lists no release there.

    Only from what an earlier check found: asking the site whether a guessed
    address exists is what got seireitei locked out (a wrong guess is a 404,
    see fill_show), so no request is made here any more.
    """
    if not name.strip():
        return None
    pages = load().get("pages") or {}
    for slug in show_slugs(name):
        if (pages.get(slug) or {}).get("exists"):
            return f"{BASE_URL}/anime-list/{slug}/"
    return None


def summary() -> dict[str, Any]:
    index = load()
    releases = index["releases"]
    return {
        "configured": configured(),
        "known": len(releases),
        "newest": max((float(r.get("published") or 0) for r in releases.values()), default=None),
        "complete": bool(index.get("complete")),
        "updated_at": index.get("updated_at") or None,
        "error": index.get("last_error"),
    }


# -- Show names, for the search's suggestions ---------------------------------------

_SHOWS: tuple[tuple[int, int], dict[str, Any]] | None = None


def words(text: str) -> str:
    """A name as its words alone: "Kokurasetai: Ultra" and "Kokurasetai - Ultra" match."""
    return " ".join(re.findall(r"[a-z0-9]+", text.casefold()))


def show_name(title: str) -> str:
    """Erai's title of a release without its episodes and marks: "Kaguya 3 - 01 ~ 13 (HEVC)" -> "Kaguya 3"."""
    name = re.sub(r"\s+-\s+(?:\d|S\d|Movie\b|OVA\b|ONA\b|Special\b|SP\b).*$", "", title.strip(), flags=re.I)
    return re.sub(r"\s*\((?:HEVC|V\d|AV1)\)\s*$", "", name, flags=re.I).strip()


def _shows() -> dict[str, Any]:
    """{"shows": {words: {name, releases, newest}}, "aliases": [(words, alias, show words)]}, built again
    when the index changed: Erai's show names, and every name the anime-offline-database
    gives an anime whose own title or synonym is one of them (English names lead to Erai's romaji)."""
    global _SHOWS
    try:
        stat = _store().stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
    except OSError:
        return {"shows": {}, "aliases": []}
    if _SHOWS is not None and _SHOWS[0] == stamp:
        return _SHOWS[1]
    shows: dict[str, dict[str, Any]] = {}
    for row in load()["releases"].values():
        name = show_name(str(row.get("title") or ""))
        key = words(name)
        if len(key) < 2:
            continue
        show = shows.setdefault(key, {"name": name, "releases": 0, "newest": 0.0})
        show["releases"] += 1
        show["newest"] = max(show["newest"], float(row.get("published") or 0))
    aliases: list[tuple[str, str, str]] = []
    from bankai.metadata import offline

    for entry in offline.entries().values():
        names = [str(entry.get("title") or ""), *(str(n) for n in entry.get("synonyms") or [])]
        keys = {words(name): name for name in names if name}
        own = next((key for key in keys if key in shows), None)
        if own is None:
            continue
        for key, name in keys.items():
            if key != own and len(key) >= 3 and key not in shows:
                aliases.append((key, name, own))
    built = {"shows": shows, "aliases": aliases}
    _SHOWS = (stamp, built)
    return built


def suggest(query: str, *, limit: int = 10) -> list[dict[str, Any]]:
    """Erai's shows whose names (or another name of theirs) the query starts, has a word starting
    with, or holds -- in that order, the most recent first. Each: {name, releases, newest, via?}."""
    term = words(query)
    if len(term) < 2:
        return []
    built = _shows()
    shows = built["shows"]

    def rank(key: str) -> int | None:
        if key.startswith(term):
            return 0
        if f" {term}" in f" {key}":
            return 1
        if term in key:
            return 2
        return None

    found: dict[str, tuple[int, str | None]] = {}
    for key in shows:
        where = rank(key)
        if where is not None:
            found[key] = (where, None)
    for key, alias, own in built["aliases"]:
        where = rank(key)
        if where is None:
            continue
        # Its own name matching beats another; of other names, the closer match, then the shortest.
        held = found.get(own)
        if held is None or (held[1] is not None and (where, len(alias)) < (held[0], len(held[1]))) or (held[1] is None and held[0] > where):
            found[own] = (where, alias)
    ordered = sorted(found.items(), key=lambda item: (item[1][0], -shows[item[0]]["newest"], shows[item[0]]["name"]))
    out = []
    for key, (_, via) in ordered[:limit]:
        row = {**shows[key]}
        if via:
            row["via"] = via
        out.append(row)
    return out
