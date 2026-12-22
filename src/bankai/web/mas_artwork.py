"""Artwork of the Movies & Shows library, chosen in bankai rather than in Jellyfin.

Jellyfin fetches these libraries' pictures itself; nothing changes that until a
picture is chosen here (a TMDB picture from the title's Artwork dialog, or any
image's address). A chosen picture is written as the local image Jellyfin
reads, which a normal refresh takes over the one it fetched:

    poster     poster.jpg       (a film beside others in one folder: <film>-poster.jpg)
    fanart     fanart.jpg       backdrop
    landscape  landscape.jpg    thumb: a backdrop with the title on it
    logo       logo.png         clear logo
    season:N   Season NN/poster.jpg

Kept in ``mas_artwork.json`` by TMDB id (``tv:1399``, ``movie:389``); a title must
be matched to TMDB first.

Every slot is chosen automatically too (Dec 2026), in the folder's library language
(web.artwork_pick), and written over whatever picture is there: poster, thumb and season
posters a clean picture with the title on it, the logo the best voted in the language
(Jellyfin had fetched Vietnamese ones), the backdrop the best voted textless one.
"Automatic" gives a slot back to that choice; a slot TMDB has nothing for stays Jellyfin's.
What the automatic choice found is kept in ``mas_artwork_auto.json``: the library marks
a title whose poster or thumb has no clean picture with the title ("ad": only cinema
advertisements; "none": nothing with text).
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
from pathlib import Path
from typing import Any

from bankai import net
from bankai.atomic import write_json
from bankai.cli import bgjobs
from bankai.config import get_settings
from bankai.logging import get_logger
from bankai.metadata import tmdb
from bankai.web import artwork_pick
from bankai.web.anime_artwork import _TEXT_FIRST, _TEXTLESS_FIRST, _by_language, _tmdb

log = get_logger(__name__)

SLOTS: dict[str, tuple[str, str]] = {
    "poster": ("Poster", "poster.jpg"),
    "fanart": ("Backdrop", "fanart.jpg"),
    "landscape": ("Thumb", "landscape.jpg"),
    "logo": ("Logo", "logo.png"),
}

_LOCK = threading.Lock()


def _path() -> Path:
    return bgjobs.jobs_root().parent / "mas_artwork.json"


def ref(kind: str, tmdb_id: int) -> tuple[str, int]:
    """TMDB's name for the kind ("tv" / "movie") and the id."""
    if kind not in {"show", "movie"}:
        raise ValueError("kind must be show or movie")
    return ("tv" if kind == "show" else "movie"), int(tmdb_id)


def load() -> dict[str, dict[str, str]]:
    """The slots chosen by hand: ``tv:<id>`` / ``movie:<id>`` -> slot -> URL."""
    try:
        raw = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _key(kind: str, tmdb_id: int) -> str:
    name, number = ref(kind, tmdb_id)
    return f"{name}:{number}"


def chosen(kind: str, tmdb_id: int) -> dict[str, str]:
    return dict(load().get(_key(kind, tmdb_id)) or {})


def choose(kind: str, tmdb_id: int, slot: str, url: str | None) -> None:
    """Keep a slot's picture; None gives the slot back to Jellyfin."""
    key = _key(kind, tmdb_id)
    with _LOCK:
        rows = load()
        mine = dict(rows.get(key) or {})
        if url:
            mine[slot] = url
        else:
            mine.pop(slot, None)
        if mine:
            rows[key] = mine
        else:
            rows.pop(key, None)
        path = _path()
        write_json(path, rows, ensure_ascii=False, indent=1)


def slot_names(kind: str, seasons: set[int]) -> list[str]:
    names = list(SLOTS)
    if kind == "show":
        names += [f"season:{number}" for number in sorted(seasons)]
    return names


def candidates(kind: str, tmdb_id: int, seasons: set[int]) -> dict[str, list[dict[str, Any]]]:
    """What each slot can show, from what is kept of TMDB's pictures, best first."""
    kept = tmdb.images(*ref(kind, tmdb_id))
    out: dict[str, list[dict[str, Any]]] = {slot: [] for slot in slot_names(kind, seasons)}
    out["poster"] = [_tmdb(item, "TMDB") for item in _by_language(kept.get("posters"), _TEXT_FIRST)]
    # Textless backdrops first: the title on a backdrop sits under Jellyfin's own.
    out["fanart"] = [_tmdb(item, "TMDB", "w780") for item in _by_language(kept.get("backdrops"), _TEXTLESS_FIRST)]
    # A thumb is the opposite: the title on it is the point.
    out["landscape"] = [_tmdb(item, "TMDB", "w780") for item in _by_language(kept.get("backdrops"), _TEXT_FIRST)]
    # Jellyfin reads logo.png; TMDB has some logos only as SVG.
    out["logo"] = [
        _tmdb(item, "TMDB", "w500") for item in _by_language(kept.get("logos"), {"en": 0})
        if str(item.get("path") or "").casefold().endswith(".png")
    ]
    for number in seasons if kind == "show" else ():
        posters = (kept.get("seasons") or {}).get(str(number))
        out[f"season:{number}"] = [_tmdb(item, f"TMDB season {number}") for item in _by_language(posters, _TEXT_FIRST)]
    return out


def _label(slot: str) -> str:
    if slot.startswith("season:"):
        number = int(slot.split(":", 1)[1])
        return "Specials poster" if number == 0 else f"Season {number} poster"
    return SLOTS[slot][0]


def panel(kind: str, tmdb_id: int, seasons: set[int]) -> list[dict[str, Any]]:
    """The Artwork dialog: each slot's label, the picture chosen (None: Jellyfin's own) and what it can show."""
    mine = chosen(kind, tmdb_id)
    return [
        {"slot": slot, "label": _label(slot), "url": mine.get(slot), "chosen": bool(mine.get(slot)), "candidates": items}
        for slot, items in candidates(kind, tmdb_id, seasons).items()
    ]


# -- where the pictures go --------------------------------------------------------

_SEASON_DIR = re.compile(r"(?:Season|Staffel)\s*0*(\d+)", re.IGNORECASE)


def files(kind: str, card: dict[str, Any]) -> dict[str, list[Path]]:
    """Each slot's picture files for a library card: one per folder the title sits in.

    A show sits in one folder per root (German and English apart); a film in its
    own folder, or as a bare file beside others, which takes ``<film>-poster.jpg``.
    """
    rows = card.get("episodes") if kind == "show" else card.get("files")
    out: dict[str, list[Path]] = {}

    def add(slot: str, path: Path) -> None:
        if path not in out.setdefault(slot, []):
            out[slot].append(path)

    for row in rows or []:
        if not row.get("path") or not row.get("root") or row.get("missing"):
            continue
        video = Path(row["path"])
        parts = Path(row.get("rel_path") or video.name).parts
        if kind == "movie":
            if len(parts) > 1:
                folder = Path(row["root"]) / parts[0]
                for slot, (_label, name) in SLOTS.items():
                    add(slot, folder / name)
            else:
                for slot, (_label, name) in SLOTS.items():
                    stem, dot, suffix = name.partition(".")
                    add(slot, video.with_name(f"{video.stem}-{stem}{dot}{suffix}"))
            continue
        if len(parts) < 2:
            continue  # an episode loose in the root has no show folder to picture
        folder = Path(row["root"]) / parts[0]
        for slot, (_label, name) in SLOTS.items():
            add(slot, folder / name)
        if len(parts) > 2:
            match = _SEASON_DIR.fullmatch(parts[1])
            if match:
                add(f"season:{int(match[1])}", folder / parts[1] / "poster.jpg")
    return out


def seasons(card: dict[str, Any]) -> set[int]:
    """The seasons a show has folders for: those can carry a poster."""
    return {int(slot.split(":", 1)[1]) for slot in files("show", card) if slot.startswith("season:")}


# -- the automatic poster and thumb -------------------------------------------------

# The slots chosen automatically, and where TMDB keeps their pictures.
AUTOMATIC = {"poster": "posters", "landscape": "backdrops"}


def _auto_path() -> Path:
    return bgjobs.jobs_root().parent / "mas_artwork_auto.json"


def found() -> dict[str, dict[str, str]]:
    """What the automatic choice found: ``tv:<id>`` / ``movie:<id>`` -> slot -> "clean" / "unread" / "ad" / "none"."""
    try:
        raw = json.loads(_auto_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _remember(key: str, verdicts: dict[str, str]) -> None:
    with _LOCK:
        rows = found()
        if rows.get(key) == verdicts:
            return
        rows[key] = verdicts
        write_json(_auto_path(), rows, ensure_ascii=False, indent=1)


# A library root's language, as its Jellyfin library has it; by its name where Jellyfin cannot be asked.
_ROOT_LANGUAGES: dict[str, str] = {}


async def root_languages() -> dict[str, str]:
    """Each library root's metadata language ("de" / "en"), from Jellyfin's libraries."""
    from bankai.web import jellyfin

    if _ROOT_LANGUAGES or not jellyfin.configured():
        return _ROOT_LANGUAGES
    try:
        async with jellyfin._client() as client:
            response = await client.get("/Library/VirtualFolders")
            response.raise_for_status()
            for library in response.json() or []:
                language = str((library.get("LibraryOptions") or {}).get("PreferredMetadataLanguage") or "")[:2].casefold()
                for location in library.get("Locations") or []:
                    local = jellyfin._local(str(location))
                    if local is not None and language:
                        _ROOT_LANGUAGES[str(local)] = language
    except Exception as error:
        log.info("Jellyfin's library languages could not be read: %s", error)
    return _ROOT_LANGUAGES


def language_of(root: str | Path) -> str:
    """A root's language: Jellyfin's, else English for a root named so (``movies_en``), else German."""
    known = _ROOT_LANGUAGES.get(str(root))
    if known:
        return "en" if known == "en" else "de"
    name = Path(root).name.casefold()
    return "en" if name.endswith(("_en", "-en", " english", "_english")) else "de"


def _targets(kind: str, card: dict[str, Any]) -> dict[str, list[tuple[Path, str]]]:
    """``files`` with each file's library language."""
    roots = sorted({str(row["root"]) for row in (card.get("episodes") if kind == "show" else card.get("files")) or [] if row.get("root")},
                   key=len, reverse=True)
    out: dict[str, list[tuple[Path, str]]] = {}
    for slot, paths in files(kind, card).items():
        for path in paths:
            root = next((root for root in roots if str(path).startswith(root.rstrip("/") + "/")), "")
            out.setdefault(slot, []).append((path, language_of(root) if root else "de"))
    return out


def _logo_groups(logos: list[dict], wanted: list[str]) -> tuple[list[list[dict]], list[dict]]:
    """The PNG logos (Jellyfin reads logo.png; TMDB has some as SVG only), best voted first: by wanted
    language in order, and the other languages' apart."""
    usable = [item for item in logos or [] if str(item.get("path") or "").casefold().endswith(".png")]
    groups = [[item for item in usable if item.get("lang") == language] for language in wanted]
    return [group for group in groups if group], [item for item in usable if item.get("lang") not in wanted]


def _logo(logos: list[dict], wanted: list[str], tuning: artwork_pick.Tuning | None = None) -> dict | None:
    """The best voted logo that reads on a dark background (ZonTV's): a light one first, in the wanted
    languages in order; a logo is the title, so its text is not read."""
    groups, rest = _logo_groups(logos, wanted)
    return artwork_pick.light_first(groups, rest, tuning)


def automatic(kind: str, tmdb_id: int, language: str, tuning: artwork_pick.Tuning | None = None,
              kept: dict[str, Any] | None = None) -> dict[str, tuple[str | None, str]]:
    """Every slot's automatic picture for a folder of this library language, from what is read so far:
    slot -> (the picture's URL or None, "clean" / "unread" / "ad" / "none").

    Poster, thumb and season posters: a clean picture with the title (artwork_pick). Logo: the best
    voted in the wanted language. Backdrop: the best voted textless one, the title being in the way.
    """
    tuning = tuning or artwork_pick.in_use()
    kept = kept if kept is not None else tmdb.images(*ref(kind, tmdb_id))
    titles = kept.get("titles") or {}
    wanted = artwork_pick.languages(language, titles, tuning=tuning)
    out: dict[str, tuple[str | None, str]] = {}
    for slot, key in AUTOMATIC.items():
        item, verdict = artwork_pick.choose(kept.get(key) or [], wanted, titles, tuning)
        if item is None and slot == "landscape" and tuning.textless_thumb:
            # No backdrop with the title at all (Dogs of Berlin, High Society): a textless one rather than no
            # thumb -- ZonTV's cards are thumbs. Still "none", so the library marks it.
            textless = [candidate for candidate in kept.get(key) or [] if not candidate.get("lang")]
            item = textless[0] if textless else None
        out[slot] = (tmdb.url(item["path"]) if item else None, verdict)
    logo = _logo(kept.get("logos") or [], wanted, tuning)
    out["logo"] = (tmdb.url(logo["path"]) if logo else None, "clean" if logo else "none")
    textless = [item for item in kept.get("backdrops") or [] if not item.get("lang")]
    out["fanart"] = (tmdb.url(textless[0]["path"]) if textless else None, "clean" if textless else "none")
    for number, posters in (kept.get("seasons") or {}).items():
        item, verdict = artwork_pick.choose(posters or [], wanted, titles, tuning)
        out[f"season:{number}"] = (tmdb.url(item["path"]) if item else None, verdict)
    return out


async def read(kind: str, tmdb_id: int, languages: set[str], client: Any = None) -> int:
    """Read the pictures the automatic choice looks at, for folders of these library languages."""
    kept = tmdb.images(*ref(kind, tmdb_id))
    titles = kept.get("titles") or {}
    done = 0
    for language in sorted(languages):
        wanted = artwork_pick.languages(language, titles)
        for slot, key in AUTOMATIC.items():
            done += await artwork_pick.read(kept.get(key) or [], wanted, titles, slot, client)
        for posters in (kept.get("seasons") or {}).values():
            done += await artwork_pick.read(posters or [], wanted, titles, "poster", client)
        groups, rest = _logo_groups(kept.get("logos") or [], wanted)
        done += await artwork_pick.read_tones(groups, client, rest)
    return done


def plan(kind: str, tmdb_id: int, card: dict[str, Any]) -> tuple[list[Any], list[Path], dict[str, str]]:
    """What ``apply`` does: the pictures to write (each where it is missing or another), the files bankai
    wrote to take away (slots given back to Jellyfin), and what the automatic choice found per slot."""
    from bankai.web import anime_layout

    mine = chosen(kind, tmdb_id)
    targets = _targets(kind, card)
    auto: dict[str, dict[str, tuple[str | None, str]]] = {}
    verdicts: dict[str, str] = {}
    pictures: list[Any] = []
    try:
        sources = json.loads(anime_layout._pictures_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        sources = {}
    gone: list[Path] = []
    for slot, pairs in targets.items():
        for path, language in pairs:
            url = mine.get(slot)
            if not url:
                if language not in auto:
                    auto[language] = automatic(kind, tmdb_id, language)
                url, verdict = auto[language].get(slot, (None, "none"))
                # The worst a folder of the title got is what the library shows (poster and thumb).
                order = ["clean", "unread", "ad", "none"]
                if slot in AUTOMATIC and order.index(verdict) >= order.index(verdicts.get(slot, "clean")):
                    verdicts[slot] = verdict
            if url:
                pictures.append(anime_layout.Picture(path, url))
            elif str(path) in sources:
                gone.append(path)
    return pictures, gone, verdicts


async def apply(kind: str, tmdb_id: int, card: dict[str, Any]) -> int:
    """Write each slot's picture beside the title -- chosen by hand, else for the poster and thumb the
    automatic one -- and take away the ones bankai wrote for slots now Jellyfin's.

    Returns how many pictures were downloaded. Only files bankai wrote (their source is
    recorded) are ever removed: a poster someone put there by hand stays, unless bankai
    writes a picture of its own over it.
    """
    from bankai.web import anime_layout, jellyfin

    await root_languages()
    pictures, gone, verdicts = await asyncio.to_thread(plan, kind, tmdb_id, card)
    if verdicts:
        await asyncio.to_thread(_remember, _key(kind, tmdb_id), verdicts)
    if gone:

        def remove() -> list[Path]:
            with _LOCK:
                target = anime_layout._pictures_path()
                try:
                    sources = json.loads(target.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    sources = {}
                for path in gone:
                    path.unlink(missing_ok=True)
                    sources.pop(str(path), None)
                write_json(target, sources, ensure_ascii=False)
            return [path.parent for path in gone]

        jellyfin.queue(await asyncio.to_thread(remove))
    return await anime_layout.fetch_pictures(pictures)


async def run(cards: dict[str, list[dict[str, Any]]], *, dry_run: bool = False, only: set[str] | None = None) -> dict[str, Any]:
    """The automatic poster and thumb for every film and show matched to TMDB: TMDB's pictures fetched
    where not kept, the ones looked at read, the pictures written. ``dry_run`` writes nothing to the
    library and says what would change. ``only``: these cards' keys."""
    from bankai.web import anime_layout

    await root_languages()
    try:
        sources = json.loads(anime_layout._pictures_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        sources = {}
    summary: dict[str, Any] = {"titles": 0, "read": 0, "write": 0, "replace_other": 0, "written": 0,
                               "clean": {}, "unread": {}, "ad": {}, "none": {}, "marked": []}
    async with net.async_client(timeout=30, follow_redirects=True) as client:
        for kind, rows in (("movie", cards.get("movies") or []), ("show", cards.get("shows") or [])):
            for card in rows:
                if _STOP.is_set():
                    break
                if not card.get("tmdb_id") or (only and card.get("key") not in only):
                    continue
                tmdb_id = int(card["tmdb_id"])
                summary["titles"] += 1
                if tmdb.configured():
                    # A show's season posters too, for the seasons it has folders for.
                    await tmdb.ensure(*ref(kind, tmdb_id), seasons(card) if kind == "show" else set())
                languages = {language for pairs in (await asyncio.to_thread(_targets, kind, card)).values() for _path, language in pairs}
                summary["read"] += await read(kind, tmdb_id, languages, client)
                pictures, _gone, verdicts = await asyncio.to_thread(plan, kind, tmdb_id, card)
                due = [picture for picture in pictures if sources.get(str(picture.path)) != picture.url]
                summary["write"] += len(due)
                # Nothing on G: from the event loop.
                summary["replace_other"] += await asyncio.to_thread(
                    lambda due=due: sum(1 for picture in due if str(picture.path) not in sources and picture.path.exists())
                )
                for slot, verdict in verdicts.items():
                    summary[verdict][slot] = summary[verdict].get(slot, 0) + 1
                if any(verdict in {"ad", "none"} for verdict in verdicts.values()):
                    summary["marked"].append({"kind": kind, "title": card.get("title"), **verdicts})
                if not dry_run:
                    summary["written"] += await apply(kind, tmdb_id, card)
    await asyncio.to_thread(artwork_pick.flush)
    return summary


# The pass runs once a day, and once soon after a start.
_EVERY = 24 * 3600
_FIRST = 15 * 60
# Set when bankai-web stops: a pass in its thread stops after the title it is on.
_STOP = threading.Event()
last_run: dict[str, Any] = {}


async def run_in_thread(cards: dict[str, list[dict[str, Any]]], **options: Any) -> dict[str, Any]:
    """``run`` on a loop of its own in a thread: writing hundreds of pictures to the library's disk must not
    hold up the web server's loop (nothing on G: from the event loop)."""
    import time

    started = time.time()
    summary = await asyncio.to_thread(asyncio.run, run(cards, **options))
    last_run.clear()
    last_run.update(at=started, took=round(time.time() - started), **{k: v for k, v in summary.items() if k != "marked"},
                    marked=len(summary["marked"]))
    return summary


async def keep(cards: Any) -> None:
    """Every day: the automatic poster and thumb of every title, new ones included. ``cards``: an async
    function giving the library's cards with their files and episodes."""
    _STOP.clear()
    try:
        await asyncio.sleep(_FIRST)
        while True:
            try:
                summary = await run_in_thread(await cards())
                if summary["written"]:
                    log.info("artwork: %d pictures written, %d titles without clean art with the title",
                             summary["written"], len(summary["marked"]))
            except Exception as error:
                log.warning("artwork pass failed: %s", error)
            await asyncio.sleep(_EVERY)
    finally:
        _STOP.set()


# -- what Jellyfin shows now ------------------------------------------------------
#
# A slot not chosen here shows the picture Jellyfin fetched itself, which bankai
# never wrote and cannot name by its TMDB address: Jellyfin keeps it as a file of
# its own. So the dialog asks Jellyfin which picture each slot shows now and shows
# that one (through the poster proxy: Jellyfin's pictures need no key).

# Jellyfin's image types by slot; a season's poster is the season's Primary.
_JELLYFIN_TYPES = {"Primary": "poster", "Backdrop": "fanart", "Thumb": "landscape", "Logo": "logo"}


def _jellyfin_items(kind: str, card: dict[str, Any]) -> list[tuple[str, Path]]:
    """Where Jellyfin has the title: (slot, path) pairs, the title's own first ("title"), then
    each season's folder ("season:N"). A show's folder per root; a film's files, the largest first."""
    out: list[tuple[str, Path]] = []
    if kind == "movie":
        for row in sorted(card.get("files") or [], key=lambda row: -int(row.get("size") or 0)):
            if row.get("path"):
                out.append(("title", Path(row["path"])))
        return out
    seasons: list[tuple[str, Path]] = []
    for row in card.get("episodes") or []:
        if not row.get("path") or not row.get("root") or row.get("missing"):
            continue
        parts = Path(row.get("rel_path") or Path(row["path"]).name).parts
        if len(parts) < 2:
            continue
        show = ("title", Path(row["root"]) / parts[0])
        if show not in out:
            out.append(show)
        match = _SEASON_DIR.fullmatch(parts[1]) if len(parts) > 2 else None
        if match:
            season = (f"season:{int(match[1])}", Path(row["root"]) / parts[0] / parts[1])
            if season not in seasons:
                seasons.append(season)
    return out + seasons


async def _jellyfin_now(kind: str, card: dict[str, Any]) -> dict[str, tuple[str, Path | None]]:
    """Each slot's picture in Jellyfin now: (its address, the file it is, as bankai sees it)."""
    from bankai.web import jellyfin

    base = get_settings().jellyfin.url.rstrip("/")
    found: dict[str, tuple[str, Path | None]] = {}
    async with jellyfin._client() as client:
        index = await jellyfin._index(client)
        for slot, path in _jellyfin_items(kind, card):
            item = index.get(str(path))
            if not item or (slot != "title" and slot in found):
                continue
            response = await client.get(f"/Items/{item}/Images")
            response.raise_for_status()
            # Jellyfin shows the lowest index of a type first: a backdrop it fetched before
            # bankai's fanart.jpg stays the one shown.
            for image in sorted(response.json() or [], key=lambda image: image.get("ImageIndex") or 0):
                kind_of = str(image.get("ImageType") or "")
                own = _JELLYFIN_TYPES.get(kind_of)
                target = own if slot == "title" else slot if kind_of == "Primary" else None
                if target is None or target in found:
                    continue
                number = image.get("ImageIndex")
                address = f"{base}/Items/{item}/Images/{kind_of}" + (f"/{number}" if number is not None else "")
                found[target] = (
                    f"{address}?tag={image.get('ImageTag') or ''}&maxWidth=800&quality=80",
                    jellyfin._local(str(image.get("Path") or "")),
                )
    return found


async def with_jellyfin(slots: list[dict[str, Any]], kind: str, card: dict[str, Any]) -> list[dict[str, Any]]:
    """Each slot with ``jellyfin_url``, the picture Jellyfin shows in it now, and ``jellyfin_own``:
    that picture is one Jellyfin fetched, not the one bankai wrote. As they are when Jellyfin is
    not set up or cannot be asked: the dialog works without it."""
    from bankai.web import jellyfin

    if not jellyfin.configured():
        return slots
    try:
        now = await asyncio.wait_for(_jellyfin_now(kind, card), timeout=10)
    except Exception as error:
        log.info("Jellyfin's pictures of %s could not be read: %s", card.get("key"), error)
        return slots
    written = files(kind, card)
    out: list[dict[str, Any]] = []
    for slot in slots:
        picture = now.get(slot["slot"])
        if picture is None:
            out.append(slot)
            continue
        url, path = picture
        mine = {str(item) for item in written.get(slot["slot"], [])}
        out.append({**slot, "jellyfin_url": url, "jellyfin_own": path is None or str(path) not in mine})
    return out


__all__ = [
    "AUTOMATIC",
    "SLOTS",
    "apply",
    "automatic",
    "candidates",
    "choose",
    "chosen",
    "files",
    "found",
    "keep",
    "language_of",
    "load",
    "panel",
    "plan",
    "read",
    "ref",
    "root_languages",
    "run",
    "run_in_thread",
    "seasons",
    "with_jellyfin",
]
