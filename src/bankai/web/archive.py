"""Every torrent bankai downloaded, kept for good: what to fetch again when a drive dies, or a newer copy disappoints.

``archive.db`` in the state directory. An entry is one torrent (its info hash): what it was (film, show, anime,
manga), which episodes, its name, size, magnet and when. Nothing here is overwritten or removed by a replacement:
the newer torrent is another entry, and which one the library's files come from is worked out when it is asked
(``view``): newest first, each episode belongs to the newest download that brought it ("in use"); a download whose
episodes all belong to newer ones is "earlier"; one whose title is no longer in the library is "gone".

- ``record`` is called as a direct download is filed; ``collect`` (a pass) takes the rest from the job records and
  the anime release table, and the first time everything they still know.
- The ``.torrent`` itself is kept as qBittorrent removes one (``archive_torrents/<hash>.torrent``): it needs no
  swarm to start, a bare magnet does. A private tracker's carries the user's passkey: 0600, and never in a backup.
- ``alternatives``: the other releases found of a title that was downloaded -- more ways back.
- ``substitute`` entries: a release of about the same kind for a title whose own torrent is not known, or dead.
- ``check``: whether each torrent still has seeds, about once a month.
- A backup (``export``) is one zip: the list as JSON and CSV, and the public .torrent files.

It is a list of what to download again, not a copy of the films: a torrent nobody seeds is gone.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import sqlite3
import time
import zipfile
from collections import defaultdict
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from bankai.cli import bgjobs
from bankai.logging import get_logger

log = get_logger(__name__)

KINDS = ("movie", "show", "anime", "manga")
DAY = 86400.0
CHECK_AGAIN = {"alive": 30 * DAY, "unsure": 3 * DAY, "dead": 21 * DAY, None: 0.0}
CHECKS_PER_PASS = 24
CHECKS_KEPT = 6
BACKUP_EVERY = 7 * DAY
BACKUPS_KEPT = 8
_BACKUP_NAME = re.compile(r"bankai-archive-\d{4}-\d{2}-\d{2}\.zip")
_HASH = re.compile(r"[0-9a-f]{40}")

SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT, year INTEGER,
    tmdb_id INTEGER, anilist_id INTEGER, covers TEXT NOT NULL DEFAULT '[]', release TEXT, magnet TEXT, size INTEGER,
    info_url TEXT, private INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'download',
    at REAL, current_at REAL, checks TEXT, seeds_state TEXT, seeds INTEGER, checked_at REAL);
CREATE TABLE IF NOT EXISTS alternatives (
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, tmdb_id INTEGER, anilist_id INTEGER, release TEXT, magnet TEXT,
    size INTEGER, seeders INTEGER, info_url TEXT, seen_at REAL);
CREATE INDEX IF NOT EXISTS alternatives_title ON alternatives (kind, tmdb_id, anilist_id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""


def path() -> Path:
    return bgjobs.jobs_root().parent / "archive.db"


def torrents_dir() -> Path:
    return bgjobs.jobs_root().parent / "archive_torrents"


@contextmanager
def _open() -> Iterator[sqlite3.Connection]:
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(target, timeout=60)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript(SCHEMA)
        with db:
            yield db
    finally:
        db.close()


def _meta(db: sqlite3.Connection, key: str) -> str | None:
    row = db.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row[0] if row else None


def _set_meta(db: sqlite3.Connection, key: str, value: object) -> None:
    db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, str(value)))


# -- .torrent files ----------------------------------------------------------------------------------


def kept_torrent(info_hash: str | None) -> bytes | None:
    if not info_hash or not _HASH.fullmatch(info_hash.casefold()):
        return None
    try:
        return (torrents_dir() / f"{info_hash.casefold()}.torrent").read_bytes()
    except OSError:
        return None


def keep_torrent(data: bytes) -> str | None:
    """Keep a .torrent by its info hash; the hash."""
    from bankai.torrent import uploads

    try:
        found = str(uploads.read(data)["info_hash"]).casefold()
    except uploads.TorrentFileError:
        return None
    folder = torrents_dir()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{found}.torrent"
    if not target.exists():
        temp = target.with_suffix(f".{os.getpid()}.part")
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
            handle.write(data)
        os.replace(temp, target)
    return found


def _public_magnet(info_hash: str, name: str, data: bytes | None = None) -> str:
    """A magnet with the trackers its .torrent names (a public one's)."""
    from urllib.parse import quote

    from bankai.torrent import uploads

    out = uploads.magnet(info_hash, name)
    if data:
        meta = uploads.bdecode(data)
        tiers = [[meta.get(b"announce")], *(meta.get(b"announce-list") or [])]
        trackers = [url.decode("utf-8", "replace") for tier in tiers if isinstance(tier, list) for url in tier if isinstance(url, bytes)]
        out += "".join(f"&tr={quote(url, safe='')}" for url in list(dict.fromkeys(trackers))[:12])
    return out


# -- writing ---------------------------------------------------------------------------------------------


def _clean(row: dict[str, Any]) -> dict[str, Any] | None:
    """An entry as it is stored: only a real magnet (an indexer's link carries an API key)."""
    found = str(row.get("hash") or "").casefold()
    if not _HASH.fullmatch(found) or row.get("kind") not in KINDS:
        return None
    magnet = str(row.get("magnet") or "")
    private = bool(row.get("private"))
    if private or not magnet.casefold().startswith("magnet:"):
        magnet = ""
    url = str(row.get("info_url") or "")
    if not url.startswith(("http://", "https://")) or "apikey" in url.casefold() or "127.0.0.1" in url:
        url = ""
    return {
        "hash": found, "kind": row["kind"], "title": row.get("title"), "year": row.get("year"), "tmdb_id": row.get("tmdb_id"),
        "anilist_id": row.get("anilist_id"), "covers": json.dumps(sorted(set(row.get("covers") or []))),
        "release": row.get("release"), "magnet": magnet or None, "size": row.get("size") or None, "info_url": url or None,
        "private": int(private), "source": row.get("source") or "download", "at": float(row.get("at") or time.time()),
    }


def _write(db: sqlite3.Connection, raw: dict[str, Any], *, again: bool = False) -> bool:
    row = _clean(raw)
    if row is None:
        return False
    old = db.execute("SELECT * FROM entries WHERE hash = ?", (row["hash"],)).fetchone()
    if old is None:
        row["current_at"] = row["at"]
        names = list(row)
        db.execute(f"INSERT INTO entries ({','.join(names)}) VALUES ({','.join('?' * len(names))})", [row[name] for name in names])
        return True
    changes = {name: row[name] for name in ("title", "year", "tmdb_id", "anilist_id", "release", "magnet", "size", "info_url")
               if row[name] and not old[name]}
    covers = sorted(set(json.loads(old["covers"])) | set(json.loads(row["covers"])))
    if covers != json.loads(old["covers"]):
        changes["covers"] = json.dumps(covers)
    if row["private"] and not old["private"]:
        changes.update(private=1, magnet=None)
    if old["source"] != "download" and row["source"] == "download":
        # A substitute that was downloaded is a download like any other from now on.
        changes.update(source="download", at=row["at"], current_at=row["at"])
    elif again:
        changes["current_at"] = row["at"]
    if changes:
        db.execute(f"UPDATE entries SET {','.join(f'{name} = ?' for name in changes)} WHERE hash = ?", [*changes.values(), row["hash"]])
    return False


def record(**row: Any) -> None:
    """A download was filed now (again, maybe): it is what the library has of its episodes."""
    with _open() as db:
        _write(db, {**row, "at": time.time()}, again=True)


def back_in_use_before(release: str) -> None:
    """The file ``release`` had replaced was put back (web.kept_files): the title's newest other download is what the
    library has again."""
    with _open() as db:
        newer = db.execute("SELECT * FROM entries WHERE release = ? AND source = 'download' ORDER BY current_at DESC", (release,)).fetchone()
        if newer is None:
            return
        mine = set(json.loads(newer["covers"]))
        for row in db.execute(
            "SELECT * FROM entries WHERE kind = ? AND tmdb_id = ? AND source = 'download' AND id != ? ORDER BY current_at DESC",
            (newer["kind"], newer["tmdb_id"], newer["id"]),
        ).fetchall():
            theirs = set(json.loads(row["covers"]))
            if theirs & mine or any(code.endswith("*") and any(one.startswith(code[:-1]) for one in mine) for code in theirs):
                db.execute("UPDATE entries SET current_at = ? WHERE id = ?", (time.time(), row["id"]))
                return
        # Its own torrent is not known: then the library's file is of none here.
        db.execute("UPDATE entries SET covers = '[]' WHERE id = ?", (newer["id"],))


# -- what the library holds ---------------------------------------------------------------------------------


class Library:
    """The library's titles and what of each is there, by the codes entries cover: "m" a film, "S01E02" a show's
    episode, "<AniList id>:<episode>" an anime's."""

    def __init__(self) -> None:
        from bankai.web import library_index

        self.titles: dict[str, dict[str, Any]] = {}
        self.held: dict[str, set[str]] = defaultdict(set)
        self.of_tmdb: dict[tuple[str, int], str] = {}
        self.of_entry: dict[int, str] = {}
        self.of_name: dict[tuple[str, str], list[str]] = defaultdict(list)
        self.of_path: dict[str, tuple[str, str]] = {}
        self.sizes: dict[str, int] = {}
        # An anime episode's code as the library numbers it: "140960:3" -> "S01E03".
        self.numbered: dict[str, str] = {}
        try:
            db = sqlite3.connect(f"file:{library_index.path()}?mode=ro", uri=True, timeout=30)
        except sqlite3.Error:
            return
        try:
            for ident, kind, library, name, year, tmdb_id, tmdb_kind, anilist_ids, folders in db.execute(
                "SELECT id, kind, library, name, year, tmdb_id, tmdb_kind, anilist_ids, folders FROM titles"
            ):
                mine = "anime" if library == "anime" else kind
                self.titles[ident] = {"id": ident, "kind": mine, "name": name, "year": year, "tmdb_id": tmdb_id, "tmdb_kind": tmdb_kind}
                if mine != "anime" and tmdb_id:
                    self.of_tmdb[(kind, int(tmdb_id))] = ident
                for aid in json.loads(anilist_ids or "[]"):
                    self.of_entry[int(aid)] = ident
                for label in {name, *(re.sub(r"\s*\(\d{4}\)\s*$", "", folder) for folder in json.loads(folders or "[]"))}:
                    self.of_name[(mine, _plain(label))].append(ident)
            for file, size, title_id, season, number, last, aid, episode in db.execute(
                "SELECT f.path, f.size, f.title_id, e.season, e.number, e.number_last, e.anilist_id, e.anilist_episode "
                "FROM files f LEFT JOIN episodes e ON e.id = f.episode_id"
            ):
                code = f"{aid}:{episode}" if aid is not None else "m" if season is None else f"S{season:02d}E{number:02d}"
                self.of_path[file] = (title_id, code)
                self.sizes[file] = size or 0
                if aid is not None:
                    self.numbered[code] = f"S{season:02d}E{number:02d}"
                self.held[title_id].add(code)
                if aid is None and season is not None:
                    self.held[title_id] |= {f"S{season:02d}E{one:02d}" for one in range(number, (last or number) + 1)}
        except sqlite3.Error as error:
            log.info("archive: the library index could not be read: %s", error)
        finally:
            db.close()

    def title_of(self, row: Any) -> str | None:
        if row["kind"] == "anime":
            return self.of_entry.get(int(row["anilist_id"])) if row["anilist_id"] else None
        if row["tmdb_id"]:
            return self.of_tmdb.get((row["kind"], int(row["tmdb_id"])))
        found = self.of_name.get((row["kind"], _plain(row["title"] or ""))) or []
        dated = [ident for ident in found if not row["year"] or self.titles[ident]["year"] in (None, row["year"])]
        return dated[0] if len(dated) == 1 else None

    def effective(self, title_id: str | None, covers: list[str]) -> set[str]:
        """The held codes an entry covers; "S04*" a whole season, "123:*" a whole AniList entry."""
        held = self.held.get(title_id or "", set())
        out = {code for code in covers if code in held}
        for code in covers:
            if code.endswith("*"):
                out |= {one for one in held if one.startswith(code[:-1])}
        return out


def _plain(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", name.casefold())


# -- collecting ----------------------------------------------------------------------------------------------

# When it was downloaded is not known any more.
_UNDATED = 1.0
_VIDEO_IN_LOG = re.compile(r'"(/[^"\n]+\.(?:mkv|mp4|avi|m4v|ts))"', re.I)


def _direct_job(job: dict[str, Any], folder: Path, library: Library) -> dict[str, Any] | None:
    """A finished direct download's entry, from its record and the end of its log."""
    from bankai.torrent import swarm
    from bankai.web import direct

    args = [str(arg) for arg in job.get("args") or []]

    def value(option: str) -> str | None:
        return bgjobs.argument_value(args, option)

    found = value("--info-hash") or job.get("torrent_hash") or swarm.info_hash({"magnet_uri": value("--magnet-uri")})
    kind = value("--kind")
    if not found or kind not in ("movie", "show"):
        return None
    paths = [str(job.get("final_path") or "")]
    try:
        with (folder / "log").open("rb") as handle:
            handle.seek(0, os.SEEK_END)
            handle.seek(max(0, handle.tell() - 60_000))
            paths += _VIDEO_IN_LOG.findall(handle.read().decode("utf-8", "replace"))
    except OSError:
        pass
    title_id = next((library.of_path[name][0] for name in paths if name in library.of_path), None)
    held = library.titles.get(title_id or "") or {}
    covers = ["m"]
    if kind == "show":
        covers = []
        for name in paths:
            numbers = direct.file_episode(Path(name).name) if name else None
            if numbers:
                covers += [f"S{numbers[0]:02d}E{one:02d}" for one in range(numbers[1], (numbers[2] or numbers[1]) + 1)]
        if len(covers) < 2:
            covers += [code for code in (value("--episodes") or "").split(",") if code]
        if len(set(covers)) < 2 and value("--season") and not value("--episodes"):
            covers.append(f"S{int(str(value('--season'))):02d}*")
    year = value("--year")
    return {
        "hash": found, "kind": kind, "title": value("--title"), "year": int(year) if year and year.isdigit() else held.get("year"),
        "tmdb_id": value("--tmdb-id") or held.get("tmdb_id") or value("--follow"), "covers": covers, "release": value("--release-title"),
        "magnet": value("--magnet-uri"), "info_url": value("--info-url"), "at": job.get("finished_at"),
        # The torrent's is not in the record: what the library has of it.
        "size": sum(library.sizes.get(name, 0) for name in set(paths)),
        "private": swarm.private({"info_hash": found, "info_url": value("--info-url"), "download_url": value("--download-url")}),
    }


def _anime_releases(since: float) -> Iterable[dict[str, Any]]:
    """The anime automation's finished releases, and the German dubs'. Not its "replaced" ones: a batch was taken
    instead of those before they were downloaded."""
    from bankai.metadata import anilist
    from bankai.torrent import swarm
    from bankai.web import anime, erai

    table, mappings = anilist.cached_index(), erai._load_mappings()
    for found, row in (erai.state_for_reading().get("releases") or {}).items():
        if row.get("status") != "done" or not row.get("title") or float(row.get("updated_at") or 0) < since:
            continue
        args = [str(arg) for arg in row.get("args") or []]
        covers, aid = [], row.get("anilist_id")
        for option in ("--episode-map", "--file-map"):
            for index, arg in enumerate(args[:-1]):
                match = re.search(r"=(\d+):(\d+)$", args[index + 1]) if arg == option else None
                if match:
                    covers.append(f"{match[1]}:{match[2]}")
                    aid = aid or int(match[1])
        if not aid:
            # Before releases were kept with their AniList entry: by the name, as the automation reads it.
            match = anime.anilist_match(row["title"], table=table, mappings=mappings) or {}
            aid, row = match.get("anilist_id"), {**row, "episode": match.get("episode")}
        if not covers and aid:
            # A batch is kept under its first episode: its name says how far it goes ("01 ~ 12").
            span = erai._release_range(row["title"])
            if span and span[1] >= erai.SEASON_PACK_LAST - 1:
                covers = [f"{int(aid)}:*"]
            elif span and span[1] > span[0]:
                offset = int(row["episode"]) - span[0] if row.get("episode") is not None else 0
                covers = [f"{int(aid)}:{number + offset}" for number in range(span[0], span[1] + 1)]
            else:
                covers = [f"{int(aid)}:{int(row['episode'])}" if row.get("episode") is not None else f"{int(aid)}:*"]
        entry = row.get("entry") if isinstance(row.get("entry"), dict) else {}
        link = bgjobs.argument_value(args, "--detail-url") or entry.get("detail_url")
        yield {
            "hash": found, "kind": "anime", "title": row.get("display_title") or None, "anilist_id": aid, "covers": covers,
            "release": row["title"], "magnet": bgjobs.argument_value(args, "--magnet-uri") or entry.get("magnet_uri"),
            "size": row.get("size_bytes"), "info_url": link, "at": row.get("updated_at") or _UNDATED,
            "private": swarm.private({"info_hash": found, "info_url": link, "torrent_url": bgjobs.argument_value(args, "--torrent-url")}),
        }


def _manga_releases(since: float) -> Iterable[dict[str, Any]]:
    from bankai.web import manga_releases

    rows = manga_releases._read().get("releases") or {}
    for row in rows.values() if isinstance(rows, dict) else rows:
        entry = row.get("entry") or {}
        if row.get("status") == "done" and entry.get("info_hash") and float(row.get("updated_at") or 0) >= since:
            yield {"hash": entry["info_hash"], "kind": "manga", "anilist_id": row.get("anilist_id"), "release": entry.get("title"),
                   "magnet": entry.get("magnet_uri"), "size": entry.get("size_bytes"), "info_url": entry.get("detail_url"),
                   "at": row.get("updated_at")}


def _alternatives(db: sqlite3.Connection) -> int:
    """The releases found of titles that were downloaded, whatever became of them in the reviews."""
    from bankai.torrent import swarm
    from bankai.web import anime_german, mas_releases

    mine = {(row["kind"], row["tmdb_id"]) for row in db.execute("SELECT DISTINCT kind, tmdb_id FROM entries WHERE tmdb_id IS NOT NULL")}
    entries = {row[0] for row in db.execute("SELECT DISTINCT anilist_id FROM entries WHERE kind = 'anime' AND anilist_id IS NOT NULL")}
    known = {row[0] for row in db.execute("SELECT hash FROM entries")}
    data = mas_releases.load()
    rows = []
    for row in data["releases"].values():
        match = data["matches"].get(row.get("key") or "")
        if match and row.get("status") == "review" and (row["kind"], match["tmdb_id"]) in mine:
            rows.append((row["kind"], match["tmdb_id"], None, row))
    for row in anime_german.load()["releases"].values():
        if row.get("status") == "review" and row.get("anilist_id") in entries:
            rows.append(("anime", None, row["anilist_id"], row))
    added = 0
    for kind, tmdb_id, aid, row in rows:
        found = swarm.info_hash(row)
        if not found or found in known or swarm.private(row):
            continue
        clean = _clean({"hash": found, "kind": kind, "magnet": row.get("magnet_uri"), "info_url": row.get("info_url")})
        assert clean is not None
        added += db.execute(
            "INSERT INTO alternatives VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET seeders = excluded.seeders, seen_at = excluded.seen_at",
            (found, kind, tmdb_id, aid, row["title"], clean["magnet"], row.get("size_bytes"), row.get("seeders"), clean["info_url"],
             row.get("seen_at") or time.time()),
        ).rowcount
    db.execute("DELETE FROM alternatives WHERE hash IN (SELECT hash FROM entries)")
    return added


def collect() -> dict[str, int]:
    """Take in what was downloaded since the last time: the job records' and the release tables' finished ones."""
    library = Library()
    with _open() as db:
        first = _meta(db, "collected_at") is None
        since = float(_meta(db, "collected_at") or 0) - DAY
    began, rows = time.time(), []
    if first:
        # Everything the records still know, the archived ones too.
        for folder in (bgjobs.jobs_root(), bgjobs.jobs_root().parent / "jobs_archive"):
            for meta in folder.glob("*/meta.json"):
                try:
                    job = json.loads(meta.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if job.get("status") == "done" and (job.get("args") or [None])[0] == "direct-download":
                    rows.append(_direct_job(job, meta.parent, library))
    else:
        rows += [_direct_job({"args": job.args, "torrent_hash": job.torrent_hash, "final_path": job.final_path, "finished_at": job.finished_at},
                             job.dir, library)
                 for job in bgjobs.list_jobs()
                 if job.status == "done" and job.args and job.args[0] == "direct-download" and (job.finished_at or 0) >= since]
    since = 0.0 if first else since
    rows += [*_anime_releases(since), *_manga_releases(since)]
    added = 0
    with _open() as db:
        for row in rows:
            added += bool(row) and _write(db, row)
        # What has become known of a title since: its TMDB id, once the library index has it.
        for row in db.execute("SELECT * FROM entries WHERE tmdb_id IS NULL AND kind IN ('movie', 'show')").fetchall():
            found = library.titles.get(library.title_of(row) or "")
            if found and found["tmdb_id"]:
                db.execute("UPDATE entries SET tmdb_id = ?, year = coalesce(year, ?) WHERE id = ?", (found["tmdb_id"], found["year"], row["id"]))
        for row in db.execute("SELECT id, hash, release FROM entries WHERE private = 0").fetchall():
            if (torrents_dir() / f"{row['hash']}.torrent").exists():
                db.execute("UPDATE entries SET magnet = ? WHERE id = ? AND (magnet IS NULL OR magnet NOT LIKE '%&tr=%')",
                           (_public_magnet(row["hash"], row["release"] or row["hash"], kept_torrent(row["hash"])), row["id"]))
            else:
                db.execute("UPDATE entries SET magnet = ? WHERE id = ? AND magnet IS NULL", (_public_magnet(row["hash"], row["release"] or row["hash"]), row["id"]))
        alternatives = _alternatives(db)
        _set_meta(db, "collected_at", began)
        total = db.execute("SELECT COUNT(*) FROM entries WHERE source = 'download'").fetchone()[0]
    return {"added": added, "total": total, "alternatives": alternatives}


async def keep_finished() -> int:
    """The .torrent of every finished torrent of bankai's that is not kept yet."""
    from bankai.torrent.qbittorrent import QBittorrentClient
    from bankai.web import qbit_listing

    todo = [row.hash for row in await qbit_listing.torrents(max_age=60.0) if row.progress >= 1 and kept_torrent(row.hash) is None]
    if not todo:
        return 0
    async with QBittorrentClient() as client:
        return await client.keep_files(todo[:40])


# -- the view ------------------------------------------------------------------------------------------------


def _title_key(row: Any, library: Library) -> str:
    title_id = library.title_of(row)
    if title_id:
        return title_id
    if row["kind"] in ("anime", "manga") and row["anilist_id"]:
        return f"{row['kind']}-entry:{row['anilist_id']}"
    if row["tmdb_id"]:
        return f"{row['kind']}:{row['tmdb_id']}"
    return f"{row['kind']}:{_plain(row['title'] or row['release'] or row['hash'])}"


def states(rows: list[Any], library: Library) -> dict[int, str]:
    """Each entry of one title: "in_use", "earlier", "gone" or "substitute"."""
    out: dict[int, str] = {}
    claimed: set[str] = set()
    for row in sorted(rows, key=lambda one: -(one["current_at"] or 0)):
        if row["source"] == "substitute":
            out[row["id"]] = "substitute"
            continue
        if row["kind"] == "manga":
            out[row["id"]] = "in_use"
            continue
        mine = library.effective(library.title_of(row), json.loads(row["covers"]))
        fresh = mine - claimed
        out[row["id"]] = "in_use" if fresh else "earlier" if mine else "gone"
        claimed |= fresh
    return out


def covers_text(kind: str, covers: list[str], library: Library | None = None) -> str:
    """"Season 1 (1-12)", "S01E03", "Episodes 1-12": what an entry holds of its title. An anime's as its library
    numbers them, where it has them all."""
    if kind in ("movie", "manga") or not covers:
        return ""
    if kind == "anime" and library is not None:
        numbered = [library.numbered.get(code) for code in covers]
        if all(numbered):
            kind, covers = "show", [str(code) for code in numbered]
    if kind == "show" and len(covers) == 1 and not covers[0].endswith("*"):
        return covers[0]
    if kind == "show":
        seasons: dict[int, list[int]] = defaultdict(list)
        for code in covers:
            if match := re.fullmatch(r"S(\d+)E(\d+)", code):
                seasons[int(match[1])].append(int(match[2]))
            elif match := re.fullmatch(r"S(\d+)\*", code):
                seasons.setdefault(int(match[1]), [])
        return ", ".join(f"Season {season}" + (f" ({_runs(numbers)})" if numbers else "") for season, numbers in sorted(seasons.items()))
    numbers = [int(code.split(":")[1]) for code in covers if code.split(":")[1].isdigit()]
    return ("Episode " if len(numbers) == 1 else "Episodes ") + _runs(numbers) if numbers else "Whole season"


def _runs(numbers: list[int]) -> str:
    out: list[list[int]] = []
    for number in sorted(set(numbers)):
        if out and number == out[-1][1] + 1:
            out[-1][1] = number
        else:
            out.append([number, number])
    return ", ".join(str(a) if a == b else f"{a}-{b}" for a, b in out)


def _date(at: float | None) -> float | None:
    return at if at and at > _UNDATED else None


def _named(row: Any, title: dict[str, Any] | None) -> tuple[str, int | None, str | None]:
    """A title's name, year and cover."""
    from bankai.metadata import anilist, tmdb

    media = anilist.media(int(row["anilist_id"])) if row["anilist_id"] and row["kind"] in ("anime", "manga") else {}
    name = (title or {}).get("name") or row["title"] or media.get("english") or media.get("romaji") or row["release"] or row["hash"]
    cover = media.get("cover")
    if not cover and row["tmdb_id"]:
        posters = tmdb.images("tv" if row["kind"] == "show" else "movie", int(row["tmdb_id"])).get("posters") or []
        cover = tmdb.url(posters[0]["path"], "w185") if posters else None
    return name, (title or {}).get("year") or row["year"], cover if isinstance(cover, str) else None


# In use first, in the order of the episodes; then the earlier ones, newest first.
_ORDER = {"in_use": 0, "earlier": 1, "gone": 2, "substitute": 3}


def view() -> dict[str, Any]:
    """The Archive page: a card per title with its downloads, newest first, and what the library has no torrent of."""
    from bankai.processor.pipeline import german_audio_named
    from bankai.web import direct

    library = Library()
    with _open() as db:
        rows = db.execute("SELECT * FROM entries").fetchall()
        others: dict[tuple[str, int], int] = {}
        for kind, tmdb_id, aid, count in db.execute("SELECT kind, tmdb_id, anilist_id, COUNT(*) FROM alternatives GROUP BY 1, 2, 3"):
            others[(kind, tmdb_id or aid)] = count
        meta = dict(db.execute("SELECT key, value FROM meta").fetchall())
    groups: dict[str, list[Any]] = defaultdict(list)
    for row in rows:
        groups[_title_key(row, library)].append(row)
    titles = []
    covered = {kind: 0 for kind in KINDS}
    for key, mine in groups.items():
        found = states(mine, library)
        title = library.titles.get(key)
        newest = max(mine, key=lambda one: (one["source"] == "download", one["current_at"] or 0))
        name, year, cover = _named(newest, title)
        entries = []
        def place(row: Any, found: dict[int, str] = found) -> tuple:
            codes = [library.numbered.get(code, code) for code in json.loads(row["covers"])]
            return _ORDER[found[row["id"]]], min(codes, default="") if found[row["id"]] == "in_use" else "", -(row["current_at"] or 0)

        for row in sorted(mine, key=place):
            entries.append({
                "id": row["id"], "release": row["release"] or row["hash"], "state": found[row["id"]], "at": _date(row["at"]), "size": row["size"],
                "quality": direct.resolution(row["release"] or "") if row["kind"] != "manga" else None,
                "covers": covers_text(row["kind"], json.loads(row["covers"]), library), "seeds_state": row["seeds_state"], "seeds": row["seeds"],
                "checked_at": row["checked_at"], "private": bool(row["private"]), "info_url": row["info_url"],
                # A stopgap: the library's copy has German, this one's name says none.
                "no_german": row["source"] == "substitute" and row["kind"] in ("movie", "show") and not german_audio_named(row["release"] or ""),
            })
        held = library.held.get(key, set())
        claimed: set[str] = set()
        for row in mine:
            if row["source"] == "download":
                claimed |= library.effective(key if title else None, json.loads(row["covers"]))
        covered[mine[0]["kind"]] += len(claimed)
        titles.append({
            "key": key, "kind": mine[0]["kind"], "name": name, "year": year, "cover": cover, "in_library": title is not None,
            "held": len(held), "covered": len(claimed), "entries": entries,
            "alternatives": sum(others.get((row_kind, ident), 0) for row_kind, ident in {(row["kind"], row["tmdb_id"] or row["anilist_id"]) for row in mine}),
            "at": _date(max(float(row["current_at"] or 0) for row in mine)),
        })
    totals = {kind: 0 for kind in KINDS}
    for ident, title in library.titles.items():
        totals[title["kind"]] += len(library.held.get(ident, ()))
    titles.sort(key=lambda row: -(row["at"] or 0))
    return {
        "titles": titles,
        "totals": {kind: {"held": totals[kind], "covered": covered[kind], "torrents": sum(1 for row in rows if row["kind"] == kind and row["source"] == "download")}
                   for kind in KINDS},
        "backup": {"at": float(meta["backup_at"]) if meta.get("backup_at") else None, "places": json.loads(meta.get("backup_places") or "[]"),
                   "problem": meta.get("backup_problem") or None},
    }


def entry(ident: int) -> dict[str, Any] | None:
    with _open() as db:
        row = db.execute("SELECT * FROM entries WHERE id = ?", (ident,)).fetchone()
    return {**dict(row), "covers": json.loads(row["covers"])} if row else None


def alternatives(ident: int) -> list[dict[str, Any]]:
    """The other releases known of an entry's title."""
    row = entry(ident)
    if row is None:
        return []
    column = "anilist_id" if row["kind"] == "anime" else "tmdb_id"
    if row["kind"] not in ("movie", "show", "anime") or not row[column]:
        return []
    with _open() as db:
        found = db.execute(f"SELECT * FROM alternatives WHERE kind = ? AND {column} = ? ORDER BY seeders DESC, size DESC", (row["kind"], row[column]))
        return [dict(one) for one in found]


def alternative(info_hash: str) -> dict[str, Any] | None:
    with _open() as db:
        row = db.execute("SELECT * FROM alternatives WHERE hash = ?", (info_hash.casefold(),)).fetchone()
    return dict(row) if row else None


# -- whether they are still seeded ----------------------------------------------------------------------------


def _due(limit: int) -> list[sqlite3.Row]:
    """Torrents to ask for next: those never asked, the newest first, then the longest ago."""
    now = time.time()
    with _open() as db:
        rows = db.execute("SELECT * FROM entries WHERE private = 0 ORDER BY checked_at IS NOT NULL, checked_at, current_at DESC").fetchall()
    return [row for row in rows if now - float(row["checked_at"] or 0) >= CHECK_AGAIN.get(row["seeds_state"], 0.0)][:limit]


async def check(limit: int = CHECKS_PER_PASS, *, only: list[int] | None = None) -> dict[str, int]:
    """Ask the swarms of some entries whether anyone still has them whole."""
    import asyncio

    from bankai.torrent import swarm

    if not swarm.available():
        return {"checked": 0}
    if only is not None:
        rows = [row for ident in only if (row := await asyncio.to_thread(entry, ident)) and not row["private"]]
    else:
        rows = await asyncio.to_thread(_due, limit)
    if not rows:
        return {"checked": 0}
    asked = [{"hash": row["hash"], "trackers": swarm._trackers({"magnet_uri": row["magnet"]})} for row in rows]
    answers = await swarm._probe(asked, seconds=60 + 45 * (len(asked) / swarm.AT_ONCE + 1))
    now = time.time()
    good = {one["hash"]: one for one in answers if "error" not in one and int(one.get("trackers") or 0) >= swarm.MIN_TRACKERS and one.get("dht")}

    def keep() -> int:
        alive = 0
        with _open() as db:
            for row in rows:
                one = good.get(row["hash"])
                if one is None:
                    continue
                checks = [*json.loads(row["checks"] or "[]"),
                          {"at": now, "seeds": one["seeds"], "whole": one["whole"], "listed": one.get("listed_seeds") or 0}][-CHECKS_KEPT:]
                state = swarm._state(checks, now)
                alive += state == "alive"
                db.execute("UPDATE entries SET checks = ?, seeds_state = ?, seeds = ?, checked_at = ? WHERE id = ?",
                           (json.dumps(checks), state, max(int(one["seeds"] or 0), int(one.get("listed_seeds") or 0)), now, row["id"]))
        return alive

    return {"checked": len(good), "alive": await asyncio.to_thread(keep)}


# -- backup ------------------------------------------------------------------------------------------------------

_README = """bankai's archive of downloads, saved {when}.

archive.csv   every torrent: title, what it holds, release name, info hash, magnet link. Opens in any spreadsheet.
archive.json  the same for bankai (Archive -> Restore from a backup).
torrents/     the .torrent files known. A magnet link works without them as long as somebody seeds it.

Without bankai: open a .torrent, or paste a magnet link, in any BitTorrent program.
Private trackers' files are left out: they carry a personal key. Their pages are in the list.
"""


def export() -> bytes:
    """The archive as one zip."""
    with _open() as db:
        rows = [dict(row) for row in db.execute("SELECT * FROM entries ORDER BY kind, title, at")]
        others = [dict(row) for row in db.execute("SELECT * FROM alternatives ORDER BY kind, tmdb_id, anilist_id")]
    library = Library()
    table = io.StringIO()
    sheet = csv.writer(table)
    sheet.writerow(["kind", "title", "year", "holds", "release", "size_gb", "downloaded", "source", "seeds", "info_hash", "magnet", "page"])
    for row in rows:
        title = library.titles.get(library.title_of(row) or "")
        name, year, _cover = _named(row, title)
        sheet.writerow([
            row["kind"], name, year, covers_text(row["kind"], json.loads(row["covers"]), library), row["release"], round((row["size"] or 0) / 1e9, 2),
            time.strftime("%Y-%m-%d", time.localtime(row["at"])) if _date(row["at"]) else "", row["source"], row["seeds_state"], row["hash"], row["magnet"], row["info_url"],
        ])
        # The name as the library has it: a restored archive has no library to ask.
        row["title"], row["year"] = name, year
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr("README.txt", _README.format(when=time.strftime("%Y-%m-%d %H:%M")))
        bundle.writestr("archive.csv", "\ufeff" + table.getvalue())
        bundle.writestr("archive.json", json.dumps({"version": 1, "entries": rows, "alternatives": others}, ensure_ascii=False))
        for row in rows:
            if not row["private"] and (data := kept_torrent(row["hash"])):
                bundle.writestr(f"torrents/{row['hash']}.torrent", data)
    return out.getvalue()


def restore(data: bytes) -> dict[str, int]:
    """Take a backup in: what is here already stays as it is."""
    from bankai.torrent import uploads

    try:
        bundle = zipfile.ZipFile(io.BytesIO(data))
        raw = json.loads(bundle.read("archive.json"))
        rows, others = raw["entries"], raw.get("alternatives") or []
    except (zipfile.BadZipFile, KeyError, TypeError, ValueError) as exc:
        raise ValueError("that is no backup of bankai's archive") from exc
    added = files = 0
    with _open() as db:
        for row in rows:
            if isinstance(row, dict) and row.get("kind") in KINDS:
                added += _write(db, {**row, "covers": json.loads(row.get("covers") or "[]")})
        for row in others:
            clean = _clean(row) if isinstance(row, dict) else None
            if clean:
                db.execute("INSERT OR IGNORE INTO alternatives VALUES (?,?,?,?,?,?,?,?,?,?)", (
                    clean["hash"], clean["kind"], row.get("tmdb_id"), row.get("anilist_id"), row.get("release"), clean["magnet"], row.get("size"),
                    row.get("seeders"), clean["info_url"], row.get("seen_at")))
    for item in bundle.infolist():
        if re.fullmatch(r"torrents/[0-9a-f]{40}\.torrent", item.filename) and item.file_size <= uploads.MAX_BYTES:
            files += keep_torrent(bundle.read(item)) is not None
    return {"added": added, "torrents": files}


def places() -> list[Path]:
    """Where backups go: a folder on every drive a library is on. bankai's own data is on another one still."""
    from bankai.web import track_cleanup

    drives = []
    for scope in ("movies", "shows", "anime"):
        for root in track_cleanup.roots(scope):
            parts = Path(root).parts
            drives.append(Path(*parts[:3]) if len(parts) > 3 and parts[1] == "mnt" else Path(root).parent)
    return [drive / "bankai-backup" for drive in dict.fromkeys(drives) if drive.is_dir()]


def backup(*, force: bool = False) -> dict[str, Any]:
    """Save the zip to every place, once a week; the oldest beyond ``BACKUPS_KEPT`` go. On the drives: in a thread."""
    with _open() as db:
        last = float(_meta(db, "backup_at") or 0)
    if not force and time.time() - last < BACKUP_EVERY:
        return {"saved": 0}
    data = export()
    name = f"bankai-archive-{time.strftime('%Y-%m-%d')}.zip"
    saved, problems = [], []
    for folder in places():
        try:
            folder.mkdir(exist_ok=True)
            temp = folder / f".{name}.part"
            temp.write_bytes(data)
            os.replace(temp, folder / name)
            saved.append(str(folder / name))
            old = sorted(one for one in folder.iterdir() if _BACKUP_NAME.fullmatch(one.name))
            for one in old[:-BACKUPS_KEPT]:
                one.unlink()
        except OSError as exc:
            problems.append(f"{folder}: {exc}")
    with _open() as db:
        if saved:
            _set_meta(db, "backup_at", time.time())
            _set_meta(db, "backup_places", json.dumps(saved))
        _set_meta(db, "backup_problem", "; ".join(problems))
    return {"saved": len(saved), "places": saved, "bytes": len(data), "problem": "; ".join(problems) or None}


__all__ = [
    "KINDS", "alternative", "alternatives", "back_in_use_before", "backup", "check", "collect", "covers_text", "entry", "export", "keep_finished",
    "keep_torrent", "kept_torrent", "path", "places", "record", "restore", "states", "view",
]
