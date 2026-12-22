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


CARDS = {"movies": [{"tmdb_id": 1, "title": "Bright", "key": "Bright (2017)", "files": [{"root": "/x/movies_en"}]}]}


def test_the_board_flags_what_deserves_a_look_and_shows_what_other_rules_change(monkeypatch) -> None:
    _setup(monkeypatch, {"/ad.jpg": ["WILL", "SMITH", "BRIGHT"], "/clean.jpg": ["WILL", "SMITH"]})
    row = artwork_lab.board(CARDS)["titles"][0]
    assert row["flags"] == {"poster": ["ad"], "landscape": ["none"]} and "after" not in row
    row = artwork_lab.board(CARDS, artwork_pick.Tuning(dark=0.05))["titles"][0]
    assert list(row["after"]) == ["logo"] and row["after"]["logo"]["url"].endswith("/dark.png")
    # By hand: neither flagged nor changed.
    monkeypatch.setattr(mas_artwork, "load", lambda: {"movie:1": {"poster": "http://x/p.jpg", "logo": "http://x/l.png"}})
    row = artwork_lab.board(CARDS, artwork_pick.Tuning(dark=0.05))["titles"][0]
    assert row["art"]["poster"]["by_hand"] and list(row["flags"]) == ["landscape"] and "after" not in row


def test_saved_rules_are_what_the_library_goes_by() -> None:
    assert artwork_pick.in_use() == artwork_pick.TUNING
    artwork_pick.save_rules(artwork_pick.Tuning(wide=1.6, slack=5))
    assert (artwork_pick.in_use().wide, artwork_pick.in_use().slack, artwork_pick.in_use().look) == (1.6, 5, artwork_pick.TUNING.look)
    artwork_pick.save_rules(artwork_pick.TUNING)
    assert artwork_pick.in_use() == artwork_pick.TUNING


def test_a_wide_logo_goes_before_a_taller_one_of_its_language(monkeypatch) -> None:
    monkeypatch.setattr(artwork_pick, "_tones", lambda: {"/tall.png": 0.9, "/wide.png": 0.9, "/dark.png": 0.1, "/de.png": 0.9})
    tall, wide = {"path": "/tall.png", "w": 500, "h": 500}, {"path": "/wide.png", "w": 900, "h": 300}
    dark, other = {"path": "/dark.png", "w": 900, "h": 200}, {"path": "/de.png", "w": 900, "h": 200}
    rules = artwork_pick.Tuning(wide=1.6)
    assert artwork_pick.light_first([[tall, dark, wide]], tuning=artwork_pick.Tuning()) is tall
    assert artwork_pick.light_first([[tall, dark, wide]], tuning=rules) is wide
    # The language goes before the shape.
    assert artwork_pick.light_first([[tall, dark], [other]], tuning=rules) is tall
