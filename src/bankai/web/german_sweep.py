"""German audio nobody names, looked for on The Pirate Bay and kickasstorrents whoever uploaded it.

The German reviews searched the indexers for "German" and "German DL". Most German tracks on the public
sites are in releases named otherwise (Dec 2026): in a list of codes ("MULTi.LAT.FRE.GER.ITA" -- 148 of 151
such releases were in no review), or only in the description ("...REMUX.DV.P7.HDR.MULTi...", whose text says
AUDIO LIST ENG ... GERMAN). A pass here lists releases -- the sites' top lists every time, then a slice of
``searches()``, a rotation over words, years and seasons, since a search answers its first 100 alone -- and

- takes a name that says German as it is (``german_audio_named``),
- reads the description of the others once, those named MULTi or dual first.

What it finds goes to Movies & Shows' review (``mas_releases.discover``) and, the anime of it, to German
dubs (``anime_german.discover``), through ``german_candidates``.

The Pirate Bay's API says "Torrent does not exsist." of a torrent for its first hours, and its cache keeps
that answer a day. Taken for a description it meant "no German": of 100 releases of a followed uploader read
from Nov 17 to Dec 23 2026 not one was found German. So a description is asked for once a torrent is
``DESCRIBE_AFTER`` old, and "does not exist" is asked again later (``tpb_description``).

Store: ``german_sweep.json`` (``items`` by site id; one read and found without German keeps only when).
"""

from __future__ import annotations

import asyncio
import html
import json
import re
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import quote

import httpx

from bankai.atomic import write_json
from bankai.logging import get_logger
from bankai.release_names import audio_languages, german_audio_named, german_in_description

try:
    import fcntl
except ImportError:  # Windows: one process there
    fcntl = None  # type: ignore[assignment]

log = get_logger(__name__)

# The Pirate Bay's categories: HD and UHD films, HD and UHD shows.
CATEGORIES = {207: "movie", 211: "movie", 208: "show", 212: "show"}
DESCRIBE_AFTER = 12 * 3600.0
# "Does not exist" is kept a day by the site's cache; after ``TRIES`` of them the torrent is gone.
ASK_AGAIN = 26 * 3600.0
TRIES = 4
SPACING = 2.0
DESCRIBE_SPACING = 8.0
SEARCHES_PER_PASS = 16
DESCRIPTIONS_PER_PASS = 45
KICKASS_PAGES_PER_PASS = 12
# Not listed again for this long: no longer offered (a search shows only the best seeded).
FORGET_SECONDS = 45 * 86400.0
_LOCK = threading.Lock()

_MULTI = re.compile(r"\bmulti\d*\b|\bmulti[\s._-]*(?:audio|dub)|\bdual\b", re.I)
# Filmed in a cinema: nothing to offer, whatever its languages.
_CAM = re.compile(r"\b(?:cam|camrip|hdcam|ts|hdts|telesync|hdtc|telecine|hq[\s._-]*pre)\b", re.I)


class Busy(RuntimeError):
    """The site asked to wait (429)."""


def _path() -> Path:
    from bankai.cli import bgjobs

    return bgjobs.jobs_root().parent / "german_sweep.json"


def load() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    data.setdefault("items", {})
    data.setdefault("cursor", 0)
    return data


def _save(data: dict[str, Any]) -> None:
    with _LOCK:
        write_json(_path(), data, ensure_ascii=False, separators=(",", ":"))


def searches() -> list[tuple[str, int]]:
    """Every search of the rotation: (words, category). This year's and last year's come first."""
    year = time.gmtime().tm_year
    out: list[tuple[str, int]] = []
    for which in range(year + 1, 1969, -1):
        out += [(f"{word} {which}", category) for word in ("multi", "ger", "german", "dual") for category in (211, 207)]
    for season in range(1, 21):
        out += [(f"{word} S{season:02d}", category) for word in ("multi", "ger", "german", "dual") for category in (208, 212)]
    return out


def wanted(title: str) -> bool:
    from bankai.web import mas_releases

    return mas_releases.sharp(title) and _CAM.search(title) is None


def says_german(description: str) -> tuple[bool, list[str]]:
    """Whether a description gives the release German audio: its MediaInfo's audio tracks where they are
    pasted, else its words ("AUDIO LIST ENG FRENCH GERMAN")."""
    audio = audio_languages(description)
    named = [language for language in audio if language != "English"]
    return ("German" in audio) if named else german_in_description(description), audio


async def tpb_description(client: httpx.AsyncClient, ident: str) -> str | None:
    """A torrent's description on The Pirate Bay; None while the site says it does not exist."""
    answer = await client.get("https://apibay.org/t.php", params={"id": ident})
    if answer.status_code == 429:
        raise Busy("The Pirate Bay asks to wait")
    answer.raise_for_status()
    body = answer.json()
    # A torrent the site does not know (yet) comes as id 0.
    if not isinstance(body, dict) or str(body.get("id", ident)) == "0":
        return None
    return str(body.get("descr") or "")


def _take(items: dict[str, Any], row: dict[str, Any], now: float) -> bool:
    """A torrent as The Pirate Bay lists it, into the store; whether it is a new one."""
    from bankai.web import uploaders

    # Listed with HTML entities: "R&auml;uberh&auml;nde".
    title, key = html.unescape(str(row.get("name") or "")), f"tpb:{row.get('id')}"
    if str(row.get("id")) == "0" or int(row.get("category") or 0) not in CATEGORIES or not wanted(title):
        return False
    known = items.get(key)
    if known is not None and "title" not in known:
        return False  # read: no German
    facts = {
        "seeders": int(row.get("seeders") or 0), "leechers": int(row.get("leechers") or 0), "seen_at": now,
    }
    if known is not None:
        known.update(facts)
        return False
    if facts["seeders"] < 1:
        return False
    items[key] = {
        **facts, "title": title, "kind": CATEGORIES[int(row["category"])], "size_bytes": int(row.get("size") or 0),
        "added": int(row.get("added") or 0), "url": f"https://thepiratebay.org/description.php?id={row['id']}",
        "magnet": uploaders._tpb_magnet(str(row.get("info_hash") or "").casefold(), title),
        "german_by": "name" if german_audio_named(title) else None,
    }
    return True


def unread(items: dict[str, Any], now: float) -> list[str]:
    """The Pirate Bay's torrents whose description is due, MULTi and dual ones first, the best seeded first."""
    due = [
        (key, item) for key, item in items.items()
        if key.startswith("tpb:") and "title" in item and not item.get("german_by")
        and now - float(item.get("added") or 0) > DESCRIBE_AFTER and now >= float(item.get("ask_at") or 0)
    ]
    due.sort(key=lambda pair: (_MULTI.search(pair[1]["title"]) is None, -int(pair[1].get("seeders") or 0)))
    return [key for key, _ in due]


async def _list_tpb(client: httpx.AsyncClient, data: dict[str, Any], count: int, now: float) -> int:
    rotation = searches()
    at = int(data["cursor"]) % len(rotation)
    asked = [(rotation[(at + step) % len(rotation)]) for step in range(min(count, len(rotation)))]
    urls = [(f"https://apibay.org/precompiled/data_top100_{prefix}{category}.json", None)
            for category in CATEGORIES for prefix in ("", "48h_")]
    urls += [("https://apibay.org/q.php", {"q": words, "cat": str(category)}) for words, category in asked]
    new = 0
    for index, (url, params) in enumerate(urls):
        await asyncio.sleep(SPACING)
        try:
            answer = await client.get(url, params=params)
            if answer.status_code == 429:
                raise Busy("The Pirate Bay asks to wait")
            answer.raise_for_status()
            rows = answer.json()
        except (httpx.HTTPError, ValueError) as exc:
            log.info("[german sweep] %s %s not read: %r", url, params or "", exc)
            continue
        new += sum(_take(data["items"], row, now) for row in rows if isinstance(row, dict))
        if params is not None:
            data["cursor"] = (at + index - (len(urls) - len(asked)) + 1) % len(rotation)
    return new


async def _describe_tpb(client: httpx.AsyncClient, data: dict[str, Any], count: int) -> tuple[int, int]:
    items = data["items"]
    read = german = 0
    for turn, key in enumerate(unread(items, time.time())[:count]):
        if turn and turn % 15 == 0:
            await asyncio.to_thread(_save, data)  # a restart loses little of what was read
        await asyncio.sleep(DESCRIBE_SPACING)
        item = items[key]
        try:
            text = await tpb_description(client, key.split(":", 1)[1])
        except (httpx.HTTPError, ValueError) as exc:
            log.info("[german sweep] %s not read: %r", item["title"], exc)
            continue
        if text is None:
            item["tries"] = int(item.get("tries") or 0) + 1
            item["ask_at"] = time.time() + ASK_AGAIN
            if item["tries"] >= TRIES:
                items[key] = {"read_at": int(time.time())}
            continue
        read += 1
        found, audio = says_german(text)
        if found:
            german += 1
            item.update(german_by="description", audio=audio)
        else:
            items[key] = {"read_at": int(time.time())}
    return read, german


async def _kickass(client: httpx.AsyncClient, data: dict[str, Any], budget: int) -> tuple[int, int]:
    """kickasstorrents' newest answers for "multi" with a year or a season, a turn of them a pass."""
    from bankai.web import uploaders

    items = data["items"]
    year = time.gmtime().tm_year
    words = ["multi 2160p", "multi remux", *(f"multi {which}" for which in range(year + 1, 1979, -1)),
             *(f"multi S{season:02d}" for season in range(1, 16)), *(f"german {which}" for which in range(year + 1, 1979, -1))]
    turn = int(data.get("kickass_cursor") or 0) % len(words)
    base = uploaders.SITES["kickass"]
    page = await uploaders._get(client, f"{base}/usearch/{quote(words[turn])}/")
    read = german = 0
    complete = True
    for path, ident, title in uploaders.read_listing(page or ""):
        key = f"kickass:{ident}"
        if key in items or not wanted(title) or not (_MULTI.search(title) or german_audio_named(title)):
            continue
        if read >= budget:
            complete = False  # the same search again next pass, for the rest
            break
        try:
            text = await uploaders._get(client, f"{base}/{path}.html")
        except httpx.HTTPError as exc:
            log.info("[german sweep] %s not read: %r", title, exc)
            continue
        read += 1
        found = uploaders.read_upload(text or "")
        # The page's own audio tracks over the name: QxR's "English + German" has German beside the film, not in it.
        named = german_audio_named(title) and not found["audio"]
        if not (found["german"] or named) or not found["magnet"]:
            items[key] = {"read_at": int(time.time())}
            continue
        german += 1
        now = time.time()
        items[key] = {
            "title": title, "kind": None, "size_bytes": found["size_bytes"], "seeders": found["seeders"],
            "leechers": found["leechers"], "url": f"{base}/{path}.html", "magnet": found["magnet"], "added": 0,
            "audio": found["audio"], "german_by": "description" if found["german"] else "name", "seen_at": now,
        }
    if complete:
        data["kickass_cursor"] = turn + 1
    return read, german


async def run(
    client: httpx.AsyncClient, *, searches_count: int | None = None, descriptions: int | None = None,
    kickass_pages: int | None = None,
) -> dict[str, int]:
    """One pass: releases listed, the due descriptions read. The uploaders' pass runs it. One at a time, in
    whatever process: a pass writes the store it read at its start."""
    lock = _path().with_suffix(".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open("w") as handle:
        try:
            if fcntl is not None:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {"listed": 0, "read": 0, "german": 0, "waiting": 0}
        return await _pass(
            client, SEARCHES_PER_PASS if searches_count is None else searches_count,
            DESCRIPTIONS_PER_PASS if descriptions is None else descriptions,
            KICKASS_PAGES_PER_PASS if kickass_pages is None else kickass_pages,
        )


async def _pass(client: httpx.AsyncClient, searches_count: int, descriptions: int, kickass_pages: int) -> dict[str, int]:
    from bankai.web import uploaders

    data = await asyncio.to_thread(load)
    now = time.time()
    listed = read = german = 0
    if now >= float(data.get("blocked_until") or 0):
        try:
            listed = await _list_tpb(client, data, searches_count, now)
            await asyncio.to_thread(_save, data)
            read, german = await _describe_tpb(client, data, descriptions)
            data.pop("backoff", None)
        except Busy:
            wait = min(24 * 3600.0, float(data["backoff"]) * 2 if data.get("backoff") else uploaders.TPB_BACKOFF)
            data.update(blocked_until=time.time() + wait, backoff=wait)
            log.info("[german sweep] The Pirate Bay asks to wait (429): again in %.0f h", wait / 3600)
    try:
        more, found = await _kickass(client, data, kickass_pages)
        read, german = read + more, german + found
    except httpx.HTTPError as exc:
        log.info("[german sweep] kickasstorrents not read: %r", exc)
    for key, item in list(data["items"].items()):
        if now - float(item.get("seen_at") or item.get("read_at") or now) > FORGET_SECONDS:
            data["items"].pop(key)
    await asyncio.to_thread(_save, data)
    waiting = len(unread(data["items"], time.time()))
    log.info("[german sweep] %d new releases listed, %d descriptions read, %d German, %d to read", listed, read, german, waiting)
    return {"listed": listed, "read": read, "german": german, "waiting": waiting}


def german_candidates() -> list[Any]:
    """Every release with German audio found, as Prowlarr candidates with ``kind`` (None: the name says) and
    ``german_by``."""
    from bankai.torrent.worker import torrent_info_hash
    from bankai.web import uploaders

    out = []
    for key, item in load()["items"].items():
        if not item.get("german_by") or not item.get("magnet"):
            continue
        out.append(SimpleNamespace(
            title=html.unescape(item["title"]), indexer=uploaders.LABEL[key.split(":", 1)[0]], indexer_id=None, download_url=None,
            info_url=item.get("url"), magnet_uri=item["magnet"], info_hash=torrent_info_hash(item["magnet"], None),
            size_bytes=int(item.get("size_bytes") or 0), seeders=int(item.get("seeders") or 0),
            leechers=int(item.get("leechers") or 0), publish_date=None, resolution=None, codec=None, source=None,
            audio_langs=["de"], raw={}, kind=item.get("kind"), german_by=item["german_by"],
        ))
    return out


__all__ = ["german_candidates", "load", "run", "says_german", "searches", "tpb_description", "unread", "wanted"]
