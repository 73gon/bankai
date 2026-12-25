"""NFO files beside films and ordinary shows (Kodi's, read by ZonTV and Jellyfin): what bankai knows of a title,
in its own folder. Anime have theirs from anime_layout.

    <film's folder>/movie.nfo            (a film alone in its folder; else <file>.nfo)
    <show's folder>/tvshow.nfo, Season 01/season.nfo, <episode>.nfo

Everything comes from the library index (``library.db``): the curated genres, the age rating, TMDB's texts in
the folder's language, and when a title was added. What the index does not know is left out; nothing is guessed.

Only what changed is written, whole or not at all. A file that is not bankai's, or that somebody changed since
bankai wrote it, stays as it is: ``mas_nfo.json`` keeps the hash of what was last written at each path.
Written on request so far (``bankai library nfo``), never by a pass; Jellyfin is not told.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from collections.abc import Iterable
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from bankai.atomic import write_json, write_text
from bankai.cli import bgjobs
from bankai.logging import get_logger
from bankai.web import library_index, mas_artwork

log = get_logger(__name__)

# What XML 1.0 cannot hold even escaped.
_FORBIDDEN = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff\ud800-\udfff]")
_CAST = 30


def _tag(name: str, value: object, **attributes: str) -> str:
    if value in (None, "", []):
        return ""
    more = "".join(f' {key}="{val}"' for key, val in attributes.items())
    return f"  <{name}{more}>{escape(_FORBIDDEN.sub('', str(value)))}</{name}>\n"


def _file(root: str, body: str) -> str:
    return f'<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<{root}>\n{body}</{root}>\n'


def _text(texts: dict[str, dict[str, Any]], lang: str, field: str) -> str | None:
    """A text in the folder's language. A plot or tagline there is only in the other one is left out: a reader
    takes what stands here for the folder's language, and asks TMDB for what does not."""
    return (texts.get(lang) or {}).get(field) or None


def _name(texts: dict[str, dict[str, Any]], lang: str) -> str | None:
    """A title: one in the other language is better than none."""
    return _text(texts, lang, "title") or _text(texts, "en" if lang == "de" else "de", "title")


def _title(row: dict[str, Any], texts: dict[str, dict[str, Any]], people: list[dict[str, Any]], lang: str) -> str:
    """What a film's and a show's file have in common."""
    ids = "".join(
        _tag("uniqueid", row.get(f"{name}_id"), type=name, **({"default": "true"} if name == "tmdb" else {}))
        for name in ("tmdb", "imdb", "tvdb")
    )
    body = (
        _tag("title", _name(texts, lang) or row["name"])
        + _tag("originaltitle", row.get("original_title"))
        + _tag("plot", _text(texts, lang, "plot"))
        + _tag("tagline", _text(texts, lang, "tagline"))
        + _tag("year", row.get("year"))
        + _tag("premiered", row.get("release_date"))
        + _tag("runtime", row.get("runtime"))
        + _tag("rating", row.get("rating"))
        + _tag("mpaa", row.get("age_rating"))
        + "".join(_tag("genre", genre) for genre in json.loads(row.get("genres") or "[]"))
        + "".join(_tag("tag", word) for word in json.loads(row.get("keywords") or "[]"))
    )
    if row.get("collection_name"):
        body += f"  <set>\n  {_tag('name', row['collection_name'])}  </set>\n"
    body += ids + _tag("dateadded", row.get("added_at"))
    body += "".join(_tag("director", person["name"]) for person in people if person["role"] == "director")
    body += "".join(_tag("credits", person["name"]) for person in people if person["role"] == "creator")
    for person in [person for person in people if person["role"] == "cast"][:_CAST]:
        body += f"  <actor>\n  {_tag('name', person['name'])}"
        body += f"  {_tag('role', person['character'])}" if person.get("character") else ""
        body += f"  {_tag('tmdbid', person.get('tmdb_person_id'))}" if person.get("tmdb_person_id") else ""
        body += "  </actor>\n"
    return body


def _episode(row: dict[str, Any], texts: dict[str, dict[str, Any]], show: str, lang: str) -> str:
    last = row.get("number_last")
    return _file("episodedetails", (
        _tag("title", _name(texts, lang))
        + _tag("showtitle", show)
        + _tag("season", row["season"])
        + _tag("episode", row["number"])
        + _tag("episodenumberend", last if last and last > row["number"] else None)
        + _tag("plot", _text(texts, lang, "plot"))
        + _tag("aired", row.get("air_date"))
        + _tag("runtime", row.get("runtime"))
        + _tag("dateadded", row.get("added_at"))
    ))


def _by_lang(rows: Iterable[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {row["lang"]: row for row in rows}


def plan(title_id: str) -> dict[Path, str]:
    """The files a film or show should have, and what is in them. Reads the index only, not the drive."""
    db = sqlite3.connect(f"file:{library_index.path()}?mode=ro", uri=True)
    db.row_factory = sqlite3.Row

    def ask(sql: str, *values: Any) -> list[dict[str, Any]]:
        return [dict(row) for row in db.execute(sql, values)]

    try:
        db.execute("BEGIN")  # one state of the index, though a build may write meanwhile
        found = ask("SELECT * FROM titles WHERE id = ? AND library != 'anime'", title_id)
        if not found:
            raise KeyError(title_id)
        row = found[0]
        texts = _by_lang(ask("SELECT * FROM title_text WHERE title_id = ?", title_id))
        people = ask("SELECT * FROM people WHERE title_id = ? ORDER BY ord", title_id)
        files = ask("SELECT path, root, episode_id FROM files WHERE title_id = ? ORDER BY path", title_id)
        out: dict[Path, str] = {}
        if row["kind"] == "movie":
            for file in files:
                video, lang = Path(file["path"]), mas_artwork.language_of(file["root"])
                beside = f"{video.parent}/"
                alone = str(video.parent) != file["root"] and not ask(
                    "SELECT 1 FROM files WHERE substr(path, 1, ?) = ? AND title_id != ? LIMIT 1", len(beside), beside, title_id)
                target = video.parent / "movie.nfo" if alone else video.with_name(video.stem + ".nfo")
                out[target] = _file("movie", _title(row, texts, people, lang))
            return out
        episodes = {item["id"]: item for item in ask("SELECT * FROM episodes WHERE title_id = ?", title_id)}
        seasons = {item["number"]: item for item in ask("SELECT * FROM seasons WHERE title_id = ?", title_id)}
        words: dict[str, list[dict[str, Any]]] = {}
        for item in ask("SELECT t.* FROM episode_text t JOIN episodes e ON e.id = t.episode_id WHERE e.title_id = ?", title_id):
            words.setdefault(item["episode_id"], []).append(item)
        for file in files:
            video, root = Path(file["path"]), Path(file["root"])
            lang = mas_artwork.language_of(root)
            inside = video.relative_to(root).parts
            if len(inside) > 1:
                out[root / inside[0] / "tvshow.nfo"] = _file("tvshow", _title(row, texts, people, lang))
            episode = episodes.get(file["episode_id"])
            if episode is None:
                continue
            show = _name(texts, lang) or row["name"]
            out[video.with_name(video.stem + ".nfo")] = _episode(episode, _by_lang(words.get(episode["id"], [])), show, lang)
            season = seasons.get(episode["season"])
            if season is not None and len(inside) > 2:
                out[video.parent / "season.nfo"] = _file(
                    "season", _tag("title", season.get(f"name_{lang}")) + _tag("seasonnumber", season["number"]))
        return out
    finally:
        db.close()


def _store() -> Path:
    return bgjobs.jobs_root().parent / "mas_nfo.json"


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def write(files: dict[Path, str]) -> dict[str, list[str]]:
    """Write what changed; what is not bankai's (any more) is ``left``."""
    try:
        ours: dict[str, str] = json.loads(_store().read_text(encoding="utf-8"))
    except FileNotFoundError:
        ours = {}
    out: dict[str, list[str]] = {"written": [], "same": [], "left": [], "failed": []}
    try:
        for path, text in files.items():
            key, wanted = str(path), _hash(text.encode("utf-8"))
            try:
                there = _hash(path.read_bytes()) if path.exists() else None
                if there == wanted:
                    out["same"].append(key)
                elif there is not None and there != ours.get(key):
                    out["left"].append(key)
                    continue
                elif not path.parent.is_dir():
                    out["failed"].append(key)  # moved since the index was built: no folder is made for it
                    continue
                else:
                    write_text(path, text)
                    out["written"].append(key)
                ours[key] = wanted
            except OSError as error:
                log.warning("NFO not written: %s: %s", path, error)
                out["failed"].append(key)
    finally:
        write_json(_store(), ours, ensure_ascii=False, indent=0)
    return out


__all__ = ["plan", "write"]
