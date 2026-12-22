"""The artwork lab: the choice explained step by step, and redone with other numbers without changing the one in use."""

from __future__ import annotations

from bankai.web import artwork_lab, artwork_pick, mas_artwork


def _kept() -> dict:
    return {
        "titles": {"en": "Bright", "original": "Bright"},
        "posters": [
            {"path": "/ad.jpg", "lang": "en", "votes": 5.0, "count": 3, "w": 1000, "h": 1500},
            {"path": "/clean.jpg", "lang": "en", "votes": 4.0, "count": 2, "w": 1000, "h": 1500},
        ],
        "backdrops": [{"path": "/plain.jpg", "lang": None, "votes": 5.0, "count": 1, "w": 1920, "h": 1080}],
        "logos": [
            {"path": "/dark.png", "lang": "en", "votes": 5.0, "count": 1},
            {"path": "/light.png", "lang": "en", "votes": 4.0, "count": 1},
        ],
    }


def _setup(monkeypatch, readings: dict[str, list[str]]) -> None:
    monkeypatch.setattr(artwork_pick, "_readings", lambda: readings)
    monkeypatch.setattr(artwork_pick, "available", lambda: True)
    monkeypatch.setattr(artwork_pick, "_tones", lambda: {"/dark.png": 0.1, "/light.png": 0.9})
    monkeypatch.setattr(mas_artwork.tmdb, "images", lambda kind, tmdb_id: _kept())
    monkeypatch.setattr(mas_artwork, "chosen", lambda kind, tmdb_id: {})


def _slot(report: dict, name: str) -> dict:
    return next(slot for slot in report["slots"] if slot["slot"] == name)


def test_the_steps_say_why_each_picture_was_passed_over(monkeypatch) -> None:
    _setup(monkeypatch, {"/ad.jpg": ["WILL", "SMITH", "BRIGHT"], "/clean.jpg": ["BRIGHT"]})
    report = artwork_lab.explain("movie", 1, "en", artwork_pick.Tuning(title_language="en"))
    poster = _slot(report, "poster")
    assert poster["verdict"] == "clean" and poster["url"].endswith("/clean.jpg")
    assert "advertisement" in poster["steps"][0] and "SMITH" in poster["steps"][0]
    first = poster["candidates"][0]
    assert first["extra"] == 9 and [word["extra"] for word in first["words"]] == [True, True, False]
    logo = _slot(report, "logo")
    assert logo["url"].endswith("/light.png") and "dark" in logo["steps"][0]
    assert not any(slot["changed"] for slot in report["slots"])


def test_other_numbers_change_the_choice_and_say_so(monkeypatch) -> None:
    _setup(monkeypatch, {"/ad.jpg": ["WILL", "SMITH", "BRIGHT"], "/clean.jpg": ["BRIGHT"]})
    loose = artwork_pick.Tuning(slack=20, dark=0.05, title_language="en")
    monkeypatch.setattr(artwork_pick, "TUNING", artwork_pick.Tuning(title_language="en"))
    report = artwork_lab.explain("movie", 1, "en", loose)
    poster = _slot(report, "poster")
    assert poster["url"].endswith("/ad.jpg") and poster["url_now"].endswith("/clean.jpg") and poster["changed"]
    assert _slot(report, "logo")["url"].endswith("/dark.png")


def test_tuning_from_query_parameters() -> None:
    tuning = artwork_lab.tuning_from({"slack": "7", "dark": "0.5", "textless_thumb": "false", "title_language": "de", "look": ""})
    assert (tuning.slack, tuning.dark, tuning.textless_thumb, tuning.title_language) == (7, 0.5, False, "de")
    assert tuning.look == artwork_pick.TUNING.look
