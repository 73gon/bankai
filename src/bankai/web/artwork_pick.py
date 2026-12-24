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
from dataclasses import asdict, dataclass, fields, replace
from functools import lru_cache
from pathlib import Path
from typing import Any

import httpx

from bankai import net
from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.kept_json import KeptJson, a_dict
from bankai.logging import get_logger
from bankai.metadata import tmdb

log = get_logger(__name__)

# How many pictures of one language are read before going on to the next.
LOOK = 4
# Letters read that belong to no title, up to which a picture still counts as clean
# (a stray mark read as a letter or two).
_SLACK = 3
# Words a clean title card has beside the title.
_ALLOWED = ["chapter", "kapitel", "part", "teil", "the", "movie", "film", "der", "die", "das", "season", "staffel", "volume", "vol", "collection", "and", "und", "of", "a", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"] + (  # noqa: RUF005
    # Studio and service marks on official artwork ("Disney·Pixar" over the title), and a franchise's.
    "disney pixar marvel studios netflix dreamworks illumination lucasfilm hbo max original originals amazon prime "
    "video apple tv a24 warner bros dc universal paramount sony pictures columbia fox searchlight studio ghibli toho "
    "crunchyroll league legends star wars presents"
).split()
_SIZE = {"poster": "w500", "landscape": "w780"}


@dataclass(frozen=True)
class Tuning:
    """Every number the choice turns on, in one place: the artwork lab (web/artwork_lab.py) tries others
    without changing what the library gets."""

    look: int = LOOK              # pictures of one language read before the next language
    slack: int = _SLACK           # letters off the title a clean picture may carry
    word_match: float = 0.8       # share of a read word that must be found in the title's names
    block: int = 2                # shortest run of letters that counts as found
    foreign_share: float = 0.5    # share of non-Latin letters that makes text "foreign"
    foreign_min: int = 3          # or this many non-Latin letters
    dark: float = 0.35            # a logo's mean brightest channel under which it is dark
    tone_look: int = 6            # logos of one language measured before the next
    textless_thumb: bool = True   # a film's thumb falls back to a textless backdrop
    title_language: str | None = None  # auto / de / en; None: the setting
    wide: float = 0.0             # logos at least this many times as wide as tall go before taller ones; 0: any shape


TUNING = Tuning()


def _rules_path() -> Path:
    return bgjobs.jobs_root().parent / "artwork_rules.json"


_RULES: KeptJson[dict] = KeptJson(lambda: _rules_path(), a_dict, dict, recheck=1.0)


def in_use() -> Tuning:
    """The numbers the library's artwork is chosen with: ``TUNING``, changed as saved on the Artwork page."""
    known = {field.name for field in fields(Tuning)}
    return replace(TUNING, **{key: value for key, value in _RULES.get().items() if key in known})


def save_rules(tuning: Tuning) -> None:
    """Keep what differs from ``TUNING``; the automatic choice goes by it from now on."""
    base = asdict(TUNING)
    write_json(_rules_path(), {key: value for key, value in asdict(tuning).items() if value != base[key]}, indent=1)
    _RULES.forget()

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


def readings() -> dict[str, list[str]]:
    """What was read on each picture, by TMDB path: taken once by whoever goes through many."""
    return _readings()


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


def read_words(data: bytes) -> list[str]:
    """The words on a picture, as they are read (not kept)."""
    return _read_bytes(data)


# -- what the language should be ------------------------------------------------------


def _letters(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text.casefold())
    return re.sub(r"[^a-z0-9]", "", "".join(char for char in folded if not unicodedata.combining(char)))


def titles_differ(titles: dict[str, str]) -> bool:
    """Whether the German title is another name than the English one (not only its spelling)."""
    english, german = _letters(titles.get("en") or ""), _letters(titles.get("de") or "")
    return bool(english and german) and english != german


def languages(library_language: str, titles: dict[str, str], setting: str | None = None, tuning: Tuning | None = None) -> list[str]:
    """The text languages wanted, best first, for a title in a library of this language."""
    if library_language != "de":
        return ["en", "de"]
    setting = setting or (tuning or in_use()).title_language or get_settings().metadata.artwork_title_language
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


@lru_cache(maxsize=50_000)
def _share(letters: str, pool: str, block: int) -> float:
    """The share of a word's letters found in the names, in runs of ``block`` or more. Kept: the Artwork page
    asks for the whole library's pictures again at every rule tried."""
    matcher = difflib.SequenceMatcher(None, letters, pool, autojunk=False)
    return sum(found.size for found in matcher.get_matching_blocks() if found.size >= block) / len(letters)


def word_report(words: list[str], titles: dict[str, str], tuning: Tuning | None = None) -> list[dict[str, Any]]:
    """Each word read on a picture: its letters, the share of them found in the title's names (or an allowed
    word), and whether it counts as extra. Words of two letters or fewer never count (a stray mark)."""
    tuning = tuning or in_use()
    names = [_letters(name) for name in titles.values() if name]
    pool = "|".join(names + _ALLOWED)
    out = []
    for word in words:
        letters = _letters(word)
        if len(letters) <= 2:
            out.append({"word": word, "letters": len(letters), "share": None, "extra": False})
            continue
        share = _share(letters, pool, tuning.block)
        out.append({"word": word, "letters": len(letters), "share": round(share, 2), "extra": share < tuning.word_match})
    return out


def extra_letters(words: list[str], titles: dict[str, str], tuning: Tuning | None = None) -> int:
    """How many letters read on a picture belong to none of the title's names (nor a word like
    "Chapter"): actors, taglines, dates, credits."""
    return sum(row["letters"] for row in word_report(words, titles, tuning) if row["extra"])


def foreign_script(words: list[str], tuning: Tuning | None = None) -> bool:
    """Whether a picture's text is in another script than ours (Japanese, Korean, Cyrillic ...): letters the
    title check cannot weigh -- it reads only Latin ones -- and nobody here can read. A Japanese key visual
    passed as clean and became the anime cards' thumb (Flowers of Evil's 惡の華, Dec 2026)."""
    letters = [char for word in words for char in word if char.isalpha()]
    other = sum(1 for char in letters if not unicodedata.name(char, "").startswith("LATIN"))
    # Half the text, or a title's worth of it beside an English line (SHIBOYUGI's 死亡遊戯で飯を食う。 over
    # "Playing Death Games ...").
    tuning = tuning or in_use()
    return bool(letters) and (other >= tuning.foreign_share * len(letters) or other >= tuning.foreign_min)


def verdict(item: dict, titles: dict[str, str], tuning: Tuning | None = None) -> str | None:
    """"clean", "ad" (more text than the title), "foreign" (text in another script), or None: not read."""
    words = _readings().get(str(item.get("path")))
    if words is None:
        return None
    tuning = tuning or in_use()
    if foreign_script(words, tuning):
        return "foreign"
    return "clean" if extra_letters(words, titles, tuning) <= tuning.slack else "ad"


def foreign(item: dict | None, tuning: Tuning | None = None) -> bool:
    """Whether a picture was read and its text is in another script (``foreign_script``)."""
    words = _readings().get(str((item or {}).get("path")))
    return words is not None and foreign_script(words, tuning)


def choose(items: list[dict], wanted: list[str], titles: dict[str, str], tuning: Tuning | None = None) -> tuple[dict | None, str]:
    """The picture a slot takes, from what is read so far, and why:

    - "clean": the title alone (or not read, where pictures cannot be read)
    - "unread": the next picture to look at is not read yet -- taken for now, so a choice does
      not go elsewhere and back before ``read`` has reached it
    - "ad": only advertisement-style pictures have the title -- the best voted of them, one in our
      script before one in another (``foreign``: also "ad", the caller may ask ``foreign``)
    - "none": no picture has text
    """
    groups = ranked(items, wanted)
    if not groups:
        return None, "none"
    reading = available()
    tuning = tuning or in_use()
    looked: list[tuple[dict, str | None]] = []
    for group in groups:
        for item in group[:tuning.look]:
            seen = verdict(item, titles, tuning)
            if seen == "clean" or (seen is None and not reading):
                return item, "clean"
            if seen is None:
                return item, "unread"
            looked.append((item, seen))
    ours = next((item for item, seen in looked if seen == "ad"), None)
    return ours or groups[0][0], "ad"


async def read(items: list[dict], wanted: list[str], titles: dict[str, str], slot: str,
               client: httpx.AsyncClient | None = None) -> int:
    """Read the pictures ``choose`` would look at, in its order, until a clean one is found.
    Returns how many were read now (the rest were kept)."""
    if not available():
        return 0
    size = _SIZE.get(slot, "w500")
    done = 0
    own = client is None
    client = client or net.async_client(timeout=30, follow_redirects=True)
    try:
        for group in ranked(items, wanted):
            for item in group[:in_use().look]:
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


# -- logos: light ones first ------------------------------------------------------------------------
#
# ZonTV draws every logo on a dark background, where a black one all but disappears (Avatar: The Last
# Airbender's). A logo's tone is the mean HSV value of its opaque pixels (0 black .. 1 white or full colour); one under
# ``dark`` is passed over where a lighter one exists in the languages wanted. Kept in artwork_tone.json by
# TMDB path; a logo not measured yet keeps its place, as an unread picture does.

_TONES: list[tuple[float, dict[str, float]]] = []
_TONES_PENDING: dict[str, float] = {}


def _tones_path() -> Path:
    # artwork_tone.json held luminance (Dec 20 2026): measured anew.
    return _path().with_name("artwork_value.json")


def _tones() -> dict[str, float]:
    path = _tones_path()
    try:
        stamp = path.stat().st_mtime
    except OSError:
        return dict(_TONES_PENDING)
    if not (_TONES and _TONES[0][0] == stamp):
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            rows = {}
        _TONES[:] = [(stamp, rows if isinstance(rows, dict) else {})]
    return {**_TONES[0][1], **_TONES_PENDING}


def tones() -> dict[str, float]:
    """Every logo's tone measured, by TMDB path."""
    return _tones()


def tone(item: dict) -> float | None:
    return _tones().get(str(item.get("path")))


def measure(data: bytes) -> float | None:
    """Mean brightest channel (HSV value, 0..1) of a picture's opaque pixels; None for one with none."""
    from io import BytesIO

    from PIL import Image

    with Image.open(BytesIO(data)) as image:
        rgba = image.convert("RGBA")
        rgba.thumbnail((300, 300))
        data = rgba.tobytes()
    total = count = 0.0
    for index in range(0, len(data), 4):
        r, g, b, a = data[index:index + 4]
        if a < 128:
            continue
        # The brightest channel (HSV value), not luminance: a saturated red reads well on black and
        # measures 0.21 as luminance (Spider-Man's logo was swapped for a white one over it).
        total += max(r, g, b) / 255
        count += 1
    return round(total / count, 3) if count else None


def ratio(item: dict) -> float:
    """How many times as wide as tall a picture is (0: its size is not known)."""
    return float(item.get("w") or 0) / float(item.get("h") or 1)


def light_first(groups: list[list[dict]], rest: list[dict] | None = None, tuning: Tuning | None = None) -> dict | None:
    """The first logo in the wanted languages (``groups``, in order) that is not dark, or not measured yet;
    only dark ones there: the first of them. ``rest`` (other languages: a Japanese logo is no title anyone
    here reads) only where the wanted languages have none."""
    tuning = tuning or in_use()
    for group in groups:
        looked = [item for item in group[:tuning.tone_look] if (value := tone(item)) is None or value >= tuning.dark]
        if looked:
            # The language first, then the shape: a wide logo in another language is not the title here.
            return next((item for item in looked if not tuning.wide or ratio(item) >= tuning.wide), looked[0])
    first = next((group[0] for group in groups if group), None)
    if first is not None:
        return first
    for item in (rest or [])[:tuning.tone_look]:
        value = tone(item)
        if value is None or value >= tuning.dark:
            return item
    return (rest or [None])[0]


async def read_tones(groups: list[list[dict]], client: httpx.AsyncClient | None = None, rest: list[dict] | None = None) -> int:
    """Measure the logos ``light_first`` looks at, in its order, until a light one is found. Returns how many."""
    if not any(groups) and rest:
        groups = [rest]
    done = 0
    rules = in_use()
    own = client is None
    client = client or net.async_client(timeout=30, follow_redirects=True)
    try:
        for group in groups:
            for item in group[:rules.tone_look]:
                value = tone(item)
                if value is None:
                    try:
                        response = await client.get(tmdb.url(str(item["path"]), "w300"))
                        response.raise_for_status()
                        value = await asyncio.to_thread(measure, response.content)
                    except (httpx.HTTPError, OSError, ValueError) as error:
                        log.debug("logo %s: %s", item.get("path"), error)
                        continue
                    with _LOCK:
                        _TONES_PENDING[str(item["path"])] = -1.0 if value is None else value
                    done += 1
                if value is not None and value >= rules.dark and (not rules.wide or ratio(item) >= rules.wide):
                    return done
    finally:
        if own:
            await client.aclose()
        if done:
            await asyncio.to_thread(flush_tones)
    return done


def flush_tones() -> None:
    with _LOCK:
        if not _TONES_PENDING:
            return
        rows = {**_tones(), **_TONES_PENDING}
        write_json(_tones_path(), rows, ensure_ascii=False)
        _TONES_PENDING.clear()


__all__ = [
    "LOOK",
    "TUNING",
    "Tuning",
    "available",
    "choose",
    "extra_letters",
    "flush",
    "foreign",
    "foreign_script",
    "in_use",
    "languages",
    "light_first",
    "measure",
    "ranked",
    "ratio",
    "read",
    "read_tones",
    "save_rules",
    "titles_differ",
    "tone",
    "verdict",
    "word_report",
]
