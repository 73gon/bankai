"""Every picture a title could show, for ZonTV's artwork picking: the ``artwork_pool`` table of the library
index (web/library_index.py), and the pass that reads textless pictures for hidden text.

Columns and rules are agreed with the ZonTV session (Dec 2026); change them only in step with it.

- ``slot``: poster and landscape (the title on them), backdrop (16:9) and upright (2:3) without text, logo.
- Titles in German or English only (the user, Dec 24 2026): the titled slots hold TMDB's "en" and "de", and a
  picture on which another script was read is left out of every slot, whatever TMDB says.
- ``has_text`` NULL: not read. ``lang`` NULL: TMDB has none; "zxx" only where it was read and has no words.
- ``verdict``: "clean", "extra_text" (more letters than the title's: actors, a tagline -- on a textless picture
  any text), "dark_logo"; NULL: not judged.
- ``by_hand`` 1: chosen by the user in bankai, wherever it comes from.

TMDB's "no language" only says that nobody set one. ``read`` looks at the best voted ``DEPTH`` textless pictures
of each title, every title's best before anyone's second, a few a pass; readings are artwork_pick's
(``artwork_text.json``).
"""

from __future__ import annotations

import asyncio
import sqlite3
import time
from pathlib import Path
from typing import Any

import httpx

from bankai import net
from bankai.logging import get_logger
from bankai.metadata import tmdb
from bankai.web import artwork_pick

log = get_logger(__name__)

LANGUAGES = ("en", "de")
# How many textless pictures of a title and slot are read, and how much one pass reads.
DEPTH = 8
PER_PASS = 60
SECONDS = 300.0

# bankai's name of a slot -> the table's.
_SLOTS = {"poster": "poster", "landscape": "landscape", "fanart": "backdrop", "logo": "logo"}
_SIZE = {"backdrop": "w780", "upright": "w500"}
# Pictures that could not be fetched or read since bankai-web started: not asked again.
_FAILED: set[str] = set()


def has_words(words: list[str]) -> bool:
    """Whether what was read is text: three letters of ours, or two of another script (大魔). Less is a
    pattern taken for a letter."""
    letters = [char for word in words for char in word if char.isalnum()]
    return len(letters) >= 3 or sum(1 for char in letters if ord(char) > 0x2FF) >= 2


def rows(title_id: str, ref: tuple[str, int] | None, chosen: dict[str, str]) -> list[dict[str, Any]]:
    """A title's rows: TMDB's pictures kept of ``ref`` ("tv"/"movie", id), and the ones ``chosen`` by hand."""
    kept = tmdb.images(*ref) if ref else {}
    titles = kept.get("titles") or {}
    rules = artwork_pick.in_use()
    readings, tones = artwork_pick.readings(), artwork_pick.tones()
    mine = {(_SLOTS[slot], url) for slot, url in chosen.items() if slot in _SLOTS and url}
    known: dict[str, dict] = {}
    wanted: list[tuple[str, str, dict]] = []
    for name, titled, textless in (("posters", "poster", "upright"), ("backdrops", "landscape", "backdrop"), ("logos", "logo", None)):
        for item in kept.get(name) or []:
            url = tmdb.url(str(item["path"]))
            known[url] = item
            slot = titled if item.get("lang") else textless
            if slot is None or (item.get("lang") and item["lang"] not in LANGUAGES):
                continue
            # Some logos TMDB has only as SVG: neither Jellyfin nor the apps draw those.
            if slot == "logo" and not url.casefold().endswith(".png"):
                continue
            wanted.append((slot, url, item))
    listed = {(slot, url) for slot, url, _item in wanted}
    wanted += [(slot, url, known.get(url) or {}) for slot, url in sorted(mine - listed)]

    out = []
    for slot, url, item in wanted:
        words = readings.get(str(item.get("path")))
        if words is not None and artwork_pick.foreign_script(words, rules):
            continue
        text = None if words is None else has_words(words)
        lang = item.get("lang") or ("zxx" if text is False else None)
        verdict = None
        if slot == "logo":
            tone = tones.get(str(item.get("path")))
            verdict = None if tone is None else "dark_logo" if tone < rules.dark else "clean"
        elif words is not None and slot in _SIZE:
            verdict = "extra_text" if text else "clean"
        elif words is not None:
            verdict = "clean" if artwork_pick.extra_letters(words, titles, rules) <= rules.slack else "extra_text"
        out.append({
            "title_id": title_id, "slot": slot, "url": url, "lang": lang, "has_text": None if text is None else int(text),
            "width": item.get("w"), "height": item.get("h"), "vote_average": item.get("votes"),
            "vote_count": item.get("count"), "by_hand": int((slot, url) in mine), "verdict": verdict,
        })
    return sorted(out, key=lambda row: (row["slot"], row["url"]))


def unread(index: Path) -> list[tuple[str, str]]:
    """The textless pictures to read, as (slot, URL): every title's best voted first, then the second ones."""
    try:
        db = sqlite3.connect(f"file:{index}?mode=ro", uri=True, timeout=30)
    except sqlite3.Error:
        return []
    try:
        found = db.execute(
            "SELECT slot, url, has_text FROM (SELECT slot, url, has_text, title_id, ROW_NUMBER() OVER ("
            "PARTITION BY title_id, slot ORDER BY vote_average DESC, vote_count DESC, width DESC, url) AS place "
            "FROM artwork_pool WHERE slot IN ('backdrop', 'upright')) WHERE place <= ? ORDER BY place, title_id, slot",
            (DEPTH,),
        ).fetchall()
    except sqlite3.Error:  # no such table yet: the next build makes it
        return []
    finally:
        db.close()
    readings = artwork_pick.readings()
    prefix = tmdb.url("")
    return list(dict.fromkeys(
        (slot, url) for slot, url, text in found
        if text is None and url.startswith(prefix) and url not in _FAILED and url[len(prefix):] not in readings
    ))


async def read(index: Path, *, limit: int = PER_PASS, seconds: float = SECONDS) -> dict[str, int]:
    """Read up to ``limit`` textless pictures for text; none while someone watches (it takes the processor).
    The next build writes what was found."""
    from bankai.web import jellyfin, stopping

    if not artwork_pick.available():
        return {"read": 0, "left": 0}
    todo = await asyncio.to_thread(unread, index)
    started, done = time.monotonic(), 0
    prefix = tmdb.url("")
    try:
        async with net.async_client(timeout=30, follow_redirects=True) as client:
            for slot, url in todo[:limit]:
                if time.monotonic() - started >= seconds or stopping.requested() or await jellyfin.watching():
                    break
                path = url[len(prefix):]
                try:
                    response = await client.get(tmdb.url(path, _SIZE[slot]))
                    response.raise_for_status()
                    words = await asyncio.to_thread(artwork_pick.read_words, response.content)
                except httpx.HTTPStatusError as error:
                    if error.response.status_code in (429, 503):
                        break
                    _FAILED.add(url)
                    continue
                except httpx.HTTPError as error:
                    log.info("artwork pool: TMDB's pictures not reached: %s", error)
                    break
                except Exception as error:  # not a picture the reader can open
                    log.info("artwork pool: %s could not be read: %s", path, error)
                    _FAILED.add(url)
                    continue
                artwork_pick._keep(path, words)
                done += 1
    finally:
        if done:
            await asyncio.to_thread(artwork_pick.flush)
    return {"read": done, "left": len(todo) - done}


__all__ = ["DEPTH", "LANGUAGES", "has_words", "read", "rows", "unread"]
