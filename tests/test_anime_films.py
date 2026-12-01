"""Where an anime AniList files as a film goes: its show in the anime library, or a film for Movies & Shows."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from bankai.metadata import anilist


@pytest.fixture()
def entries(monkeypatch: pytest.MonkeyPatch):
    """A few AniList entries as the cache keeps them: (format, episodes, relations)."""
    rows = {
        1: ("MOVIE", 1, [(2, "SEQUEL", "TV")]),                    # JUJUTSU KAISEN 0
        2: ("TV", 24, []),
        3: ("MOVIE", 1, [(4, "SEQUEL", "MOVIE")]),                 # Kizumonogatari I: the series past the films
        4: ("MOVIE", 1, [(5, "SEQUEL", "TV")]),
        5: ("TV", 12, []),
        6: ("MOVIE", 1, [(7, "CHARACTER", "MOVIE")]),              # Spirited Away
        7: ("MOVIE", 1, []),
        8: ("MOVIE", 1, [(9, "ALTERNATIVE", "TV")]),               # Akira: a remake series only
        9: ("TV", None, []),
        10: ("MOVIE", 8, []),                                       # Tatsuki Fujimoto 17-26
    }

    async def ensure(ids, **_kw):
        return 0

    monkeypatch.setattr(anilist, "ensure", ensure)
    monkeypatch.setattr(anilist, "media", lambda aid: {"format": rows[int(aid)][0], "relations": rows[int(aid)][2]} if int(aid) in rows else {})
    monkeypatch.setattr(anilist, "episode_count", lambda aid: rows[int(aid)][1])
    monkeypatch.setattr(anilist, "name", lambda aid: f"Entry {aid}")
    return rows


@pytest.mark.parametrize(("aid", "home"), [(1, "series"), (3, "series"), (6, "movie"), (8, "unsure"), (10, "show"), (99, "unsure")])
def test_a_film_s_home(entries, aid: int, home: str) -> None:
    assert asyncio.run(anilist.film_home(aid))[0] == home


def test_a_download_goes_where_the_film_belongs(entries, monkeypatch: pytest.MonkeyPatch) -> None:
    from bankai.web import anime_missing, erai
    from bankai.web import jobs as webjobs

    queued: list[dict] = []
    monkeypatch.setattr(webjobs, "enqueue", lambda **kw: queued.append(kw) or {"id": "j"})
    monkeypatch.setattr(erai, "save_anilist_mapping", lambda *a: None)
    monkeypatch.setattr(anilist, "cover", lambda aid: None)
    monkeypatch.setattr(anilist, "year", lambda aid: 2021)

    async def anime(aid):
        return SimpleNamespace(id=int(aid), name=f"Entry {aid}", title=f"Entry {aid}", as_dict=lambda: {})

    monkeypatch.setattr(anilist, "anime", anime)

    def download(aid: int, **kw):
        entry = asyncio.run(anime(aid))
        return asyncio.run(anime_missing.enqueue_download(
            entry, title="x", torrent_url="", detail_url="", magnet_uri="m", info_hash="h", kind="movie",
            episode=None, publish=True, **kw))

    assert download(1)["library"] == "anime"          # its show's Season 00: the entry's episode 1
    assert queued[-1]["kind"] == "show" and "--episode" in queued[-1]["args"] and "--publish" in queued[-1]["args"]
    assert download(10)["library"] == "anime"         # eight episodes: a show of its own, numbered by file
    assert queued[-1]["kind"] == "show" and "--episode" not in queued[-1]["args"]
    assert download(6)["library"] == "movies"         # a film standing alone, straight into Movies & Shows
    assert queued[-1]["kind"] == "movie" and "--publish" in queued[-1]["args"]
    # Unsure (Akira): downloaded, then kept in Anime -> Review -- never staged for the Movies & Shows queue.
    assert download(8)["library"] == "review"
    assert queued[-1]["kind"] == "movie" and "--film-review" in queued[-1]["args"] and "--publish" not in queued[-1]["args"]
    assert download(8, film_home="movie")["library"] == "movies"


def test_a_kept_film_goes_to_the_movies_library(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    from bankai.processor import anime as processor
    from bankai.web import anime_unsorted

    monkeypatch.setattr(anime_unsorted, "root", lambda: tmp_path / "anime_unsorted")
    from bankai.config import get_settings

    monkeypatch.setattr(get_settings().output, "directory", tmp_path / "staging")
    download = tmp_path / "dl"
    download.mkdir()
    film = download / "Mononoke Movie 3.mkv"
    film.write_bytes(b"x" * 10)
    target = anime_unsorted.add(film, base=download, reason="a film", release_title="Mononoke 3", detail_url=None,
                                info_hash="h", anilist_id=5, season=0, episode=1, film=True)
    (group,) = anime_unsorted.groups()
    assert group["film"] is True

    async def anime(aid):
        return SimpleNamespace(id=int(aid), name="Mononoke The Movie: Chapter \u200cIII")

    published: list = []

    async def publish_film(paths):
        published.extend(paths)
        return {path: path for path in paths}

    monkeypatch.setattr(anilist, "anime", anime)
    monkeypatch.setattr(anilist, "year", lambda aid: 2026)
    monkeypatch.setattr(processor, "publish_film", publish_film)
    result = asyncio.run(anime_unsorted.file_as_film([group["files"][0]["id"]]))
    assert result["filed"] == 1
    (path,) = published
    assert path.name == "Mononoke The Movie Chapter III (2026).mkv" and path.read_bytes() == b"x" * 10
    assert anime_unsorted.load() == {} and not target.exists()
