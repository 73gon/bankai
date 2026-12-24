"""The pictures a title could show, as ZonTV reads them (library.db's artwork_pool), and the reading of
textless ones for hidden text."""

from __future__ import annotations

import asyncio
import sqlite3

import httpx
import pytest

from bankai import net
from bankai.metadata import tmdb, tmdb_details
from bankai.web import artwork_pick, artwork_pool, jellyfin, library_index, mas_artwork


def _picture(path: str, lang: str | None, votes: float = 5.0, w: int = 2000, h: int = 3000) -> dict:
    return {"path": path, "lang": lang, "w": w, "h": h, "votes": votes, "count": 3}


@pytest.fixture
def kept(monkeypatch):
    """What TMDB has of a film, what was read on it, and how bright its logos are."""
    images = {
        "titles": {"en": "Fight Club", "de": "Fight Club"},
        "posters": [_picture("/en.jpg", "en"), _picture("/de.jpg", "de"), _picture("/ja.jpg", "ja"), _picture("/actors.jpg", "en"),
                    _picture("/lies.jpg", "en"), _picture("/up.jpg", None, 7), _picture("/up2.jpg", None, 6), _picture("/upja.jpg", None, 5)],
        "backdrops": [_picture("/wide.jpg", "en"), _picture("/back.jpg", None)],
        "logos": [_picture("/light.png", "en"), _picture("/dark.png", "de"), _picture("/ja.png", "ja"), _picture("/line.svg", "en"),
                  _picture("/unknown.png", None)],
    }
    words = {"/en.jpg": ["FIGHT CLUB"], "/actors.jpg": ["BRAD PITT EDWARD NORTON", "FIGHT CLUB"], "/lies.jpg": ["大魔王"],
             "/up.jpg": [], "/upja.jpg": ["大魔王"]}
    monkeypatch.setattr(tmdb, "images", lambda kind, tmdb_id: images)
    monkeypatch.setattr(artwork_pick, "readings", lambda: words)
    monkeypatch.setattr(artwork_pick, "tones", lambda: {"/light.png": 0.9, "/dark.png": 0.1})
    return images


def _by(rows: list[dict]) -> dict[tuple[str, str], dict]:
    return {(row["slot"], row["url"].rsplit("/", 1)[1]): row for row in rows}


def test_titles_are_german_or_english_and_textless_pictures_have_slots_of_their_own(kept):
    rows = _by(artwork_pool.rows("tmdb:movie:550", ("movie", 550), {}))
    assert sorted(rows) == [
        ("backdrop", "back.jpg"), ("landscape", "wide.jpg"), ("logo", "dark.png"), ("logo", "light.png"),
        ("poster", "actors.jpg"), ("poster", "de.jpg"), ("poster", "en.jpg"), ("upright", "up.jpg"), ("upright", "up2.jpg")]


def test_a_picture_not_read_is_not_called_textless(kept):
    rows = _by(artwork_pool.rows("tmdb:movie:550", ("movie", 550), {}))

    def said(*key):
        return rows[key]["lang"], rows[key]["has_text"], rows[key]["verdict"]

    assert said("poster", "en.jpg") == ("en", 1, "clean")
    assert said("poster", "actors.jpg") == ("en", 1, "extra_text")
    assert said("poster", "de.jpg") == ("de", None, None)
    assert said("upright", "up.jpg") == ("zxx", 0, "clean")
    assert said("upright", "up2.jpg") == (None, None, None)
    assert said("logo", "dark.png")[2] == "dark_logo"
    assert said("logo", "light.png")[2] == "clean"


def test_hand_picks_are_marked_wherever_they_come_from(kept):
    amazon = "https://m.media-amazon.com/images/S/x.jpg"
    rows = _by(artwork_pool.rows("anime:111", ("tv", 1), {
        "poster": tmdb.url("/de.jpg"), "fanart": tmdb.url("/back.jpg"), "landscape": amazon, "logo": tmdb.url("/ja.png"),
        "season:1": tmdb.url("/en.jpg")}))
    assert sorted(key for key, row in rows.items() if row["by_hand"]) == [
        ("backdrop", "back.jpg"), ("landscape", "x.jpg"), ("logo", "ja.png"), ("poster", "de.jpg")]
    # Japanese writing alone is not a title anyone here reads, chosen or not.
    assert ("poster", "lies.jpg") not in _by(artwork_pool.rows("anime:111", ("tv", 1), {"poster": tmdb.url("/lies.jpg")}))


@pytest.fixture
def index(tmp_path, monkeypatch, kept):
    target = tmp_path / "library.db"
    monkeypatch.setattr(library_index, "path", lambda: target)
    monkeypatch.setattr(library_index, "_anime", lambda rows: None)
    monkeypatch.setattr(library_index, "_pictures", lambda folders: {})
    monkeypatch.setattr(library_index, "_subtitles_by_dir", lambda roots: {})
    monkeypatch.setattr(tmdb_details, "load", lambda: {})
    monkeypatch.setattr(mas_artwork, "load", lambda: {"movie:550": {"poster": tmdb.url("/de.jpg")}})
    return target


def _film() -> dict:
    path = "/lib/movies/Fight Club (1999)/Fight Club (1999).mkv"
    return {"key": "Fight Club (1999)", "title": "Fight Club", "tmdb_id": 550, "year": 1999, "folders": ["Fight Club (1999)"],
            "roots": ["/lib/movies"], "files": [{"path": path, "rel_path": path[len("/lib/movies/"):], "root": "/lib/movies", "size": 1, "mtime": 1.0}]}


def _ask(target, sql: str) -> list[tuple]:
    db = sqlite3.connect(target)
    try:
        return db.execute(sql).fetchall()
    finally:
        db.close()


def test_the_index_holds_a_titles_pictures_as_one_change(index, kept):
    library_index.build({"movies": [_film()], "shows": []})
    assert _ask(index, "SELECT title_id, slot, url FROM artwork_pool WHERE by_hand = 1") == [("tmdb:movie:550", "poster", tmdb.url("/de.jpg"))]
    assert _ask(index, "SELECT COUNT(*), COUNT(DISTINCT seq) FROM artwork_pool") == [(9, 1)]
    assert _ask(index, "SELECT key, op FROM changes WHERE kind = 'artwork_pool'") == [("tmdb:movie:550", "upsert")]
    assert library_index.build({"movies": [_film()], "shows": []}) == {"upserted": 0, "deleted": 0}
    # A picture TMDB took away goes with the title's next rows.
    kept["backdrops"] = kept["backdrops"][:1]
    assert library_index.build({"movies": [_film()], "shows": []})["upserted"] == 1
    assert _ask(index, "SELECT COUNT(*) FROM artwork_pool WHERE slot = 'backdrop'") == [(0,)]
    library_index.build({"movies": [], "shows": []})
    assert _ask(index, "SELECT COUNT(*) FROM artwork_pool") == [(0,)]


def _reading(monkeypatch, answer) -> list[str]:
    asked: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        asked.append(request.url.path)
        return answer(request)

    async def nobody() -> bool:
        return False

    monkeypatch.setattr(net, "async_client", lambda **_: httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(jellyfin, "watching", nobody)
    monkeypatch.setattr(artwork_pick, "available", lambda: True)
    monkeypatch.setattr(artwork_pool, "_FAILED", set())
    return asked


def test_textless_pictures_are_read_once_and_a_missing_one_is_never_called_textless(index, monkeypatch):
    library_index.build({"movies": [_film()], "shows": []})
    asked = _reading(monkeypatch, lambda request: httpx.Response(404 if "back" in request.url.path else 200, content=b"x"))
    monkeypatch.setattr(artwork_pick, "read_words", lambda data: ["A TAGLINE"])
    kept: dict[str, list[str]] = {}
    monkeypatch.setattr(artwork_pick, "_keep", kept.__setitem__)
    monkeypatch.setattr(artwork_pick, "flush", lambda: None)
    assert asyncio.run(artwork_pool.read(index)) == {"read": 1, "left": 1}
    assert sorted(asked) == ["/t/p/w500/up2.jpg", "/t/p/w780/back.jpg"]
    assert kept == {"/up2.jpg": ["A TAGLINE"]}
    # The one TMDB no longer has is not asked again.
    assert [url for _slot, url in artwork_pool.unread(index)] == [tmdb.url("/up2.jpg")]


def test_nothing_is_read_while_someone_watches_or_before_the_first_build(index, monkeypatch, tmp_path):
    library_index.build({"movies": [_film()], "shows": []})
    asked = _reading(monkeypatch, lambda request: httpx.Response(200, content=b"x"))

    async def somebody() -> bool:
        return True

    monkeypatch.setattr(jellyfin, "watching", somebody)
    assert asyncio.run(artwork_pool.read(index))["read"] == 0
    assert asked == []
    assert artwork_pool.unread(tmp_path / "none.db") == []


def test_a_stray_mark_is_not_text():
    assert not artwork_pool.has_words([])
    assert not artwork_pool.has_words(["l", "-"])
    assert artwork_pool.has_words(["THE"])
    assert artwork_pool.has_words(["惡華"])
