"""Posters and landscape thumbs with the title on them -- clean ones, not cinema advertisements.

TMDB tags each picture with the language of its text (none: textless). A poster or thumb should carry
the title, in the language the library shows: the English libraries English; the German ones as
``metadata.artwork_title_language`` says -- "auto" takes English unless the German title differs
(the German artwork then), "de" / "en" always that one. Other languages with text come after, a
textless picture never (the slot is left to whatever else chooses it, and the title marked).

Many pictures with text are made for cinemas: actors' names over the title, a tagline, a release
date, the credits block. The clean ones -- the title alone, as on a Blu-ray or a streaming service --
are found by reading the picture's text (RapidOCR): every word read must belong to one of the
title's names. Readings are kept by TMDB path in ``artwork_text.json``; without the OCR package
installed nothing is read and TMDB's votes alone decide (best voted first within a language).
"""

from __future__ import annotations

import asyncio
import difflib
import json
import re
import threading
import unicodedata
from pathlib import Path
from typing import Any

import httpx

from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.metadata import tmdb

log = get_logger(__name__)

# How many pictures of one language are read before going on to the next.
LOOK = 4
# Letters read that belong to no title, up to which a picture still counts as clean
# (a stray mark read as a letter or two).
_SLACK = 3
# Words a clean title card has beside the title.
_ALLOWED = (
    "chapter kapitel part teil the movie film der die das season staffel volume vol collection "
    "and und of a i ii iii iv v vi vii viii ix x"
).split() + (
    # Studio and service marks on official artwork ("Disney·Pixar" over the title), and a franchise's.
    "disney pixar marvel studios netflix dreamworks illumination lucasfilm hbo max original originals amazon prime "
    "video apple tv a24 warner bros dc universal paramount sony pictures columbia fox searchlight studio ghibli toho "
    "crunchyroll league legends star wars presents"
).split()
_SIZE = {"poster": "w500", "landscape": "w780"}

_LOCK = threading.Lock()
_OCR: list[Any] = []
_OCR_LOCK = threading.Lock()


def _path() -> Path:
    return bgjobs.jobs_root().parent / "artwork_text.json"


# What was read, as last loaded: (the file's mtime, the rows).
_LOADED: list[tuple[float, dict[str, list[str]]]] = []


def _kept() -> dict[str, list[str]]:
    path = _path()
    try:
        stamp = path.stat().st_mtime
    except OSError:
        return {}
    if _LOADED and _LOADED[0][0] == stamp:
        return _LOADED[0][1]
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        rows = {}
    rows = rows if isinstance(rows, dict) else {}
    _LOADED[:] = [(stamp, rows)]
    return rows


# Read this pass and not written yet (``flush``).
_PENDING: dict[str, list[str]] = {}


def _readings() -> dict[str, list[str]]:
    kept = _kept()
    return {**kept, **_PENDING} if _PENDING else kept


def available() -> bool:
    """Whether pictures can be read: the OCR package is installed."""
    try:
        import rapidocr_onnxruntime  # noqa: F401
    except ImportError:
        return False
    return True


def _engine() -> Any:
    with _OCR_LOCK:
        if not _OCR:
            from rapidocr_onnxruntime import RapidOCR

            _OCR.append(RapidOCR())
        return _OCR[0]


def _read_bytes(data: bytes) -> list[str]:
    result, _elapsed = _engine()(data)
    return [str(text) for _box, text, confidence in result or [] if float(confidence) >= 0.6]


# -- what the language should be ------------------------------------------------------


def _letters(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.casefold())
    return re.sub(r"[^a-z0-9]", "", "".join(char for char in folded if not unicodedata.combining(char)))


def titles_differ(titles: dict[str, str]) -> bool:
    """Whether the German title is another name than the English one (not only its spelling)."""
    english, german = _letters(titles.get("en") or ""), _letters(titles.get("de") or "")
    return bool(english and german) and english != german


def languages(library_language: str, titles: dict[str, str], setting: str | None = None) -> list[str]:
    """The text languages wanted, best first, for a title in a library of this language."""
    if library_language != "de":
        return ["en", "de"]
    setting = setting or get_settings().metadata.artwork_title_language
    if setting == "de" or (setting == "auto" and titles_differ(titles)):
        return ["de", "en"]
    return ["en", "de"]


def ranked(items: list[dict], wanted: list[str]) -> list[list[dict]]:
    """The pictures with text by language group: the wanted languages in order, then the rest
    together; best voted first within each (as TMDB's are kept)."""
    groups = [[item for item in items if item.get("lang") == language] for language in wanted]
    groups.append([item for item in items if item.get("lang") and item.get("lang") not in wanted])
    return [group for group in groups if group]


# -- clean or an advertisement ------------------------------------------------------------


def extra_letters(words: list[str], titles: dict[str, str]) -> int:
    """How many letters read on a picture belong to none of the title's names (nor a word like
    "Chapter"): actors, taglines, dates, credits."""
    names = [_letters(name) for name in titles.values() if name]
    pool = "|".join(names + _ALLOWED)
    extra = 0
    for word in words:
        letters = _letters(word)
        if len(letters) <= 2:
            continue
        matcher = difflib.SequenceMatcher(None, letters, pool, autojunk=False)
        found = sum(block.size for block in matcher.get_matching_blocks() if block.size >= 2)
        if found / len(letters) < 0.8:
            extra += len(letters)
    return extra


def verdict(item: dict, titles: dict[str, str]) -> str | None:
    """"clean", "ad" (more text than the title), or None: not read."""
    words = _readings().get(str(item.get("path")))
    if words is None:
        return None
    return "clean" if extra_letters(words, titles) <= _SLACK else "ad"


def choose(items: list[dict], wanted: list[str], titles: dict[str, str]) -> tuple[dict | None, str]:
    """The picture a slot takes, from what is read so far, and why:

    - "clean": the title alone (or not read, where pictures cannot be read)
    - "unread": the next picture to look at is not read yet -- taken for now, so a choice does
      not go elsewhere and back before ``read`` has reached it
    - "ad": only advertisement-style pictures have the title -- the best voted of them
    - "none": no picture has text
    """
    groups = ranked(items, wanted)
    if not groups:
        return None, "none"
    reading = available()
    for group in groups:
        for item in group[:LOOK]:
            seen = verdict(item, titles)
            if seen == "clean" or (seen is None and not reading):
                return item, "clean"
            if seen is None:
                return item, "unread"
    return groups[0][0], "ad"


async def read(items: list[dict], wanted: list[str], titles: dict[str, str], slot: str,
               client: httpx.AsyncClient | None = None) -> int:
    """Read the pictures ``choose`` would look at, in its order, until a clean one is found.
    Returns how many were read now (the rest were kept)."""
    if not available():
        return 0
    size = _SIZE.get(slot, "w500")
    done = 0
    own = client is None
    client = client or httpx.AsyncClient(timeout=30, follow_redirects=True)
    try:
        for group in ranked(items, wanted):
            for item in group[:LOOK]:
                seen = verdict(item, titles)
                if seen is None:
                    try:
                        response = await client.get(tmdb.url(str(item["path"]), size))
                        response.raise_for_status()
                    except httpx.HTTPError as error:
                        log.debug("artwork %s: %s", item.get("path"), error)
                        continue
                    words = await asyncio.to_thread(_read_bytes, response.content)
                    _keep(str(item["path"]), words)
                    done += 1
                    seen = verdict(item, titles)
                if seen == "clean":
                    return done
    finally:
        if own:
            await client.aclose()
        if done:
            await asyncio.to_thread(flush)
    return done


def _keep(path: str, words: list[str]) -> None:
    with _LOCK:
        _PENDING[path] = words


def flush() -> None:
    """Write what was read to ``artwork_text.json``."""
    with _LOCK:
        if not _PENDING:
            return
        rows = {**_kept(), **_PENDING}
        write_json(_path(), rows, ensure_ascii=False)
        _PENDING.clear()


__all__ = ["LOOK", "available", "choose", "extra_letters", "flush", "languages", "ranked", "read", "titles_differ", "verdict"]
