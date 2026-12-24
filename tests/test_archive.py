"""The archive of downloads (web.archive): nothing overwritten, what is in use worked out, its backup, and the way back."""

from __future__ import annotations

import asyncio
import io
import json
import sqlite3
import time
import zipfile

import httpx
import pytest

from bankai.torrent import uploads
from bankai.web import archive, archive_fetch, library_index, mas_download, mas_owned


def _hash(number: int) -> str:
    return f"{number:040x}"


@pytest.fixture
def library(tmp_path, monkeypatch):
    """A library index with a film, a show's season and an anime of two AniList entries."""
    target = tmp_path / "library.db"
    monkeypatch.setattr(library_index, "path", lambda: target)
    db = sqlite3.connect(target)
    db.executescript(library_index.SCHEMA)

    def title(ident, kind, lib, name, year, tmdb, aids=None):
        db.execute("INSERT INTO titles (id, kind, library, name, year, tmdb_id, tmdb_kind, anilist_ids, folders) VALUES (?,?,?,?,?,?,?,?,?)",
                   (ident, kind, lib, name, year, tmdb, None, json.dumps(aids) if aids else None, json.dumps([f"{name} ({year})"])))

    def file(path, title_id, season=None, number=None, aid=None, episode=None):
        ident = f"{title_id}:{season}:{number}" if number is not None else None
        if ident:
            db.execute("INSERT INTO episodes (id, title_id, season, number, anilist_id, anilist_episode) VALUES (?,?,?,?,?,?)", (ident, title_id, season, number, aid, episode))
        db.execute("INSERT INTO files (path, title_id, episode_id) VALUES (?,?,?)", (path, title_id, ident))

    title("tmdb:movie:1", "movie", "movies", "Dune", 2021, 1)
    file("/m/Dune.mkv", "tmdb:movie:1")
    title("tmdb:tv:2", "show", "shows", "Dark", 2017, 2)
    for number in (1, 2, 3):
        file(f"/s/Dark - S01E0{number}.mkv", "tmdb:tv:2", 1, number)
    title("anime:9", "show", "anime", "Spy", 2022, None, [100, 200])
    for number in (1, 2):
        file(f"/a/S01E0{number}.mkv", "anime:9", 1, number, 100, number)
    db.commit()
    db.close()
    return target


def _write(**row) -> None:
    with archive._open() as db:
        archive._write(db, {"release": "r", **row})


def _states() -> dict[str, str]:
    return {entry["release"]: entry["state"] for title in archive.view()["titles"] for entry in title["entries"]}


def test_a_newer_download_is_another_entry_and_the_old_one_an_earlier_version(library):
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="Dune 1080p", at=100)
    _write(hash=_hash(2), kind="movie", tmdb_id=1, covers=["m"], release="Dune 2160p", at=200)
    assert _states() == {"Dune 2160p": "in_use", "Dune 1080p": "earlier"}
    # Gone back to: the same torrent downloaded again is the one in use, and none is lost.
    archive.record(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="Dune 1080p")
    assert _states() == {"Dune 2160p": "earlier", "Dune 1080p": "in_use"}


def test_a_restored_file_makes_its_download_the_one_in_use_again(library):
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="old", at=100)
    _write(hash=_hash(2), kind="movie", tmdb_id=1, covers=["m"], release="new", at=200)
    archive.back_in_use_before("new")
    assert _states() == {"new": "earlier", "old": "in_use"}


def test_each_episode_belongs_to_the_newest_download_that_brought_it(library):
    _write(hash=_hash(1), kind="show", tmdb_id=2, covers=["S01*"], release="season", at=100)
    _write(hash=_hash(2), kind="show", tmdb_id=2, covers=["S01E02"], release="one", at=200)
    assert _states() == {"season": "in_use", "one": "in_use"}
    _write(hash=_hash(3), kind="show", tmdb_id=2, covers=["S01E01", "S01E02", "S01E03"], release="whole", at=300)
    assert _states() == {"season": "earlier", "one": "earlier", "whole": "in_use"}
    [title] = archive.view()["titles"]
    assert (title["name"], title["held"], title["covered"]) == ("Dark", 3, 3)


def test_anime_is_one_title_over_its_entries_and_what_left_the_library_says_so(library):
    _write(hash=_hash(1), kind="anime", anilist_id=100, covers=["100:1"], release="e1", at=100)
    _write(hash=_hash(2), kind="anime", anilist_id=200, covers=["200:1"], release="s2", at=200)
    [title] = archive.view()["titles"]
    assert title["key"] == "anime:9" and (title["held"], title["covered"]) == (2, 1)
    assert _states() == {"e1": "in_use", "s2": "gone"}
    assert [row["release"] for row in archive_fetch.lost()] == ["s2"]


def test_no_key_and_no_private_link_is_ever_stored(library):
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], magnet="http://127.0.0.1:9696/1/download?apikey=secret",
           info_url="http://127.0.0.1:9696/x?apikey=secret")
    _write(hash=_hash(2), kind="movie", tmdb_id=1, covers=["m"], magnet="magnet:?xt=urn:btih:x&tr=https://t/passkey", private=True)
    with archive._open() as db:
        assert [tuple(row) for row in db.execute("SELECT magnet, info_url FROM entries")] == [(None, None), (None, None)]
    _write(hash="not a hash", kind="movie", covers=["m"])
    assert len(archive.view()["titles"][0]["entries"]) == 2


def _torrent(name: str, *, private: bool = False) -> bytes:
    info = f"d6:lengthi5e4:name{len(name)}:{name}12:piece lengthi16384e6:pieces20:{'x' * 20}" + ("7:privatei1e" if private else "") + "e"
    tracker = "udp://tracker.example:80"
    return f"d8:announce{len(tracker)}:{tracker}4:info{info}e".encode()


def test_a_backup_holds_everything_but_private_torrent_files_and_comes_back(library, tmp_path, monkeypatch):
    public, private = _torrent("Film.mkv"), _torrent("Secret.mkv", private=True)
    first, second = archive.keep_torrent(public), archive.keep_torrent(private)
    assert (archive.torrents_dir() / f"{second}.torrent").stat().st_mode & 0o077 == 0
    _write(hash=first, kind="movie", tmdb_id=1, covers=["m"], release="Film", at=100)
    _write(hash=second, kind="movie", tmdb_id=1, covers=["m"], release="Secret", at=50, private=True)
    data = archive.export()
    bundle = zipfile.ZipFile(io.BytesIO(data))
    assert f"torrents/{first}.torrent" in bundle.namelist() and f"torrents/{second}.torrent" not in bundle.namelist()
    assert "Dune" in bundle.read("archive.csv").decode()

    fresh = tmp_path / "other"
    monkeypatch.setattr(archive, "path", lambda: fresh / "archive.db")
    monkeypatch.setattr(archive, "torrents_dir", lambda: fresh / "torrents")
    assert archive.restore(data) == {"added": 2, "torrents": 1}
    assert archive.restore(data)["added"] == 0
    assert _states() == {"Film": "in_use", "Secret": "earlier"}
    # The kept file stands behind its magnet from now on: qBittorrent gets it, not a hash to look for.
    assert uploads.stored(first) == public
    with pytest.raises(ValueError, match="no backup"):
        archive.restore(b"nonsense")


def test_the_backup_is_saved_weekly_to_each_drive_and_old_ones_go(library, tmp_path, monkeypatch):
    drives = [tmp_path / "g" / "bankai-backup", tmp_path / "e" / "bankai-backup"]
    for drive in drives:
        drive.parent.mkdir()
    monkeypatch.setattr(archive, "places", lambda: drives)
    (drives[0]).mkdir()
    for day in range(1, 12):
        (drives[0] / f"bankai-archive-2020-01-{day:02d}.zip").write_bytes(b"x")
    (drives[0] / "mine.zip").write_bytes(b"x")
    assert archive.backup()["saved"] == 2
    assert len(list(drives[0].glob("bankai-archive-*.zip"))) == archive.BACKUPS_KEPT
    assert (drives[0] / "mine.zip").exists() and len(list(drives[1].iterdir())) == 1
    assert archive.backup()["saved"] == 0  # not before a week is over
    assert archive.view()["backup"]["places"]


def test_the_torrent_file_is_kept_as_qbittorrent_removes_it(monkeypatch):
    from bankai.config import QBittorrentSettings
    from bankai.torrent import seeding
    from bankai.torrent.qbittorrent import QBittorrentClient

    data = _torrent("Film.mkv")
    found = uploads.read(data)["info_hash"]
    asked = []

    def handler(request: httpx.Request) -> httpx.Response:
        asked.append(request.url.path.rsplit("/", 1)[1])
        return httpx.Response(200, content=data if "export" in request.url.path else b"Ok.")

    async def go() -> None:
        client = QBittorrentClient(QBittorrentSettings(url="http://q", username="a", password="b"))
        await client.aclose()
        client._client = httpx.AsyncClient(base_url="http://q", transport=httpx.MockTransport(handler))
        client._logged_in = True
        await client.remove(found, delete_files=True)
        await client.aclose()

    async def all_of(_client, hashes):
        return hashes

    monkeypatch.setattr(seeding, "hold_unseeded", all_of)
    asyncio.run(go())
    assert asked == ["export", "delete"] and archive.kept_torrent(found) == data


def test_an_earlier_film_is_downloaded_in_the_place_of_the_present_one(library, monkeypatch):
    held = [{"path": "/m/Dune.mkv", "root": "/m", "size": 9, "duration": 1, "codec": "hevc", "quality": "2160p", "hdr": None, "german": True,
             "languages": [], "season": None, "episodes": []}]
    monkeypatch.setattr(mas_owned, "library", lambda: {("movie", 1): held})
    asked = {}

    async def queue(row, **how):
        asked.update(row=row, how=how)
        return {"id": "job"}

    monkeypatch.setattr(mas_download, "queue", queue)
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="Dune 1080p", at=100)
    row = archive.entry(1)
    assert asyncio.run(archive_fetch.fetch(row)) == {"id": "job"}
    assert asked["how"]["replace"] and asked["how"]["any_language"]
    assert asked["row"]["match"] == {"tmdb_id": 1, "name": "Dune", "year": 2021}
    # The drive died: into the library as a new one.
    monkeypatch.setattr(mas_owned, "library", dict)
    asyncio.run(archive_fetch.fetch(row))
    assert not asked["how"]["replace"]


def test_titles_without_a_torrent_and_dead_ones_want_a_substitute(library):
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="Dune", at=100)
    _write(hash=_hash(2), kind="anime", anilist_id=100, covers=["100:1"], release="e1", at=100)

    def wanted() -> dict[str, set[str]]:
        with archive._open() as db:
            return {one["key"]: one["codes"] for one in archive_fetch._uncovered(archive.Library(), db.execute("SELECT * FROM entries").fetchall())}

    assert wanted() == {"tmdb:tv:2|S01": {"S01E01", "S01E02", "S01E03"}, "anime:9|100": {"100:2"}}
    with archive._open() as db:
        db.execute("UPDATE entries SET seeds_state = 'dead' WHERE kind = 'movie'")
    assert "tmdb:movie:1|" in wanted()
    # A substitute is no version of what the library had; once downloaded it is.
    _write(hash=_hash(3), kind="movie", tmdb_id=1, covers=["m"], release="like it", source="substitute")
    assert _states()["like it"] == "substitute" and _states()["Dune"] == "in_use"
    archive.record(hash=_hash(3), kind="movie", tmdb_id=1, covers=["m"], release="like it")
    assert _states()["like it"] == "in_use" and _states()["Dune"] == "earlier"


def test_fifty_downloads_queued_at_once_start_a_few_at_a_time(tmp_path, monkeypatch):
    """Fifty films started together stopped qBittorrent and the drive for an hour (Dec 24 2026)."""
    from types import SimpleNamespace

    from bankai.web import jobs as webjobs

    def job(minutes: float, line: str = ""):
        log = tmp_path / f"{time.monotonic_ns()}.log"
        log.write_text(line)
        return SimpleNamespace(status="running", args=["direct-download"], started_at=time.time() - minutes * 60, log_path=log)

    moving = "BANKAI_PROGRESS stage=torrent pct=12.0 speed=5000000 eta=60\n"
    silent = "BANKAI_PROGRESS stage=torrent pct=0.0 speed=0 eta=8640000\n"
    filing = silent + "BANKAI_PROGRESS stage=organize pct=20.0 status=copying\n"
    assert webjobs._direct_room([]) == 5
    assert webjobs._direct_room([job(1, silent), job(60, moving), job(60, filing)]) == 2
    # One nobody sends anything to gives its place up, or five dead ones would hold everything for good.
    assert webjobs._direct_room([job(60, silent) for _ in range(9)]) == 5


def test_a_direct_download_beyond_the_limit_waits(monkeypatch):
    from bankai.web import jobs as webjobs

    monkeypatch.setattr(webjobs, "_direct_room", lambda jobs=None: 0)
    monkeypatch.setattr(webjobs.bgjobs, "spawn", lambda **kw: pytest.fail("started"))
    assert webjobs.enqueue(kind="movie", title="Film", args=["direct-download"])["status"] == "queued"


def test_an_old_jobs_log_tells_what_it_brought(library, tmp_path):
    folder = tmp_path / "job"
    folder.mkdir()
    (folder / "log").write_text('{\n "paths": [\n  "/s/Dark - S01E01.mkv",\n  "/s/Dark - S01E02.mkv"\n ]\n}')
    row = archive._direct_job({"args": ["direct-download", "--kind", "show", "--title", "Dark (DE)", "--season", "1", "--info-hash", _hash(5),
                                        "--release-title", "Dark.S01"], "finished_at": 5}, folder, archive.Library())
    assert row["covers"] == ["S01E01", "S01E02"] and row["tmdb_id"] == 2


def test_a_substitute_is_like_the_file_there_german_first_and_never_only_spanish(library, monkeypatch):
    from types import SimpleNamespace

    from bankai.web import direct, mas_releases

    held = [{"path": "/m/Dune.mkv", "root": "/m", "size": 9 * 10**9, "duration": 9000, "codec": "h264", "quality": "1080p", "hdr": None,
             "german": True, "languages": [], "season": None, "episodes": []}]
    monkeypatch.setattr(mas_owned, "library", lambda: {("movie", 1): held})
    monkeypatch.setattr(mas_releases, "load", lambda: {"releases": {}, "matches": {}})
    offered: list[str] = []

    async def found(query, kind):
        return [SimpleNamespace(title=name, info_hash=_hash(number + 1), download_url=None, magnet_uri=None, indexer="x", size_bytes=9 * 10**9,
                                seeders=9, leechers=0, publish_date=None, info_url=None) for number, name in enumerate(offered)], None

    monkeypatch.setattr(direct, "_found", found)
    film = {"kind": "movie", "name": "Dune", "year": 2021, "tmdb_id": 1}

    def best() -> str | None:
        row = asyncio.run(archive_fetch._film_or_season(film, "", {"m"}))
        return row and row["release"]

    offered[:] = ["Dune 2021 Audio Latino 1080p BluRay x264", "Dune 1984 1080p BluRay x264", "Dune Part Two 2024 1080p", "Dune 2021 HDCAM 1080p"]
    assert best() is None
    # The library has it in German: nothing without, and "MULTi" does not say so.
    offered += ["Dune 2021 1080p BluRay x264", "Dune 2021 MULTi 1080p BluRay x264"]
    assert best() is None
    offered.append("Dune 2021 German DL 2160p UHD BluRay x265")
    assert "German" in best()
    # There in English only: German first all the same, else its like.
    held[0]["german"] = False
    assert "German" in best()
    offered.pop()
    assert best() == "Dune 2021 1080p BluRay x264"


def test_an_anime_batch_covers_every_episode_its_name_gives(library, monkeypatch):
    from bankai.web import erai

    rows = {_hash(1): {"status": "done", "title": "[Erai-raws] Spy - 01 ~ 02 [1080p][Multiple Subtitle]", "anilist_id": 100, "episode": 1, "updated_at": 5},
            _hash(2): {"status": "replaced", "title": "[Erai-raws] Spy - 01 [1080p]", "anilist_id": 100, "episode": 1, "updated_at": 6}}
    monkeypatch.setattr(erai, "state_for_reading", lambda: {"releases": rows})
    [row] = archive._anime_releases(0)
    assert row["covers"] == ["100:1", "100:2"]
    _write(**row)
    [title] = archive.view()["titles"]
    assert title["covered"] == 2 and title["entries"][0]["covers"] == "Season 1 (1-2)"
    assert archive.covers_text("anime", ["100:1"], archive.Library()) == "S01E01"


def test_anime_substitutes_are_german_dubs_before_german_subtitles(library, monkeypatch):
    from types import SimpleNamespace

    from bankai.metadata import anilist
    from bankai.web import anime_german, anime_missing

    def dub(ident, pairs, seeders=5, by="listed"):
        return {"id": ident, "replaces": pairs, "adds": None, "german_already": [], "german_by": by, "seeders": seeders}

    releases = [dub("a", [[100, 1]]), dub("b", [[100, 1], [100, 2]], by="unsure"), dub("c", [[100, 2]], seeders=0)]
    monkeypatch.setattr(archive_fetch, "_dubs_kept", None)
    monkeypatch.setattr(anime_german, "review", lambda: {"titles": [{"releases": releases}]})
    monkeypatch.setattr(anime_german, "load", lambda: {"releases": {"a": {"id": "a", "info_hash": _hash(1), "title": "Spy German Dub"}}})

    async def anime(aid):
        return SimpleNamespace()

    async def subtitled(entries, wanted, headers):
        assert wanted == {(100, 2)}  # only what no dub holds
        return {(100, 2): {"info_hash": _hash(2), "title": "Spy - 02 [GER]", "magnet_uri": None, "size_bytes": 1}}

    monkeypatch.setattr(anilist, "anime", anime)
    monkeypatch.setattr(anime_missing, "_find_releases", subtitled)
    rows = asyncio.run(archive_fetch._anime_entry(100, {"100:1", "100:2"}))
    assert [(row["release"], row["covers"]) for row in rows] == [("Spy German Dub", ["100:1"]), ("Spy - 02 [GER]", ["100:2"])]


def test_a_substitute_must_prove_its_german_before_it_replaces_a_german_file(library, monkeypatch):
    held = [{"path": "/m/Dune.mkv", "root": "/m", "size": 9, "duration": 1, "codec": "hevc", "quality": "2160p", "hdr": None, "german": True,
             "languages": [], "season": None, "episodes": []}]
    monkeypatch.setattr(mas_owned, "library", lambda: {("movie", 1): held})
    how = {}

    async def queue(row, **asked):
        how.update(asked)
        return {}

    monkeypatch.setattr(mas_download, "queue", queue)
    _write(hash=_hash(1), kind="movie", tmdb_id=1, covers=["m"], release="Dune German", source="substitute")
    asyncio.run(archive_fetch.fetch(archive.entry(1)))
    assert how == {"replace": True, "any_language": False, "label": "From the archive"}

