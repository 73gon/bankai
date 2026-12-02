"""Track names: every audio and subtitle track named in its own language, the extras nobody here uses taken out.

The foundation the players build on (ZonTV labels each track in its viewer's language from these): a track is
named by its language as that language writes itself -- "Deutsch", "English", "日本語", "Français" -- plus one
short tag where it is something else than the language's main track: "[Original]" (an anime's Japanese audio),
"(Forced)", "(Signs & Songs)". Release-group and codec words ("[Erai-raws]_AAC_CR", "DSNP_English", "AAC 2.0 @
192 kbps", "Deutsche Synchronisation (2.0 Opus) [GER BD]") go.

Taken out (through the Tracks removal queue, lossless): commentary (audio and subtitles), audio description, and
subtitles for the hearing impaired (SDH / CC) -- each only while another track of its kind and language stays: a
language never loses its last dub or its last subtitle (a Netflix rip's English is often SDH alone; it stays,
named plainly).

Renaming is done in place by mkvpropedit (the file's header only; seconds a file), its mtime + 1 s so Jellyfin
reads the tracks again. Files hard-linked to a seeding torrent, changed in the last hour, or being written by
another pass wait (``track_cleanup.held``). Paced: Jellyfin re-reading a file extracts its subtitles and fonts
again onto C:, so a few hundred files a day, the newest first (a download is named within the hour).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from bankai.logging import get_logger

log = get_logger(__name__)

# Files renamed, and files whose extras are queued for removal, a day at most.
RENAMES_PER_DAY = 300
REMOVALS_PER_DAY = 150

_LOCK = threading.Lock()

# Each language as it writes itself (ISO 639-2, as ffprobe and mkvmerge tag tracks).
ENDONYMS = {
    "ger": "Deutsch", "deu": "Deutsch", "eng": "English", "jpn": "日本語", "fre": "Français", "fra": "Français",
    "spa": "Español", "ita": "Italiano", "por": "Português", "rus": "Русский", "chi": "中文", "zho": "中文",
    "kor": "한국어", "ara": "العربية", "tur": "Türkçe", "pol": "Polski", "dut": "Nederlands", "nld": "Nederlands",
    "swe": "Svenska", "nor": "Norsk", "nob": "Norsk", "dan": "Dansk", "fin": "Suomi", "hin": "हिन्दी", "tha": "ไทย",
    "vie": "Tiếng Việt", "ind": "Bahasa Indonesia", "may": "Bahasa Melayu", "msa": "Bahasa Melayu",
    "cze": "Čeština", "ces": "Čeština", "hun": "Magyar", "gre": "Ελληνικά", "ell": "Ελληνικά", "heb": "עברית",
    "ukr": "Українська", "rum": "Română", "ron": "Română", "bul": "Български", "hrv": "Hrvatski", "srp": "Српски",
    "slo": "Slovenčina", "slk": "Slovenčina", "slv": "Slovenščina", "est": "Eesti", "lav": "Latviešu",
    "lit": "Lietuvių", "ice": "Íslenska", "isl": "Íslenska", "cat": "Català", "baq": "Euskara", "eus": "Euskara",
    "glg": "Galego", "fil": "Filipino", "tam": "தமிழ்", "tel": "తెలుగు", "mal": "മലയാളം", "kan": "ಕನ್ನಡ",
    "ben": "বাংলা", "per": "فارسی", "fas": "فارسی", "urd": "اردو",
}

# A regional variant the name says, kept after the language: "Español (Latinoamérica)".
_REGIONS = [
    (r"latin|latam|es-419|\(LA\)|latino", "spa", "Latinoamérica"),
    (r"spain|españa|castilian|es-ES|\(ES\)", "spa", "España"),
    (r"brazil|brasil|pt-BR", "por", "Brasil"),
    (r"portugal|pt-PT|european", "por", "Portugal"),
    (r"canad|fr-CA|québ|queb", "fre", "Canada"),
    (r"tradition|繁|zh-Hant|zh-TW|taiwan|hong ?kong|cantonese|粤|粵", "chi", "繁體"),
    (r"simplif|简|zh-Hans|zh-CN|mainland|mandarin", "chi", "简体"),
]

_COMMENTARY = re.compile(r"comment|kommentar", re.I)
_DESCRIPTION = re.compile(r"audio ?desc|audiodeskription|h[öo]rfilm|descriptive|visually|\bAD\b", re.I)
_HEARING = re.compile(r"\bSDH\b|\bCC\b|caption|hearing|h[öo]rgesch", re.I)
_SIGNS = re.compile(r"sign|song|lieder|schilder", re.I)
_FORCED = re.compile(r"forced|erzwungen", re.I)


def _lang(track: dict) -> str:
    return str(track.get("lang") or "und").casefold()


def role(track: dict) -> str:
    """What a track is: commentary, description (audio), hearing (subtitles), signs, forced, or main."""
    name = str(track.get("name") or "")
    if _COMMENTARY.search(name):
        return "commentary"
    if track.get("kind") == "audio":
        return "description" if _DESCRIPTION.search(name) else "main"
    if _HEARING.search(name):
        return "hearing"
    if _SIGNS.search(name):
        return "signs"
    if track.get("forced") or _FORCED.search(name):
        return "forced"
    return "main"


def unwanted(entry: dict) -> list[tuple[str, int]]:
    """The (kind, place among the file's tracks of that kind, from 1) to take out: commentary, audio description,
    SDH -- while a main track of the same kind and language stays (a language keeps its last dub and subtitle),
    and never the file's last audio track."""
    out: list[tuple[str, int]] = []
    for kind, extras in (("audio", {"commentary", "description"}), ("subtitles", {"commentary", "hearing"})):
        tracks = [track for track in entry.get("tracks") or [] if track.get("kind") == kind]
        roles = [role(track) for track in tracks]
        for index, (track, what) in enumerate(zip(tracks, roles), 1):
            if what not in extras:
                continue
            others = [o for o, r in zip(tracks, roles) if o is not track and _lang(o) == _lang(track) and r not in extras]
            # A subtitle needs a full one beside it: forced and signs & songs alone are not a language's subtitles.
            if kind == "subtitles":
                others = [o for o in others if role(o) == "main"]
            if others:
                out.append((kind, index))
    audio = [track for track in entry.get("tracks") or [] if track.get("kind") == "audio"]
    if sum(1 for kind, _ in out if kind == "audio") >= len(audio):
        out = [item for item in out if item[0] != "audio"]
    return out


def _region(track: dict) -> str | None:
    name = str(track.get("name") or "")
    for pattern, lang, region in _REGIONS:
        if _lang(track) in {lang, {"chi": "zho", "fre": "fra"}.get(lang, lang)} and re.search(pattern, name, re.I):
            return region
    return None


def wanted_name(track: dict, scope: str) -> str | None:
    """The name a track should have; None when its language is not known (the Tracks page's Unknown list)."""
    base = ENDONYMS.get(_lang(track))
    if base is None:
        return None
    region = _region(track)
    name = f"{base} ({region})" if region else base
    what = role(track)
    if track.get("kind") == "audio":
        # An anime's Japanese is its original sound; other libraries do not say which is (TMDB would).
        return f"{name} [Original]" if scope == "anime" and _lang(track) == "jpn" else name
    if what == "signs":
        return f"{name} (Signs & Songs)"
    if what == "forced":
        return f"{name} (Forced)"
    return name  # full, and SDH kept as a language's only subtitle: plainly its language


def renames(entry: dict, scope: str) -> list[tuple[str, int, str, bool]]:
    """(kind, place among its kind, new name, forced) for each track of a file whose name is not what it should be."""
    out = []
    for kind in ("audio", "subtitles"):
        tracks = [track for track in entry.get("tracks") or [] if track.get("kind") == kind]
        for index, track in enumerate(tracks, 1):
            name = wanted_name(track, scope)
            if name is None or role(track) in {"commentary", "description"} or (kind == "subtitles" and role(track) == "commentary"):
                continue
            forced = kind == "subtitles" and role(track) in {"forced", "signs"}
            if name != (track.get("name") or "") or (forced and not track.get("forced")):
                out.append((kind, index, name, forced))
    return out


# -- pacing ---------------------------------------------------------------------------------------------


def _store() -> Path:
    from bankai.cli import bgjobs

    return bgjobs.jobs_root().parent / "track_names.json"


def _today() -> dict[str, Any]:
    try:
        data = json.loads(_store().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    day = time.strftime("%Y-%m-%d")
    if data.get("day") != day:
        data = {"day": day, "renamed": 0, "queued": 0, "skipped": data.get("skipped") or {}}
    return data


def _save(data: dict[str, Any]) -> None:
    path = _store()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


_LEFT: dict[str, Any] = {}


def status() -> dict[str, Any]:
    """Today's counts, and what is left in the library."""
    from bankai.web import track_cleanup

    inventory = track_cleanup.load_inventory()
    # Counted again only when the inventory changed: over 8,000 files it is a second's work.
    key = track_cleanup._stamp("track_inventory.json")
    if _LEFT.get("key") != key:
        _LEFT.update(
            key=key,
            names=sum(1 for path, entry in inventory.items() if path.casefold().endswith(".mkv") and renames(entry, entry.get("scope") or "")),
            extras=sum(1 for entry in inventory.values() if unwanted(entry)),
        )
    left_names, left_extras = _LEFT["names"], _LEFT["extras"]
    with _LOCK:
        today = _today()
    return {**today, "files_to_rename": left_names, "files_with_extras": left_extras,
            "renames_per_day": RENAMES_PER_DAY, "removals_per_day": REMOVALS_PER_DAY}


# -- the extras out (through Tracks) ---------------------------------------------------------------------


def queue_extras() -> int:
    """Queue the next files' commentary, audio description and SDH for removal (Tracks does it, one file at a
    time, checked), newest files first, as many files as today's budget leaves. Returns how many files."""
    from bankai.web import track_cleanup

    with _LOCK:
        today = _today()
        room = REMOVALS_PER_DAY - int(today["queued"])
    if room <= 0:
        return 0
    queued = track_cleanup.removals()
    inventory = track_cleanup.load_inventory()
    files = sorted(inventory.items(), key=lambda item: -float(item[1].get("mtime") or 0))
    items: list[dict[str, Any]] = []
    taken = 0
    for path, entry in files:
        if taken >= room:
            break
        picks = [(kind, place) for kind, place in unwanted(entry) if place not in set((queued.get(path) or {}).get(kind) or [])]
        if not picks:
            continue
        items += [{"path": path, "kind": kind, "position": place} for kind, place in picks]
        taken += 1
    if not items:
        return 0
    track_cleanup.remove_tracks(items)
    with _LOCK:
        today = _today()
        today["queued"] = int(today["queued"]) + taken
        _save(today)
    log.info("track names: commentary, audio description and SDH of %d file(s) queued for removal", taken)
    return taken


# -- renaming ---------------------------------------------------------------------------------------------


def _mkv_tracks(path: Path, *, video: bool = False) -> dict[str, list[dict]]:
    out = subprocess.run(["mkvmerge", "-J", str(path)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
    info = json.loads(out.stdout or "{}")
    by_kind: dict[str, list[dict]] = {"audio": [], "subtitles": [], **({"video": []} if video else {})}
    for track in info.get("tracks") or []:
        if track.get("type") in by_kind:
            by_kind[track["type"]].append(track)
    return by_kind


def rename_file(path: Path, scope: str, entry: dict) -> dict[str, Any] | None:
    """Name one file's tracks as they should be called, in place. None when nothing changed."""
    from bankai.web import track_cleanup

    changes = renames(entry, scope)
    if not changes:
        return None
    stat = path.stat()
    # The file as it is now must be the one the inventory read: the same tracks of each kind, in the same languages.
    actual = _mkv_tracks(path)
    for kind in ("audio", "subtitles"):
        listed = [track for track in entry.get("tracks") or [] if track.get("kind") == kind]
        if len(actual[kind]) != len(listed):
            track_cleanup.note(path, scope)
            return {"path": str(path), "skipped": "its tracks changed since they were read"}
    args = ["mkvpropedit", str(path)]
    # The picture's name says the release, nothing a player shows: "[Erai-raws]_CR_HEVC" -- cleared.
    for index, track in enumerate(_mkv_tracks(path, video=True)["video"], 1):
        if (track.get("properties") or {}).get("track_name"):
            args += ["--edit", f"track:v{index}", "--delete", "name"]
    for kind, index, name, forced in changes:
        args += ["--edit", f"track:{'a' if kind == 'audio' else 's'}{index}", "--set", f"name={name}"]
        if forced:
            args += ["--set", "flag-forced=1"]
    done = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    if done.returncode not in (0, 1):  # 1: warnings
        raise RuntimeError((done.stdout + done.stderr).strip()[-400:] or f"mkvpropedit exited {done.returncode}")
    # Jellyfin reads a file's tracks again when its time moves; recency order stays.
    os.utime(path, (stat.st_atime, stat.st_mtime + 1))
    track_cleanup.note(path, scope)
    return {"path": str(path), "renamed": len(changes)}


def _busy() -> set[str]:
    """Files another pass is writing now: encoded, given browser audio."""
    from bankai.web import browser_audio, encode_library

    return {str(p) for p in (encode_library.current_progress().get("path"), browser_audio.current_progress().get("path")) if p}


def rename_next() -> dict[str, Any] | None:
    """Rename the next file's tracks, newest first, while today's budget lasts; None when there is none to do."""
    from bankai.web import track_cleanup

    with _LOCK:
        today = _today()
    if int(today["renamed"]) >= RENAMES_PER_DAY:
        return None
    pending = track_cleanup.removals()
    skipped = today.get("skipped") or {}
    inventory = track_cleanup.load_inventory()
    for path, entry in sorted(inventory.items(), key=lambda item: -float(item[1].get("mtime") or 0)):
        if not path.casefold().endswith(".mkv") or entry.get("unreadable") or path in pending or unwanted(entry):
            # Its extras out first: renamed, an "SDH" track would read "English" and no longer be told apart.
            continue
        if skipped.get(path) == entry.get("size"):
            continue
        scope = entry.get("scope") or ""
        if not renames(entry, scope):
            continue
        file = Path(path)
        if track_cleanup.held(file) or path in _busy():
            continue
        try:
            result = rename_file(file, scope, entry)
        except Exception as exc:  # noqa: BLE001 -- tried again tomorrow, the others go on
            log.warning("track names: %s not renamed: %s", file.name, exc)
            result = {"path": path, "skipped": str(exc)}
        with _LOCK:
            today = _today()
            if result and result.get("renamed"):
                today["renamed"] = int(today["renamed"]) + 1
            elif result and result.get("skipped"):
                today.setdefault("skipped", {})[path] = entry.get("size")
            _save(today)
        if result and result.get("renamed"):
            log.info("track names: %s -- %d track(s) renamed", file.name, result["renamed"])
        return result
    return None


__all__ = ["ENDONYMS", "queue_extras", "rename_file", "rename_next", "renames", "role", "status", "unwanted", "wanted_name"]
