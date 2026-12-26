"""The library doctor (web.library_doctor): problems gathered per title, worst first."""

from __future__ import annotations

from bankai.web import library_doctor

ROOTS = {"anime": ["/g/anime"], "shows": ["/g/shows", "/e/shows"], "movies": ["/e/movies"]}


def test_problems_are_gathered_per_title_worst_first():
    anime = [
        {"key": "Log Horizon", "folders": ["Log Horizon"], "verify_wrong": 2, "upgrade_available_count": 1},
        {"key": "Ranma", "folders": ["Ranma (2024)"], "missing_available_count": 13},
        {"key": "Fine", "folders": ["Fine"]},
    ]
    mas = {
        "shows": [{"key": "Clone Wars", "tmdb_id": 1, "roots": ["/g/shows", "/e/shows"], "twice": 2, "folders": ["Clone Wars"]},
                  {"key": "Shared out", "tmdb_id": 2, "roots": ["/g/shows", "/e/shows"], "twice": 0, "folders": ["Shared out"]}],
        "movies": [{"key": "Film (2001)", "tmdb_id": None, "folders": ["Film (2001)"]}],
    }
    inventory = {
        "/g/shows/Clone Wars/S01E01.mkv": {"scope": "shows", "unreadable": True},
        "/g/anime/Ranma (2024)/Season 01/E01.mkv": {"scope": "anime", "tracks": [{"kind": "audio", "lang": "und"}]},
        "/g/anime/Fine/E01.mkv": {"scope": "anime", "tracks": [{"kind": "audio", "lang": "jpn"}]},
    }
    duplicates = [{"files": [{"path": "/e/movies/Film (2001)/Film (2001).mkv"}, {"path": "/e/movies/Film (2001)/copy.mkv"}],
                   "spare_bytes": 4_000_000_000}]
    out = library_doctor.report(anime, mas, inventory, duplicates, ROOTS)
    order = [(row["scope"], row["key"]) for row in out["titles"]]
    assert order == [("shows", "Clone Wars"), ("anime", "Log Horizon"), ("movies", "Film (2001)"), ("anime", "Ranma")]
    clone = out["titles"][0]
    assert [issue["kind"] for issue in clone["issues"]] == ["unreadable", "twice"]
    film = out["titles"][2]
    assert {issue["kind"] for issue in film["issues"]} == {"duplicate", "unmatched"}
    assert "3.7 GiB to free" in next(i["text"] for i in film["issues"] if i["kind"] == "duplicate")
    assert film["link"] == "/mas/library?movie=Film (2001)"
    ranma = out["titles"][3]
    assert {issue["kind"] for issue in ranma["issues"]} == {"missing", "unknown_audio"}
    assert out["counts"]["unreadable"] == 1 and "Fine" not in {row["key"] for row in out["titles"]}
