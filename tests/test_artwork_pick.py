"""Posters and thumbs with the title on them: the language wanted, clean pictures over cinema advertisements."""

from __future__ import annotations

from pathlib import Path

import pytest

from bankai.web import anime_artwork, artwork_pick, mas_artwork

FIGHT_CLUB = {"en": "Fight Club", "de": "Fight Club", "original": "Fight Club"}
SPIRITED = {"en": "Spirited Away", "de": "Chihiros Reise ins Zauberland", "original": "千と千尋の神隠し"}
WICK = {"en": "John Wick: Chapter 4", "de": "John Wick: Kapitel 4"}


@pytest.mark.parametrize(
    ("words", "titles", "clean"),
    [
        (["SPIRITEDAWAY"], SPIRITED, True),
        (["CHIHIRO", "S", "REISEINSZAUBERLAND"], SPIRITED, True),
        (["JOHN WICK", "CHAPTER4"], WICK, True),
        (["JOHN WACK", "KAPITEL"], WICK, True),  # a letter misread
        (["FGH"], FIGHT_CLUB, True),
        (["BRAD PITT", "EDWARDNORTON", "CHTCLUB"], FIGHT_CLUB, False),  # actors over the title
        (["UBERMUT.CHAOS.SEIFE"], FIGHT_CLUB, False),  # a tagline
        (["IN CINEMAS OCTOBER 15"], FIGHT_CLUB, False),
        (["KEANU REEVES"], WICK, False),
    ],
)
def test_a_clean_picture_carries_the_title_alone(words, titles, clean):
    assert (artwork_pick.extra_letters(words, titles) <= artwork_pick._SLACK) is clean


def test_language_follows_the_library_and_the_german_title():
    # The English libraries always English.
    assert artwork_pick.languages("en", SPIRITED, "auto") == ["en", "de"]
    # The German ones: English where the titles are one name, German where they differ.
    assert artwork_pick.languages("de", FIGHT_CLUB, "auto") == ["en", "de"]
    assert artwork_pick.languages("de", SPIRITED, "auto") == ["de", "en"]
    assert artwork_pick.languages("de", {"en": "Iron-Man", "de": "Iron Man"}, "auto") == ["en", "de"]
    # Or as the setting says.
    assert artwork_pick.languages("de", FIGHT_CLUB, "de") == ["de", "en"]
    assert artwork_pick.languages("de", SPIRITED, "en") == ["en", "de"]


def _reading(monkeypatch, readings: dict[str, list[str]]) -> None:
    monkeypatch.setattr(artwork_pick, "_readings", lambda: readings)
    monkeypatch.setattr(artwork_pick, "available", lambda: True)


def test_choose_takes_the_first_clean_picture_in_language_order(monkeypatch):
    items = [
        {"path": "/de-ad.jpg", "lang": "de"},
        {"path": "/en-ad.jpg", "lang": "en"},
        {"path": "/en-clean.jpg", "lang": "en"},
        {"path": "/textless.jpg", "lang": None},
    ]
    _reading(monkeypatch, {
        "/de-ad.jpg": ["BRAD PITT", "FIGHT CLUB"],
        "/en-ad.jpg": ["EDWARD NORTON", "FIGHT CLUB"],
        "/en-clean.jpg": ["FIGHT CLUB"],
    })
    item, verdict = artwork_pick.choose(items, ["de", "en"], FIGHT_CLUB)
    assert (item["path"], verdict) == ("/en-clean.jpg", "clean")


def test_choose_without_a_clean_picture_takes_the_best_advertisement(monkeypatch):
    items = [{"path": "/en-ad.jpg", "lang": "en"}, {"path": "/textless.jpg", "lang": None}]
    _reading(monkeypatch, {"/en-ad.jpg": ["BRAD PITT", "FIGHT CLUB"]})
    assert artwork_pick.choose(items, ["en", "de"], FIGHT_CLUB) == (items[0], "ad")
    # Nothing with text: nothing.
    assert artwork_pick.choose(items[1:], ["en", "de"], FIGHT_CLUB) == (None, "none")


def test_an_unread_picture_holds_its_place(monkeypatch):
    items = [{"path": "/en-ad.jpg", "lang": "en"}, {"path": "/en-unread.jpg", "lang": "en"}, {"path": "/en-clean.jpg", "lang": "en"}]
    _reading(monkeypatch, {"/en-ad.jpg": ["KEANU REEVES"], "/en-clean.jpg": ["JOHN WICK"]})
    assert artwork_pick.choose(items, ["en", "de"], WICK) == (items[1], "unread")


def test_without_the_reader_votes_decide(monkeypatch):
    monkeypatch.setattr(artwork_pick, "_readings", lambda: {})
    monkeypatch.setattr(artwork_pick, "available", lambda: False)
    items = [{"path": "/textless.jpg", "lang": None}, {"path": "/ja.jpg", "lang": "ja"}, {"path": "/en.jpg", "lang": "en"}]
    assert artwork_pick.choose(items, ["en", "de"], WICK) == (items[2], "clean")


def test_anime_poster_prefers_a_clean_tmdb_poster_then_the_anilist_cover(monkeypatch):
    _reading(monkeypatch, {"/ad.jpg": ["KEANU REEVES", "JOHN WICK"], "/clean.jpg": ["JOHN WICK"]})
    cover = {"url": "https://anilist/cover.jpg", "source": "anilist", "lang": None}
    ad = {"url": "https://tmdb/ad.jpg", "path": "/ad.jpg", "source": "tmdb", "lang": "en"}
    clean = {"url": "https://tmdb/clean.jpg", "path": "/clean.jpg", "source": "tmdb", "lang": "ja"}
    assert anime_artwork._automatic("poster", [cover, ad, clean], True, titles=WICK) == clean["url"]
    assert anime_artwork._automatic("poster", [cover, ad], True, titles=WICK) == cover["url"]
    # A thumb takes the advertisement with the title over a textless backdrop.
    textless = {"url": "https://tmdb/bare.jpg", "path": "/bare.jpg", "source": "tmdb", "lang": None}
    assert anime_artwork._automatic("landscape", [textless, ad], True, titles=WICK) == ad["url"]


def test_movies_and_shows_pick_per_folder_language(monkeypatch, tmp_path):
    german, english = tmp_path / "movies", tmp_path / "movies_en"
    card = {
        "files": [
            {"path": str(german / "Spirited Away (2001)" / "a.mkv"), "root": str(german), "rel_path": "Spirited Away (2001)/a.mkv"},
            {"path": str(english / "Spirited Away (2001)" / "a.mkv"), "root": str(english), "rel_path": "Spirited Away (2001)/a.mkv"},
        ]
    }
    kept = {
        "titles": SPIRITED,
        "posters": [{"path": "/en.jpg", "lang": "en"}, {"path": "/de.jpg", "lang": "de"}],
        "backdrops": [{"path": "/bare.jpg", "lang": None}],
    }
    monkeypatch.setattr(mas_artwork.tmdb, "images", lambda kind, tmdb_id: kept)
    monkeypatch.setattr(mas_artwork, "chosen", lambda kind, tmdb_id: {})
    monkeypatch.setattr(mas_artwork, "_ROOT_LANGUAGES", {str(german): "de", str(english): "en"})
    _reading(monkeypatch, {"/en.jpg": ["SPIRITED AWAY"], "/de.jpg": ["CHIHIROS", "REISE INS ZAUBERLAND"]})
    monkeypatch.setattr("bankai.web.anime_layout._pictures_path", lambda: tmp_path / "pictures.json")

    pictures, gone, verdicts = mas_artwork.plan("movie", 129, card)
    written = {Path(picture.path).parent.parent.name: picture.url for picture in pictures if picture.path.name == "poster.jpg"}
    assert written["movies"].endswith("/de.jpg")
    assert written["movies_en"].endswith("/en.jpg")
    # No backdrop with text: a textless thumb rather than none, and the title still marked.
    assert all(picture.url.endswith("/bare.jpg") for picture in pictures if picture.path.name == "landscape.jpg")
    assert verdicts == {"poster": "clean", "landscape": "none"}
    assert gone == []


def test_root_language_by_name_without_jellyfin(monkeypatch):
    monkeypatch.setattr(mas_artwork, "_ROOT_LANGUAGES", {})
    assert mas_artwork.language_of("/mnt/g/media/movies_en") == "en"
    assert mas_artwork.language_of("/mnt/g/media/movies") == "de"


def test_logo_in_the_wanted_language_and_a_textless_backdrop(monkeypatch):
    kept = {
        "titles": {"en": "Avatar: Fire and Ash"},
        "posters": [],
        "backdrops": [{"path": "/en-back.jpg", "lang": "en"}, {"path": "/bare.jpg", "lang": None}],
        "logos": [{"path": "/vi.png", "lang": "vi"}, {"path": "/en.svg", "lang": "en"}, {"path": "/en.png", "lang": "en"}],
        "seasons": {},
    }
    monkeypatch.setattr(mas_artwork.tmdb, "images", lambda kind, tmdb_id: kept)
    _reading(monkeypatch, {"/en-back.jpg": ["AVATAR", "FIRE AND ASH"]})
    auto = mas_artwork.automatic("movie", 83533, "de")
    # Never the Vietnamese logo Jellyfin had taken, nor an SVG Jellyfin cannot read.
    assert auto["logo"][0].endswith("/en.png")
    assert auto["fanart"][0].endswith("/bare.jpg")
    assert auto["landscape"][0].endswith("/en-back.jpg")


def _png(colour: tuple[int, int, int, int]) -> bytes:
    from io import BytesIO

    from PIL import Image

    image = Image.new("RGBA", (40, 10), (0, 0, 0, 0))
    for x in range(20):
        for y in range(10):
            image.putpixel((x, y), colour)
    out = BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def test_a_logo_tone_counts_only_its_opaque_pixels():
    assert artwork_pick.measure(_png((255, 255, 255, 255))) == 1.0
    assert artwork_pick.measure(_png((0, 0, 0, 255))) == 0.0
    # A saturated red reads well on black: not dark.
    assert artwork_pick.measure(_png((220, 20, 30, 255))) >= artwork_pick.TUNING.dark


def test_a_light_logo_comes_before_a_dark_one_in_its_language_or_a_later_one(monkeypatch):
    tones = {"/de-black.png": 0.05, "/de-white.png": 0.95, "/en-black.png": 0.1, "/en-red.png": 0.4}
    monkeypatch.setattr(artwork_pick, "_tones", lambda: tones)
    de_black, de_white = {"path": "/de-black.png"}, {"path": "/de-white.png"}
    en_black, en_red = {"path": "/en-black.png"}, {"path": "/en-red.png"}
    assert artwork_pick.light_first([[de_black, de_white], [en_red]]) is de_white
    assert artwork_pick.light_first([[de_black], [en_black, en_red]]) is en_red
    # Only dark ones: the best voted stays.
    assert artwork_pick.light_first([[de_black], [en_black]]) is de_black
    # Not measured yet: keeps its place.
    assert artwork_pick.light_first([[{"path": "/new.png"}, de_white]])["path"] == "/new.png"


def test_a_lighter_logo_in_a_language_nobody_reads_does_not_win(monkeypatch):
    tones = {"/en-dark.png": 0.347, "/ja-white.png": 0.74}
    monkeypatch.setattr(artwork_pick, "_tones", lambda: tones)
    en_dark, ja_white = {"path": "/en-dark.png", "lang": "en"}, {"path": "/ja-white.png", "lang": "ja"}
    assert artwork_pick.light_first([[en_dark]], [ja_white]) is en_dark
    # No English or German logo at all: the other languages'.
    assert artwork_pick.light_first([], [ja_white]) is ja_white


def test_text_in_another_script_is_never_clean(monkeypatch):
    titles = {"en": "Flowers of Evil", "original": "惡の華"}
    assert artwork_pick.foreign_script(["惡の華"])
    assert not artwork_pick.foreign_script(["Flowers of Evil", "惡"])
    assert artwork_pick.foreign_script(["死亡游", "食。", "Playing Death Games", "Put Food on the Table"])
    _reading(monkeypatch, {"/ja.jpg": ["惡の華"], "/en-ad.jpg": ["FLOWERS OF EVIL", "IN CINEMAS OCTOBER 15"]})
    items = [{"path": "/ja.jpg", "lang": "ja"}, {"path": "/en-ad.jpg", "lang": "en"}]
    # Neither is clean: the one in our script goes first.
    assert artwork_pick.choose(items, ["en", "de"], titles) == (items[1], "ad")
    assert artwork_pick.choose(items[:1], ["en", "de"], titles) == (items[0], "ad")


def test_an_anime_thumb_with_only_japanese_text_gives_way_to_a_textless_one(monkeypatch):
    _reading(monkeypatch, {"/ja.jpg": ["惡の華"]})
    items = [
        {"url": "u-ja", "path": "/ja.jpg", "lang": "ja", "source": "tmdb"},
        {"url": "u-none", "path": "/none.jpg", "lang": None, "source": "tmdb"},
    ]
    assert anime_artwork._automatic("landscape", items, True, titles={"en": "Flowers of Evil"}) == "u-none"


def test_a_film_without_a_texted_backdrop_still_gets_a_thumb(monkeypatch):
    from bankai.metadata import tmdb

    monkeypatch.setattr(tmdb, "images", lambda kind, tmdb_id: {
        "titles": {"en": "Dogs of Berlin"}, "backdrops": [{"path": "/plain.jpg", "lang": None}], "posters": [], "logos": []})
    url, verdict = mas_artwork.automatic("show", 76652, "de")["landscape"]
    assert url.endswith("/plain.jpg") and verdict == "none"
