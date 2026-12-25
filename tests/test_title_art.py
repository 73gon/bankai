"""The pictures and facts the UI draws library titles with (web/title_art.py)."""

import sqlite3

import pytest

from bankai.web import library_index, title_art


@pytest.fixture
def index(tmp_path, monkeypatch):
    path = tmp_path / "library.db"
    monkeypatch.setattr(library_index, "path", lambda: path)
    monkeypatch.setattr(title_art, "_KEPT", {"stamp": None, "titles": []})
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE titles (id TEXT, kind TEXT, library TEXT, name TEXT, year INTEGER, tmdb_id INTEGER, anilist_id INTEGER,
            anilist_ids TEXT, rating REAL, runtime INTEGER, age_rating TEXT, genres TEXT, original_title TEXT,
            trailer_youtube TEXT, imdb_id TEXT);
        CREATE TABLE title_text (title_id TEXT, lang TEXT, title TEXT, plot TEXT, tagline TEXT);
        CREATE TABLE people (title_id TEXT, ord INTEGER, role TEXT, name TEXT, character TEXT);
        CREATE TABLE artwork_pool (title_id TEXT, slot TEXT, url TEXT, lang TEXT, vote_average REAL, vote_count INTEGER,
            by_hand INTEGER, verdict TEXT);
        CREATE TABLE files (path TEXT, title_id TEXT, container TEXT, duration REAL, video_codec TEXT, bit_depth INTEGER,
            width INTEGER, height INTEGER, hdr TEXT, size INTEGER, probed INTEGER);
        CREATE TABLE tracks (path TEXT, idx INTEGER, kind TEXT, lang TEXT, codec TEXT, channels INTEGER, name TEXT, forced INTEGER);
        INSERT INTO files VALUES ('/f/Heat.mkv', 'tmdb:movie:1', 'mkv', 10200, 'hevc', 10, 3840, 2160, 'HDR10', 9, 1),
            ('/f/new.mkv', 'tmdb:movie:1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, 0);
        INSERT INTO tracks VALUES ('/f/Heat.mkv', 2, 'audio', 'eng', 'dts', 6, NULL, 0), ('/f/Heat.mkv', 1, 'audio', 'ger', 'eac3', 6, NULL, 0);
        INSERT INTO titles (id, kind, library, name, year, tmdb_id, genres) VALUES ('tmdb:movie:1', 'movie', 'movies', 'Heat', 1995, 1, '["Crime"]');
        INSERT INTO title_text VALUES ('tmdb:movie:1', 'en', 'Heat', 'Cops and robbers.', NULL);
        INSERT INTO people VALUES ('tmdb:movie:1', 0, 'cast', 'Al Pacino', 'Hanna');
        INSERT INTO artwork_pool VALUES
            ('tmdb:movie:1', 'backdrop', 'voted', NULL, 9, 50, 0, NULL),
            ('tmdb:movie:1', 'backdrop', 'clean', 'zxx', 5, 3, 0, 'clean'),
            ('tmdb:movie:1', 'logo', 'dark', 'en', 9, 50, 0, 'dark_logo'),
            ('tmdb:movie:1', 'logo', 'light', 'de', 5, 3, 0, NULL),
            ('tmdb:movie:1', 'poster', 'best', 'en', 9, 50, 0, 'clean'),
            ('tmdb:movie:1', 'poster', 'mine', 'en', 1, 1, 1, NULL);
    """)
    db.commit()
    db.close()
    return path


def test_the_best_picture_of_each_slot(index):
    (title,) = title_art.every()
    assert (title["backdrop"], title["logo"], title["poster"]) == ("clean", "light", "mine")
    assert title["tmdb_id"] == 1 and title["anilist_ids"] == []


def test_kept_until_the_index_changes(index):
    first = title_art.every()
    assert title_art.every() is first


def test_a_titles_facts(index):
    found = title_art.one("tmdb:movie:1")
    assert found["text"]["en"]["plot"] == "Cops and robbers."
    assert found["genres"] == ["Crime"] and found["people"][0]["name"] == "Al Pacino"
    (file,) = found["files"]
    assert file["video_codec"] == "hevc" and [track["lang"] for track in file["tracks"]] == ["ger", "eng"]
    assert title_art.one("tmdb:movie:2") is None


def test_no_index_yet(tmp_path, monkeypatch):
    monkeypatch.setattr(library_index, "path", lambda: tmp_path / "none.db")
    assert title_art.every() == [] and title_art.one("x") is None
