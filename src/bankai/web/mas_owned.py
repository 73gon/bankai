"""What the library has of a film or show, and how a release compares with it: Movies & Shows' review.

The files come from the library index (``library.db``, web/library_index.py), by TMDB id -- never by a folder's
name: "Dune Part One (2021)" and "Star Wars - Episode VI ..." are not what TMDB calls them, and the review
offered those films as if the library had none of them (Dec 2026).

A release is only known by its name and size until it is downloaded, so a comparison is an estimate: the
picture's class, HDR, and the bitrate -- size over running time, weighed by the codec (an HEVC file looks as good
as an H.264 one of 1.7 times its size). "AI upscaled" 2160p is a 1080p picture made larger and counts as one.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any

from bankai.web import direct

# How far a codec's bits go against H.264's.
_WEIGHT = {"hevc": 1.7, "h265": 1.7, "av1": 2.2, "vp9": 1.6, "h264": 1.0, "vc1": 0.8, "mpeg4": 0.7, "mpeg2video": 0.5}
_RANK = {"SD": 0, "720p": 1, "1080p": 2, "2160p": 3}
# H.264-equivalent Mbit/s a film of this class should have at least; SD and 720p are low whatever they have.
LOW = {"1080p": 4.0, "2160p": 8.0}
# From here on a bitrate is a different picture, not a rounding.
MUCH, LITTLE = 1.6, 0.6

_HEVC = re.compile(r"\b(x265|h[ ._]?265|hevc)\b", re.I)
_AV1 = re.compile(r"\bav1\b", re.I)
_VC1 = re.compile(r"\bvc-?1\b", re.I)
_DV = re.compile(r"\b(dv|dovi|dolby[ ._]?vision)\b", re.I)
_HDR = re.compile(r"\bhdr(10)?(\+|plus)?(?![a-z0-9])", re.I)
_UPSCALE = re.compile(r"\b(ai|a\.i)[ ._-]?(up-?scaled?|enhanced|hybrid)\b|\bup-?scaled?\b|\bRIFE\b"
    r"|\b(4k|2160p)[ ._-]?ai\b|\bai[ ._-]?lab\b", re.I)

_KEPT: list[Any] = [None, {}]


def _index() -> Path:
    from bankai.web import library_index

    return library_index.path()


def _german(audio: list[tuple[str | None, str | None]], root: str) -> bool:
    from bankai.web.media import _is_german

    if any(_is_german(lang or None, name or None) for lang, name in audio):
        return True
    # No track says its language (or none was read yet): the folder it was filed into does.
    unnamed = all((lang or "und").casefold() in {"und", "unknown", "mis", "zxx"} and not (name or "").strip() for lang, name in audio)
    return unnamed and direct._language(Path(root)) == "German"


def library() -> dict[tuple[str, int], list[dict[str, Any]]]:
    """Every film's and show's files: ("movie"/"show", TMDB id) -> rows. Kept until the index changes."""
    try:
        db = sqlite3.connect(f"file:{_index()}?mode=ro", uri=True, timeout=30)
    except sqlite3.Error:
        return {}
    try:
        stamp = (str(_index()), db.execute("SELECT value FROM meta WHERE key = 'last_seq'").fetchone())
        if _KEPT[0] == stamp:
            return _KEPT[1]
        audio: dict[str, list[tuple[str | None, str | None]]] = {}
        for path, lang, name in db.execute("SELECT path, lang, name FROM tracks WHERE kind = 'audio'"):
            audio.setdefault(path, []).append((lang, name))
        out: dict[tuple[str, int], list[dict[str, Any]]] = {}
        for row in db.execute(
            "SELECT t.kind, t.tmdb_id, f.path, f.root, f.size, f.duration, f.video_codec, f.width, f.height, f.hdr, "
            "e.season, e.number, e.number_last FROM files f JOIN titles t ON t.id = f.title_id "
            "LEFT JOIN episodes e ON e.id = f.episode_id WHERE t.library != 'anime' AND t.tmdb_id IS NOT NULL"
        ):
            kind, tmdb_id, path, root, size, duration, codec, width, height, hdr, season, number, last = row
            out.setdefault((kind, int(tmdb_id)), []).append({
                "path": path, "root": root or "", "size": size or 0, "duration": duration, "codec": codec,
                "quality": _quality(width, height), "hdr": hdr if hdr and hdr != "SDR" else None,
                "german": _german(audio.get(path) or [], root or ""),
                "languages": sorted({lang for lang, _name in audio.get(path) or [] if lang}),
                "season": season, "episodes": list(range(number, (last or number) + 1)) if number is not None else [],
            })
    except sqlite3.Error:
        return {}
    finally:
        db.close()
    _KEPT[:] = [stamp, out]
    return out


def _quality(width: int | None, height: int | None) -> str | None:
    from bankai.web import mas_library

    return mas_library.quality({"width": width, "height": height})


def rate(size: float | None, seconds: float | None, codec: str | None) -> float | None:
    """A file's bitrate in H.264-equivalent Mbit/s."""
    if not size or not seconds:
        return None
    return round(size * 8 / seconds / 1e6 * _WEIGHT.get(codec or "", 1.0), 1)


def low(quality: str | None, equivalent: float | None) -> bool:
    """Whether a film is worth a better copy: below 1080p, or too few bits for its size."""
    if quality in {"SD", "720p"}:
        return True
    return equivalent is not None and quality in LOW and equivalent < LOW[quality]


def named(title: str) -> dict[str, Any]:
    """What a release's name says of its picture."""
    quality = direct.resolution(title)
    codec = "hevc" if _HEVC.search(title) else "av1" if _AV1.search(title) else "vc1" if _VC1.search(title) else None
    return {
        "quality": quality, "codec": codec or ("hevc" if quality == "2160p" else "h264"),
        "hdr": "DV" if _DV.search(title) else "HDR" if _HDR.search(title) else None,
        "upscaled": bool(_UPSCALE.search(title)),
    }


def _largest(files: list[dict]) -> dict:
    return max(files, key=lambda row: row["size"])


def summary(files: list[dict[str, Any]]) -> dict[str, Any] | None:
    """What the library has, in a line: the film's own file (its largest), or a season's typical one."""
    if not files:
        return None
    main = _largest(files)
    rates = sorted(value for row in files if (value := rate(row["size"], row["duration"], row["codec"])) is not None)
    return {
        "quality": main["quality"], "hdr": main["hdr"], "codec": main["codec"], "size": sum(row["size"] for row in files),
        "files": len(files), "german": sum(row["german"] for row in files), "rate": rates[len(rates) // 2] if rates else None,
        "languages": sorted({lang for row in files for lang in row["languages"]}),
    }


def compare(kind: str, match: dict[str, Any], release: dict[str, Any], held: list[dict[str, Any]]) -> dict[str, Any]:
    """How a release compares with what the library holds of its film, or of its episodes:

    - ``place``: "new" (nothing of it there), "upgrade" (better, or it brings German or missing episodes),
      "owned" (as good or worse than what is there);
    - ``verdict``: "better", "same", "worse", None (not known);
    - ``owned``: what is there (``summary``), ``replaces``: the files a Replace would take the place of;
    - ``missing``: a season's episodes not there in German.
    """
    from bankai.web import mas_releases

    says = named(release["title"])
    out: dict[str, Any] = {"place": "new", "verdict": None, "owned": None, "replaces": [], "missing": None, "upscaled": says["upscaled"]}
    if not held:
        return out
    count = 1
    if kind == "show":
        season, episodes = mas_releases.release_episodes(release)
        if season is None:
            # Several seasons, or none named: it is owned, but not told apart file by file.
            return {**out, "place": "upgrade", "owned": summary(held)}
        listed = int((match.get("seasons") or {}).get(str(season)) or 0)
        files = [row for row in held if row["season"] == season and (episodes is None or episodes & set(row["episodes"]))]
        count = len(episodes) if episodes else listed or max(1, len({e for row in files for e in row["episodes"]}))
        wanted = episodes if episodes is not None else set(range(1, listed + 1))
        german = {e for row in files if row["german"] for e in row["episodes"]}
        out["missing"] = len(wanted - german)
        if not files:
            return out
    else:
        files = held
    # German copies are what a release would replace; only where there are none, the English ones.
    copies = [row for row in files if row["german"]] or files
    if kind == "movie":
        copies = [_largest(copies)]
    out["owned"] = summary(copies)
    out["replaces"] = [row["path"] for row in copies]
    owned = out["owned"]
    lengths = [row["duration"] for row in copies if row["duration"]]
    theirs = rate(release.get("size_bytes"), count * sum(lengths) / len(lengths), says["codec"]) if lengths else None
    out["rate"] = theirs
    out["verdict"] = _verdict(says, theirs, owned)
    adds = not owned["german"] or bool(out["missing"])
    out["place"] = "upgrade" if out["verdict"] == "better" or adds else "owned"
    return out


def _verdict(says: dict[str, Any], theirs: float | None, owned: dict[str, Any]) -> str | None:
    ours = owned["rate"]
    if says["quality"] not in _RANK or owned["quality"] not in _RANK or not theirs or not ours:
        return None
    new = 2 if says["upscaled"] else _RANK[says["quality"]]
    old, times = _RANK[owned["quality"]], theirs / ours
    if new > old:
        # More pixels with far fewer bits is no better picture.
        return "better" if times >= 0.8 else "same"
    if new < old:
        return "worse"
    if says["hdr"] and not owned["hdr"] and not says["upscaled"] and times >= 0.8:
        return "better"
    if owned["hdr"] and not says["hdr"]:
        return "worse"
    return "better" if times >= MUCH else "worse" if times <= LITTLE else "same"


def order(release: dict[str, Any]) -> tuple:
    """Sorts a title's releases, the one to take first: one that can be downloaded, then by its picture."""
    says = named(release["title"])
    state = (release.get("swarm") or {}).get("state")
    seeds = release.get("seeders") or 0
    alive = 0 if state == "dead" or not seeds else 2 if seeds >= 3 else 1
    quality = 2 if says["upscaled"] else _RANK.get(says["quality"] or "", 0)
    return (-alive, -quality, -int(bool(says["hdr"]) and not says["upscaled"]), -min(seeds, 20), -(release.get("size_bytes") or 0), release["title"])


__all__ = ["compare", "library", "low", "named", "order", "rate", "summary"]
