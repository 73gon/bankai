"""The library doctor: every known problem of the libraries in one list, worst first, per show or film.

Nothing here checks anything anew: the checks run where they always did (the episode check, the track
inventory, the HEVC and missing-episode passes, the fingerprints), and this gathers what they found from the
anime and Movies & Shows library snapshots, the track inventory and ``fingerprints.json``:

- **wrong** files that are not the episode they are filed as, **length** episodes far off their runtime
  (``anime_verify``);
- **unreadable** files ffprobe cannot read (the track inventory);
- **duplicate** the same picture held twice or more (``fingerprints``), **twice** a film, or episodes of a show, with more than one file;
- **unmatched** a show or film with no AniList / TMDB title;
- **missing** missing episodes a release was found for, **upgrade** episodes with a smaller HEVC release;
- **unknown_audio** audio tracks that name no language.

Each title links to its page in its library, where the fix for each problem already is.
"""

from __future__ import annotations

from collections import defaultdict
from pathlib import Path
from typing import Any

# How much each problem weighs: a wrong file is worse than an upgrade not taken.
SEVERITY = {
    "wrong": 3, "unreadable": 3,
    "length": 2, "duplicate": 2, "twice": 2, "unmatched": 2,
    "missing": 1, "upgrade": 1, "unknown_audio": 1,
}
LABELS = {
    "wrong": "Wrong episode", "unreadable": "Unreadable", "length": "Length off", "duplicate": "Duplicate",
    "twice": "Stored twice", "unmatched": "Not matched", "missing": "Missing, found", "upgrade": "HEVC upgrade",
    "unknown_audio": "Audio language unknown",
}


def _plural(count: int, one: str, many: str | None = None) -> str:
    return f"{count} {one if count == 1 else (many or one + 's')}"


def _gb(size: int) -> str:
    return f"{size / 1024**3:.1f} GiB"


class _Titles:
    """The titles of the three libraries, and which one a file belongs to (by its folder below a root)."""

    def __init__(self, anime: list[dict], mas: dict[str, list[dict]], roots: dict[str, list[str]]):
        self.rows: dict[tuple[str, str], dict[str, Any]] = {}
        self.folders: dict[tuple[str, str], tuple[str, str]] = {}
        self.roots = roots
        for card in anime:
            self._add("anime", card, f"/a/library?show={card['key']}")
        for card in mas.get("shows") or []:
            self._add("shows", card, f"/mas/library?show={card['key']}")
        for card in mas.get("movies") or []:
            self._add("movies", card, f"/mas/library?movie={card['key']}")

    def _add(self, scope: str, card: dict, link: str) -> None:
        key = (scope, str(card["key"]))
        self.rows[key] = {
            "scope": scope, "key": card["key"], "title": card.get("title") or card["key"],
            "poster_url": card.get("poster_url"), "link": link, "issues": [],
        }
        for folder in card.get("folders") or [card["key"]]:
            self.folders[(scope, str(folder))] = key

    def of(self, path: str, scope: str | None) -> tuple[str, str] | None:
        for name in [scope] if scope else list(self.roots):
            for root in self.roots.get(name or "", []):
                try:
                    parts = Path(path).relative_to(root).parts
                except ValueError:
                    continue
                folder = parts[0] if len(parts) > 1 else Path(path).stem
                found = self.folders.get((name, folder))
                if found:
                    return found
        return None

    def note(self, key: tuple[str, str] | None, kind: str, count: int, text: str, **extra: Any) -> None:
        if key is None or key not in self.rows or count <= 0:
            return
        self.rows[key]["issues"].append({"kind": kind, "label": LABELS[kind], "severity": SEVERITY[kind],
                                         "count": count, "text": text, **extra})


def report(anime: list[dict], mas: dict[str, list[dict]], inventory: dict[str, dict],
           duplicates: list[dict], roots: dict[str, list[str]]) -> dict[str, Any]:
    """{titles: [{scope, key, title, poster_url, link, issues, score}], counts: {kind: titles}}, worst first."""
    titles = _Titles(anime, mas, roots)

    for card in anime:
        key = ("anime", str(card["key"]))
        n = lambda field: int(card.get(field) or 0)  # noqa: B023, E731
        titles.note(key, "wrong", n("verify_wrong"), f"{_plural(n('verify_wrong'), 'file')} not the episode filed as")
        titles.note(key, "length", n("verify_length"), f"{_plural(n('verify_length'), 'episode')} far off their runtime")
        titles.note(key, "missing", n("missing_available_count"),
                    f"{_plural(n('missing_available_count'), 'missing episode')} with a release found")
        titles.note(key, "upgrade", n("upgrade_available_count"),
                    f"{_plural(n('upgrade_available_count'), 'episode')} with a smaller HEVC release")
        if card.get("unmatched") or card.get("metadata_available") is False:
            titles.note(key, "unmatched", 1, "No AniList entry")

    for scope in ("shows", "movies"):
        for card in mas.get(scope) or []:
            key = (scope, str(card["key"]))
            if not card.get("tmdb_id"):
                titles.note(key, "unmatched", 1, "No TMDB title")
            if scope == "movies" and int(card.get("copies") or 0) > 1:
                titles.note(key, "twice", card["copies"], f"{card['copies']} files of this film")
            elif scope == "shows" and card.get("twice"):
                titles.note(key, "twice", card["twice"], f"{_plural(card['twice'], 'episode')} with more than one file")

    unknown: dict[tuple[str, str], int] = defaultdict(int)
    for path, entry in inventory.items():
        key = titles.of(path, entry.get("scope"))
        if entry.get("unreadable"):
            titles.note(key, "unreadable", 1, f"ffprobe cannot read {Path(path).name}", path=path)
            continue
        unknown[key] += sum(1 for t in entry.get("tracks") or [] if t.get("kind") == "audio" and t.get("lang") in {None, "", "und"})
    for key, count in unknown.items():
        titles.note(key, "unknown_audio", count, f"{_plural(count, 'audio track')} naming no language")

    held: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for group in duplicates:
        for key in {titles.of(row["path"], None) for row in group["files"]}:
            held[key].append(group)
    for key, groups in held.items():
        spare = sum(int(group["spare_bytes"]) for group in groups)
        titles.note(key, "duplicate", len(groups), f"{_plural(len(groups), 'picture')} held twice or more: {_gb(spare)} to free",
                    groups=[[row["path"] for row in group["files"]] for group in groups])

    out = []
    for row in titles.rows.values():
        if not row["issues"]:
            continue
        row["issues"].sort(key=lambda issue: (-issue["severity"], issue["kind"]))
        row["score"] = sum(issue["severity"] * min(issue["count"], 10) for issue in row["issues"])
        out.append(row)
    out.sort(key=lambda row: (-max(i["severity"] for i in row["issues"]), -row["score"], row["title"].casefold()))
    counts: dict[str, int] = defaultdict(int)
    for row in out:
        for kind in {issue["kind"] for issue in row["issues"]}:
            counts[kind] += 1
    return {"titles": out, "counts": dict(counts), "labels": LABELS, "severity": SEVERITY}
