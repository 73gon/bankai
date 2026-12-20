"""The library index ZonTV reads (library.db): its rows, its change log, its "added" dates, and the
facts it takes from TMDB and ffprobe."""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

import pytest

from bankai.metadata import tmdb_details
from bankai.web import file_probe, jellyfin, library_index


@pytest.fixture
def index(tmp_path, monkeypatch):
    target = tmp_path / "library.db"
    monkeypatch.setattr(library_index, "path", lambda: target)
    monkeypatch.setattr(library_index, "_anime", lambda rows: None)
    monkeypatch.setattr(library_index, "_pictures", lambda folders: {})
    monkeypatch.setattr(library_index, "_subtitles_by_dir", lambda roots: {})
    return target


def _rows(target: Path, sql: str, *args) -> list[tuple]:
    db = sqlite3.connect(target)
    try:
        return db.execute(sql, args).fetchall()
    finally:
        db.close()


def _film(tmdb_id: int = 389, path: str = "/lib/movies/12 Angry Men (1957)/12 Angry Men (1957).mkv") -> dict:
    return {
        "key": "12 Angry Men (1957)", "title": "12 Angry Men", "tmdb_id": tmdb_id, "year": 1957,
        "folders": ["12 Angry Men (1957)"], "roots": ["/lib/movies"],
        "files": [{"path": path, "rel_path": path.split("/lib/movies/")[1], "root": "/lib/movies", "size": 10, "mtime": 1.0}],
    }


def _show() -> dict:
    episodes = [
        {"path": f"/lib/shows/Show/Season 01/Show - S01E0{n}.mkv", "rel_path": f"Show/Season 01/Show - S01E0{n}.mkv",
         "root": "/lib/shows", "size": 5, "mtime": 2.0, "season_number": 1, "episode": n}
        for n in (1, 2)
    ]
    episodes.append({"season_number": 1, "episode": 3, "missing": True})
    # A season named by its year: the library page does not read it, the file name says it.
    episodes.append({"path": "/lib/shows/Show/Season 1940/Show - S1940E01.mkv", "rel_path": "Show/Season 1940/Show - S1940E01.mkv",
                     "root": "/lib/shows", "size": 5, "mtime": 2.0, "season_number": None, "episode": None})
    return {"key": "Show", "title": "Show", "tmdb_id": 77, "year": 2020, "folders": ["Show"], "roots": ["/lib/shows"],
            "episodes": episodes}


def _details(monkeypatch, rows: dict[str, dict]) -> None:
    monkeypatch.setattr(tmdb_details, "load", lambda: rows)


def test_a_first_build_holds_films_shows_episodes_and_files(index, monkeypatch):
    _details(monkeypatch, {
        "movie:389": {"text": {"en": {"title": "12 Angry Men", "plot": "A jury."}, "de": {"title": "Die zwölf Geschworenen", "plot": "Eine Jury."}},
                      "collection": {"id": 5, "name": "Jury Collection"}, "keywords": ["jury"], "trailer": "abc", "fsk": "12",
                      "people": [{"role": "director", "name": "Sidney Lumet", "person": 1}]},
        "tv:77": {"season_list": [{"number": 1, "episodes": 10, "name": "Season 1"}],
                  "seasons": {"1": {"name": {"en": "Season 1", "de": "Staffel 1"},
                                    "episodes": {"1": {"text": {"de": {"title": "Anfang", "plot": None}}, "air_date": "2020-01-01", "still": "/s.jpg"}}}}},
    })
    counts = library_index.build({"movies": [_film()], "shows": [_show()]})
    assert counts["deleted"] == 0
    film = _rows(index, "SELECT name, age_rating, collection_tmdb_id, collection_name, keywords, trailer_youtube FROM titles WHERE id = 'tmdb:movie:389'")
    assert film == [("12 Angry Men", "FSK-12", 5, "Jury Collection", '["jury"]', "abc")]
    assert _rows(index, "SELECT lang, title FROM title_text WHERE title_id = 'tmdb:movie:389' ORDER BY lang") == [
        ("de", "Die zwölf Geschworenen"), ("en", "12 Angry Men")]
    assert _rows(index, "SELECT role, name FROM people") == [("director", "Sidney Lumet")]
    # The episode not on disk is not in the index; the year season is.
    assert _rows(index, "SELECT id FROM episodes ORDER BY id") == [
        ("tmdb:tv:77:s1940e1",), ("tmdb:tv:77:s1e1",), ("tmdb:tv:77:s1e2",)]
    assert _rows(index, "SELECT episode_count, episodes_in_library, name_de FROM seasons WHERE id = 'tmdb:tv:77:s1'") == [(10, 2, "Staffel 1")]
    assert _rows(index, "SELECT title FROM episode_text WHERE episode_id = 'tmdb:tv:77:s1e1'") == [("Anfang",)]
    assert len(_rows(index, "SELECT path FROM files")) == 4
    assert _rows(index, "SELECT value FROM meta WHERE key IN ('schema_version', 'min_seq') ORDER BY key") == [("0",), ("1",)]


def test_unchanged_rows_are_not_written_again_and_a_gone_one_leaves_a_tombstone(index, monkeypatch):
    _details(monkeypatch, {})
    library_index.build({"movies": [_film(), _film(550, "/lib/movies/Fight Club (1999)/Fight Club (1999).mkv")], "shows": []})
    last = int(_rows(index, "SELECT value FROM meta WHERE key = 'last_seq'")[0][0])
    db = sqlite3.connect(index)
    db.execute("UPDATE meta SET value = '2000-01-01T00:00:00Z' WHERE key = 'refreshed_at'")
    db.commit()
    db.close()
    assert library_index.build({"movies": [_film(), _film(550, "/lib/movies/Fight Club (1999)/Fight Club (1999).mkv")], "shows": []}) == {"upserted": 0, "deleted": 0}
    # Nothing changed, and the pass still says it looked.
    assert _rows(index, "SELECT value FROM meta WHERE key = 'refreshed_at'")[0][0] > "2026"
    library_index.build({"movies": [_film()], "shows": []})
    gone = _rows(index, "SELECT kind, key, op FROM changes WHERE seq > ? ORDER BY seq", last)
    assert ("title", "tmdb:movie:550", "delete") in gone
    assert ("file", "/lib/movies/Fight Club (1999)/Fight Club (1999).mkv", "delete") in gone
    assert _rows(index, "SELECT id FROM titles") == [("tmdb:movie:389",)]


def test_added_comes_from_jellyfin_on_the_first_build_and_survives_a_rename(index, monkeypatch):
    _details(monkeypatch, {})
    film = _film()
    library_index.build({"movies": [film], "shows": []}, {film["files"][0]["path"]: "2025-03-04T05:06:07.1234567Z"})
    assert _rows(index, "SELECT added_at FROM titles") == [("2025-03-04T05:06:07Z",)]
    # Renamed: another path, the same title; its "added" is kept.
    moved = _film(path="/lib/movies/12 Angry Men (1957) {tmdb-389}/12 Angry Men (1957).mkv")
    library_index.build({"movies": [moved], "shows": []})
    assert _rows(index, "SELECT added_at FROM titles") == [("2025-03-04T05:06:07Z",)]


def test_a_show_is_added_when_its_first_episode_was(index, monkeypatch):
    _details(monkeypatch, {})
    show = _show()
    first = {show["episodes"][0]["path"]: "2024-01-01T00:00:00Z", show["episodes"][1]["path"]: "2024-02-01T00:00:00Z"}
    library_index.build({"movies": [], "shows": [show]}, first)
    assert _rows(index, "SELECT added_at FROM titles") == [("2024-01-01T00:00:00Z",)]
    assert _rows(index, "SELECT added_at FROM episodes WHERE id = 'tmdb:tv:77:s1e2'") == [("2024-02-01T00:00:00Z",)]


def test_old_changes_are_trimmed_and_min_seq_says_so(index, monkeypatch):
    _details(monkeypatch, {})
    library_index.build({"movies": [_film()], "shows": []})
    db = sqlite3.connect(index)
    db.execute("UPDATE changes SET at = ?", (time.time() - 40 * 86400,))
    db.commit()
    db.close()
    library_index.build({"movies": [_film(550, "/lib/movies/Fight Club (1999)/Fight Club (1999).mkv")], "shows": []})
    min_seq = int(_rows(index, "SELECT value FROM meta WHERE key = 'min_seq'")[0][0])
    assert min_seq > 0
    assert all(seq > min_seq for (seq,) in _rows(index, "SELECT seq FROM changes"))


def test_a_file_carries_its_probe_and_tracks(index, monkeypatch):
    _details(monkeypatch, {})
    film = _film()
    monkeypatch.setattr(file_probe, "load", lambda: {film["files"][0]["path"]: {
        "size": 10, "mtime": 1.0, "video_codec": "hevc", "hdr": "DV", "dv_profile": 8, "bit_depth": 10,
        "streams": [{"index": 1, "kind": "audio", "lang": "ger", "codec": "eac3", "channels": 6, "default": True}],
    }})
    library_index.build({"movies": [film], "shows": []})
    assert _rows(index, "SELECT probed, video_codec, hdr, dv_profile, bit_depth FROM files") == [(1, "hevc", "DV", 8, 10)]
    assert _rows(index, "SELECT idx, kind, lang, channels, is_default FROM tracks") == [(1, "audio", "ger", 6, 1)]


def test_a_subtitle_file_beside_a_video_is_a_sidecar():
    video = Path("/lib/Film (2000)/Film (2000).mkv")
    assert library_index._sidecar(video, "Film (2000).de.forced.srt") == {
        "path": "/lib/Film (2000)/Film (2000).de.forced.srt", "file_path": str(video), "lang": "de", "forced": 1, "sdh": 0, "format": "srt"}
    assert library_index._sidecar(video, "Film (2000).en.sdh.ass")["sdh"] == 1
    assert library_index._sidecar(video, "Other.de.srt") is None


@pytest.mark.parametrize(
    ("video", "hdr", "profile"),
    [
        ({"codec_type": "video", "color_transfer": "smpte2084", "pix_fmt": "yuv420p10le"}, "HDR10", None),
        ({"codec_type": "video", "color_transfer": "smpte2084", "side_data_list": [{"side_data_type": "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)"}]}, "HDR10+", None),
        ({"codec_type": "video", "side_data_list": [{"side_data_type": "DOVI configuration record", "dv_profile": 8}]}, "DV", 8),
        ({"codec_type": "video", "color_transfer": "arib-std-b67"}, "HLG", None),
        ({"codec_type": "video", "pix_fmt": "yuv420p"}, "SDR", None),
    ],
)
def test_the_probe_tells_hdr_apart(video, hdr, profile):
    facts = file_probe.parse({"format": {"format_name": "matroska,webm", "duration": "60.5"}, "streams": [video]})
    assert (facts["hdr"], facts["dv_profile"], facts["container"], facts["duration"]) == (hdr, profile, "matroska", 60.5)


def test_tmdb_details_keep_the_german_trailer_first_and_the_collection():
    record = {
        "title": "Film", "overview": "Plot.", "belongs_to_collection": {"id": 9, "name": "Film Collection"},
        "keywords": {"keywords": [{"name": "heist"}]},
        "videos": {"results": [
            {"site": "YouTube", "type": "Trailer", "key": "EN", "iso_639_1": "en", "official": True},
            {"site": "YouTube", "type": "Trailer", "key": "DE", "iso_639_1": "de", "official": True},
            {"site": "YouTube", "type": "Teaser", "key": "T", "iso_639_1": "de"},
        ]},
        "translations": {"translations": [{"iso_639_1": "de", "iso_3166_1": "DE", "data": {"title": "Der Film", "overview": "Handlung."}}]},
        "release_dates": {"results": [{"iso_3166_1": "DE", "release_dates": [{"certification": "16"}]}]},
        "credits": {"cast": [{"name": f"Actor {n}", "id": n, "order": n} for n in range(15)]},
    }
    row = tmdb_details._trim(record, "movie")
    assert row["trailer"] == "DE"
    assert row["collection"] == {"id": 9, "name": "Film Collection"}
    assert row["keywords"] == ["heist"]
    assert row["fsk"] == "16"
    assert row["text"]["de"]["title"] == "Der Film" and row["text"]["en"]["title"] == "Film"
    assert len([p for p in row["people"] if p["role"] == "cast"]) == 10


def test_jellyfin_paths_become_bankai_paths():
    assert jellyfin.local_path("G:\\media\\movies\\Film (2000)\\Film (2000).mkv") == "/mnt/g/media/movies/Film (2000)/Film (2000).mkv"
    assert jellyfin.local_path("/mnt/g/media/x.mkv") == "/mnt/g/media/x.mkv"


def test_stills_are_wanted_for_episodes_without_one(tmp_path, monkeypatch):
    show = _show()
    _details(monkeypatch, {"tv:77": {"seasons": {"1": {"episodes": {"1": {"still": "/a.jpg"}, "2": {"still": None}}}}}})
    monkeypatch.setattr(library_index, "_stills_path", lambda: tmp_path / "episode_stills.json")
    wanted = library_index._wanted_stills({"shows": [show]})
    assert wanted == [(Path("/lib/shows/Show/Season 01/Show - S01E01-thumb.jpg"), "/a.jpg")]
    (tmp_path / "episode_stills.json").write_text(json.dumps({str(wanted[0][0]): "/a.jpg"}))
    assert library_index._wanted_stills({"shows": [show]}) == []


def test_a_two_episode_file_is_one_episode_numbered_by_its_first(index, monkeypatch):
    _details(monkeypatch, {})
    path = "/lib/shows/Show/Season 07/Show - S07E14-E15.mkv"
    row = {"path": path, "rel_path": "Show/Season 07/Show - S07E14-E15.mkv", "root": "/lib/shows", "size": 1, "mtime": 1.0}
    # The library page lists it once per episode.
    show = {"key": "Show", "title": "Show", "tmdb_id": 77, "folders": ["Show"], "roots": ["/lib/shows"], "episodes": [
        {**row, "season_number": 7, "episode": 14, "episode_last": 15}, {**row, "season_number": 7, "episode": 15, "episode_last": 15}]}
    library_index.build({"movies": [], "shows": [show]})
    assert _rows(index, "SELECT id, number, number_last FROM episodes") == [("tmdb:tv:77:s7e14", 14, 15)]
    assert _rows(index, "SELECT episode_id FROM files") == [("tmdb:tv:77:s7e14",)]


def test_the_second_half_of_a_split_episode_comes_from_the_folder(index, monkeypatch):
    _details(monkeypatch, {})
    a = "/lib/shows/SpongeBob/Season 07/SpongeBob.S07E127a.Tentakel.TV.mkv"
    b = "/lib/shows/SpongeBob/Season 07/SpongeBob.S07E127b.Ich.liebe.tanzen.mkv"
    show = {"key": "SpongeBob", "title": "SpongeBob", "tmdb_id": 387, "folders": ["SpongeBob"], "roots": ["/lib/shows"], "episodes": [
        {"path": a, "rel_path": a[len("/lib/shows/"):], "root": "/lib/shows", "season_number": 7, "episode": 127}]}
    monkeypatch.setattr(library_index, "_walked", lambda roots: {"/lib/shows/SpongeBob": [
        {"path": p, "rel_path": p[len("/lib/shows/"):], "root": "/lib/shows", "size": 1, "mtime": 1.0} for p in (a, b)]})
    library_index.build({"movies": [], "shows": [show]})
    assert _rows(index, "SELECT id, number, part FROM episodes ORDER BY id") == [
        ("tmdb:tv:387:s7e127a", 127, "a"), ("tmdb:tv:387:s7e127b", 127, "b")]
    assert len(_rows(index, "SELECT path FROM files")) == 2


def test_the_german_title_falls_back_as_jellyfin_does():
    # No German translation of the title: TMDB's German record shows the original (English) one.
    batman = {"title": "The Batman", "original_title": "The Batman", "original_language": "en", "overview": "Handlung.",
              "translations": {"translations": [{"iso_639_1": "de", "iso_3166_1": "DE", "data": {"title": "", "overview": "Handlung."}}]}}
    assert tmdb_details._trim(batman, "movie")["text"]["de"]["title"] == "The Batman"
    # A Japanese original is no German title: the English one stands in.
    anime = {"name": "進撃の巨人", "original_name": "進撃の巨人", "original_language": "ja",
             "translations": {"translations": [{"iso_639_1": "en", "iso_3166_1": "US", "data": {"name": "Attack on Titan"}}]}}
    assert tmdb_details._trim(anime, "tv")["text"]["de"]["title"] == "Attack on Titan"
    german = {"title": "2012", "original_title": "2012", "original_language": "en",
              "translations": {"translations": [{"iso_639_1": "de", "iso_3166_1": "DE", "data": {"title": "2012 - Das Ende der Welt"}}]}}
    assert tmdb_details._trim(german, "movie")["text"]["de"]["title"] == "2012 - Das Ende der Welt"
